// End-to-end test on the fixture app: fidelity + every interaction path.
import { startServer, launch, share, canon, domDiff, waitFor, reporter, sleep } from './lib.mjs';
import { serveFixtures } from './static.mjs';

const MIRROR = 9790, APP = 9701, XAPP = 9702;
const app = await serveFixtures(APP, `http://localhost:${XAPP}`);
const xapp = await serveFixtures(XAPP);
const server = await startServer(MIRROR);
const { browser, worker } = await launch({ headless: process.env.HEADFUL ? false : true });
const R = reporter();

const real = process.env.REAL_WINDOW ? await browser.newPage({ type: 'window' }) : await browser.newPage();
await real.goto(`http://127.0.0.1:${APP}/app.html`, { waitUntil: 'load' });
await sleep(500);
// The viewer is opened before sharing starts: the extension must pick up viewers already waiting.
const view = await browser.newPage();
const logs = [];
view.on('console', (m) => logs.push(m.text()));
view.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message));
await view.goto(`http://localhost:${MIRROR}/`, { waitUntil: 'load' });
await sleep(500);
await real.bringToFront();
await share(worker, real, MIRROR);
await view.bringToFront();
await waitFor(() => view.evaluate(() => !!document.getElementById('h')), { timeout: 8000 });
await sleep(800);

const realQ = (fn, ...a) => real.evaluate(fn, ...a);
const viewQ = (fn, ...a) => view.evaluate(fn, ...a);
const realFrame = (sel) => real.$(sel).then((h) => h.contentFrame());
const viewFrame = (sel) => view.$(sel).then((h) => h.contentFrame());

console.log('real tab visibility:', await real.evaluate(() => document.visibilityState));
await R.check('mirror URL path follows real tab', async () => {
  const p = await viewQ(() => location.pathname);
  return { ok: p === '/app.html', info: p };
});
await R.check('title mirrored', async () => ({ ok: (await view.title()) === 'Fixture App', info: await view.title() }));
await R.check('DOM identical (top document)', async () => {
  let d;
  for (let k = 0; k < 15; k++) { d = await domDiff(await canon(real), await canon(view)); if (!d.changed) break; await sleep(200); }
  return { ok: d.changed === 0, info: `${d.total} nodes, ${d.changed} differ${d.samples.length ? '\n' + d.samples.join('\n') : ''}` };
});
await R.check('viewer that was waiting before sharing is known to the extension', async () => {
  const st = await waitFor(() => worker.evaluate(() => doppel.S.viewers === 1 && !!doppel.S.emulated));
  return { ok: st === true, info: JSON.stringify(await worker.evaluate(() => ({ v: doppel.S.viewers, e: doppel.S.emulated }))) };
});
await R.check('security: page iframe pointing at the proxy cannot run script on the mirror origin', async () => {
  await sleep(1500);
  const r = await viewQ(() => {
    const f = document.getElementById('evil');
    let body = null;
    try { body = f.contentDocument && f.contentDocument.body && f.contentDocument.body.textContent; } catch { body = 'cross-origin'; }
    return { title: document.title, body, src: f.getAttribute('src') };
  });
  return { ok: r.title !== 'PWNED' && r.body !== 'evil ran', info: JSON.stringify(r) };
});
await R.check('security: proxy refuses to serve documents', async () => {
  const p2 = await browser.newPage();
  const resp = await p2.goto(`http://localhost:${MIRROR}/__doppel/proxy?u=${encodeURIComponent(`http://localhost:${XAPP}/evil.html`)}`);
  const status = resp.status();
  const ran = await p2.evaluate(() => document.body && document.body.textContent).catch(() => null);
  await p2.close();
  return { ok: status === 403 && ran !== 'evil ran', info: `status ${status}` };
});
await R.check('password values never reach viewers (masked, same length)', async () => {
  const v = await viewQ(() => document.getElementById('pw').value);
  return { ok: v === '\u2022'.repeat(7), info: JSON.stringify(v) };
});
await R.check('shadow root attached later to a plain <div> is mirrored', async () => {
  const r = await waitFor(() => viewQ(() => document.getElementById('lateHost').shadowRoot?.getElementById('lateShadow')?.textContent), { timeout: 6000 });
  return { ok: r === 'late shadow', info: String(r) };
});
await R.check('document-level comment does not rebuild the mirror (iframes keep their state)', async () => {
  await viewQ(() => { document.getElementById('same').contentWindow.__marker = 42; });
  await view.click('#docComment');
  const c = await waitFor(() => viewQ(() => [...document.childNodes].some((n) => n.nodeType === 8 && n.data === 'late doc comment')));
  const kept = await viewQ(() => document.getElementById('same').contentWindow.__marker === 42);
  return { ok: c === true && kept, info: `comment=${c} iframeKept=${kept}` };
});
await R.check('security: a page opened by another website cannot steer the real tab', async () => {
  const before = real.url();
  const other = await browser.newPage();
  await other.goto(`http://localhost:${XAPP}/xframe.html`);
  await other.evaluate((u) => { window.open(u); }, `http://localhost:${MIRROR}/page2.html`);
  await sleep(2500);
  const after = real.url();
  for (const pg of await browser.pages()) if (pg.url().includes(`${MIRROR}/page2.html`)) await pg.close();
  await other.close();
  await view.bringToFront();
  return { ok: before === after, info: after };
});
await R.check('no Doppel script left in mirror DOM', async () => {
  const n = await viewQ(() => [...document.scripts].filter((s) => s.nonce || s.textContent.includes('doppel')).length);
  return { ok: n === 0, info: `${n} found` };
});
await R.check('page scripts present but inert in mirror', async () => {
  const r = await viewQ(() => ({ scripts: document.scripts.length, booted: !!window.appBooted, ce: !!customElements.get('x-card') }));
  const rr = await realQ(() => document.scripts.length);
  return { ok: r.scripts === rr && !r.booted, info: JSON.stringify(r) };
});
await R.check('CSS-in-JS rules mirrored', async () => {
  const c = await viewQ(() => getComputedStyle(document.getElementById('cij')).color);
  return { ok: c === 'rgb(255, 0, 0)', info: c };
});
await R.check('document adoptedStyleSheets mirrored', async () => {
  const c = await viewQ(() => getComputedStyle(document.getElementById('adp')).color);
  return { ok: c === 'rgb(0, 128, 0)', info: c };
});
await R.check('linked stylesheet + images load through proxy', async () => {
  const r = await viewQ(() => ({ c: getComputedStyle(document.getElementById('lnk')).color, img: document.getElementById('logo').naturalWidth }));
  return { ok: r.c === 'rgb(128, 0, 128)' && r.img > 0, info: JSON.stringify(r) };
});
await R.check('open shadow root + its adopted sheet mirrored', async () => {
  const r = await viewQ(() => {
    const sr = document.getElementById('card').shadowRoot;
    const b = sr && sr.getElementById('inshadow');
    return b ? { t: b.textContent, c: getComputedStyle(b).color } : null;
  });
  return { ok: r && r.t === 'Shadow content' && r.c === 'rgb(0, 0, 255)', info: JSON.stringify(r) };
});
await R.check('closed shadow root content rendered', async () => {
  const txt = await view.evaluate(() => document.getElementById('secret').getBoundingClientRect().width);
  return { ok: txt > 50, info: 'width ' + txt };
});
await R.check('late DOM mutations stream in', async () => {
  const r = await waitFor(() => viewQ(() => document.querySelectorAll('#later li').length === 2));
  return r === true;
});
await R.check('same-origin iframe content mirrored', async () => {
  const f = await viewFrame('#same');
  const r = await waitFor(() => f.evaluate(() => !!document.getElementById('fin')));
  return r === true;
});
await R.check('cross-origin iframe content mirrored', async () => {
  const f = await viewFrame('#cross');
  const r = await waitFor(() => f.evaluate(() => document.getElementById('xbtn')?.textContent), { timeout: 5000 });
  return { ok: r === 'cross +1', info: String(r) };
});

// ---- interaction
await R.check('click in mirror → real click (trusted)', async () => {
  await view.click('#inc');
  const r = await waitFor(() => realQ(() => document.getElementById('count').textContent === '1'));
  const m = await waitFor(() => viewQ(() => document.getElementById('count').textContent === '1'));
  return { ok: r === true && m === true, info: `real=${await realQ(() => document.getElementById('count').textContent)}` };
});
await R.check('typing in mirror → real input (trusted events), echoed back', async () => {
  await view.click('#name');
  await view.keyboard.type('hello Doppel');
  const r = await waitFor(() => realQ(() => document.getElementById('echo').textContent === 'hello Doppel'));
  const m = await waitFor(() => viewQ(() => document.getElementById('name').value === 'hello Doppel'));
  return { ok: r === true && m === true, info: `real echo="${await realQ(() => document.getElementById('echo').textContent)}" mirror="${await viewQ(() => document.getElementById('name').value)}"` };
});
await R.check('backspace + shortcuts (select all, delete)', async () => {
  await view.keyboard.press('Backspace');
  await view.keyboard.down('Control'); await view.keyboard.press('a'); await view.keyboard.up('Control');
  await view.keyboard.press('Backspace');
  const r = await waitFor(() => realQ(() => document.getElementById('name').value === ''));
  return { ok: r === true, info: `real="${await realQ(() => document.getElementById('name').value)}"` };
});
await R.check('textarea + Enter key', async () => {
  await view.click('#msg');
  await view.keyboard.type('line1');
  await view.keyboard.press('Enter');
  await view.keyboard.type('line2');
  const r = await waitFor(() => realQ(() => document.getElementById('msg').value === 'line1\nline2'));
  return { ok: r === true, info: JSON.stringify(await realQ(() => document.getElementById('msg').value)) };
});
await R.check('select dropdown in mirror → real', async () => {
  await view.select('#color', 'blue');
  const r = await waitFor(() => realQ(() => document.getElementById('color').value === 'blue'));
  return { ok: r === true, info: await realQ(() => document.getElementById('color').value) };
});
await R.check('checkbox via label click', async () => {
  await view.click('#agree');
  const r = await waitFor(() => realQ(() => document.getElementById('agree').checked));
  const m = await waitFor(() => viewQ(() => document.getElementById('agree').checked));
  return { ok: r === true && m === true };
});
await R.check('value set programmatically in mirror (automation tools) → real', async () => {
  await viewQ(() => { const el = document.getElementById('name'); el.value = 'set by tool'; el.dispatchEvent(new Event('input', { bubbles: true })); });
  const r = await waitFor(() => realQ(() => document.getElementById('name').value === 'set by tool'));
  return { ok: r === true, info: await realQ(() => document.getElementById('name').value) };
});
await R.check('form submit via button', async () => {
  await view.click('#submit');
  const r = await waitFor(() => realQ(() => document.getElementById('submitted').textContent === 'yes'));
  return r === true;
});
await R.check('hover → real mouseenter → submenu shows in mirror', async () => {
  await view.hover('#menu span');
  const r = await waitFor(() => viewQ(() => getComputedStyle(document.getElementById('sub')).display === 'block'));
  return r === true;
});
await R.check('right-click handled by page context menu', async () => {
  await view.click('#rclick', { button: 'right' });
  const r = await waitFor(() => realQ(() => document.getElementById('rc').textContent === '1'));
  return r === true;
});
await R.check('click inside open shadow root', async () => {
  const btn = await view.evaluateHandle(() => document.getElementById('card').shadowRoot.getElementById('sbtn'));
  await btn.click();
  const r = await waitFor(() => realQ(() => document.getElementById('card').shadowRoot.getElementById('scount').textContent === '1'));
  return r === true;
});
await R.check('contenteditable typing', async () => {
  await view.click('#ce');
  await view.keyboard.press('End');
  await view.keyboard.type(' text');
  const r = await waitFor(() => realQ(() => document.getElementById('ce').textContent.includes('text')));
  const m = await waitFor(() => viewQ(() => document.getElementById('ce').textContent.includes('text')));
  return { ok: r === true && m === true, info: await realQ(() => document.getElementById('ce').textContent) };
});
await R.check('typing inside same-origin iframe', async () => {
  const f = await viewFrame('#same');
  const inp = await f.$('#fin');
  await inp.click();
  await view.keyboard.type('framed');
  const rf = await realFrame('#same');
  const r = await waitFor(() => rf.evaluate(() => document.getElementById('fecho').textContent === 'framed'));
  return { ok: r === true, info: await rf.evaluate(() => document.getElementById('fecho').textContent) };
});
await R.check('click inside cross-origin iframe', async () => {
  const f = await viewFrame('#cross');
  const b = await f.$('#xbtn');
  await b.click();
  const rf = await realFrame('#cross');
  const r = await waitFor(() => rf.evaluate(() => document.getElementById('xcount').textContent === '1'));
  const m = await waitFor(() => f.evaluate(() => document.getElementById('xcount').textContent === '1'));
  return { ok: r === true && m === true, info: await rf.evaluate(() => document.getElementById('xcount').textContent) };
});
await R.check('wheel over scroll container scrolls real, mirror follows', async () => {
  const box = await (await view.$('#scroller')).boundingBox();
  await view.mouse.move(box.x + 20, box.y + 20);
  await view.mouse.wheel({ deltaY: 200 });
  const r = await waitFor(() => realQ(() => document.getElementById('scroller').scrollTop > 100));
  const st = await realQ(() => document.getElementById('scroller').scrollTop);
  const m = await waitFor(() => viewQ((st) => Math.abs(document.getElementById('scroller').scrollTop - st) < 2, st));
  return { ok: r === true && m === true, info: `real=${st} mirror=${await viewQ(() => document.getElementById('scroller').scrollTop)}` };
});
await R.check('page scroll mirrored', async () => {
  await view.mouse.move(400, 30); // over the heading, not a scroll container
  await view.mouse.wheel({ deltaY: 300 });
  const r = await waitFor(() => realQ(() => scrollY > 100));
  const y = await realQ(() => scrollY);
  const m = await waitFor(() => viewQ((y) => Math.abs(scrollY - y) < 2, y));
  await view.mouse.wheel({ deltaY: -3000 });
  await waitFor(() => realQ(() => scrollY === 0));
  return { ok: r === true && m === true, info: `real=${y} mirror=${await viewQ(() => scrollY)}` };
});
await R.check('canvas pixels painted into mirror canvas', async () => {
  await view.$eval('#cv', (el) => el.scrollIntoView());
  await sleep(300);
  const r = await waitFor(() => viewQ(() => {
    const c = document.getElementById('cv');
    const d = c.getContext('2d').getImageData(60, 30, 1, 1).data;
    return d[0] > 200 && d[1] < 60 ? 'red' : null;
  }), { timeout: 5000 });
  return { ok: r === 'red', info: String(r) };
});
await R.check('modal dialog shown as modal in mirror', async () => {
  await view.click('#openDlg');
  const r = await waitFor(() => realQ(() => document.getElementById('dlg').matches(':modal')));
  const m = await waitFor(() => viewQ(() => document.getElementById('dlg').matches(':modal')));
  await view.click('#close');
  const c = await waitFor(() => viewQ(() => !document.getElementById('dlg').open));
  return { ok: r === true && m === true && c === true };
});
const upl = new URL('./out/hello.txt', import.meta.url).pathname;
(await import('node:fs')).writeFileSync(upl, 'doppel upload\n');
await R.check('file upload: files set on mirror input reach real input', async () => {
  const h = await view.$('#file');
  await h.uploadFile(upl);
  const r = await waitFor(() => realQ(() => document.getElementById('fname').textContent === 'hello.txt:doppel upload'), { timeout: 8000 });
  return { ok: r === true, info: await realQ(() => document.getElementById('fname').textContent) };
});
await R.check('file upload: page-triggered file picker opens on the viewer', async () => {
  const [chooser] = await Promise.all([view.waitForFileChooser({ timeout: 8000 }), view.click('#pick')]);
  await chooser.accept([upl]);
  const r = await waitFor(() => realQ(() => document.getElementById('hname').textContent === 'hello.txt:doppel upload'), { timeout: 8000 });
  return { ok: r === true, info: await realQ(() => document.getElementById('hname').textContent) };
});
await R.check('alert/confirm from viewer action do not block the real tab', async () => {
  await view.click('#alertBtn');
  const r = await waitFor(() => realQ(() => document.getElementById('alertOut').textContent === 'after'), { timeout: 8000 });
  return r === true;
});
await R.check('SPA pushState route → mirror URL updates', async () => {
  await view.click('#spa');
  const m = await waitFor(() => viewQ(() => location.pathname === '/spa-route' && document.getElementById('h').textContent === 'SPA route'));
  return { ok: m === true, info: await viewQ(() => location.pathname) };
});
await R.check('link navigation → mirror rebuilds new page', async () => {
  await view.click('#nav');
  const r = await waitFor(() => realQ(() => location.pathname === '/page2.html'), { timeout: 8000 });
  const m = await waitFor(() => viewQ(() => location.pathname === '/page2.html' && document.getElementById('p2')?.textContent === 'Second page'), { timeout: 8000 });
  return { ok: r === true && m === true, info: await viewQ(() => location.pathname + ' ' + document.title) };
});
await R.check('back button in mirror → real goes back', async () => {
  await view.goBack().catch(() => {});
  const r = await waitFor(() => realQ(() => location.pathname !== '/page2.html'), { timeout: 8000 });
  const m = await waitFor(() => viewQ(() => !!document.getElementById('h')), { timeout: 8000 });
  return { ok: r === true && m === true, info: await realQ(() => location.pathname) };
});
await R.check('path typed into the mirror address bar navigates the real tab', async () => {
  const v3 = await browser.newPage();
  await v3.goto(`http://localhost:${MIRROR}/page2.html`, { waitUntil: 'load' }); // like typing it: Sec-Fetch-Site: none
  const r = await waitFor(() => realQ(() => location.pathname === '/page2.html'), { timeout: 8000 });
  const m = await waitFor(() => v3.evaluate(() => document.getElementById('p2')?.textContent === 'Second page'), { timeout: 8000 });
  await v3.close();
  await real.goto(`http://127.0.0.1:${APP}/app.html`);
  await waitFor(() => viewQ(() => !!document.getElementById('h')), { timeout: 8000 });
  return { ok: r === true && m === true };
});
await R.check('mirror opened by another extension (e.g. Claude in Chrome) navigates the real tab', async () => {
  const v4 = await browser.newPage();
  await v4.goto(`http://localhost:${XAPP}/xframe.html?ext`);
  // chrome.tabs.update from an extension: Sec-Fetch-Site is cross-site, initiator chrome-extension://
  await worker.evaluate(async (from, to) => {
    const [t] = await chrome.tabs.query({ url: from });
    await chrome.tabs.update(t.id, { url: to });
  }, `http://localhost:${XAPP}/xframe.html?ext`, `http://localhost:${MIRROR}/page2.html`);
  const r = await waitFor(() => realQ(() => location.pathname === '/page2.html'), { timeout: 8000 });
  const m = await waitFor(() => v4.evaluate(() => document.getElementById('p2')?.textContent === 'Second page'), { timeout: 8000 });
  await v4.close();
  await real.goto(`http://127.0.0.1:${APP}/app.html`);
  await waitFor(() => viewQ(() => !!document.getElementById('h')), { timeout: 8000 });
  return { ok: r === true && m === true };
});
await R.check('security: a link clicked on another website cannot steer the real tab', async () => {
  const before = real.url();
  const other = await browser.newPage();
  await other.goto(`http://localhost:${XAPP}/xframe.html?link`);
  await other.evaluate((u) => { const a = document.createElement('a'); a.href = u; a.id = 'xl'; a.textContent = 'go'; document.body.prepend(a); }, `http://localhost:${MIRROR}/page2.html`);
  await Promise.all([other.waitForNavigation().catch(() => {}), other.click('#xl')]);
  await sleep(2500);
  const after = real.url();
  await other.close();
  await view.bringToFront();
  return { ok: before === after, info: after };
});
await R.check('second viewer gets full snapshot', async () => {
  const v2 = await browser.newPage();
  await v2.goto(`http://localhost:${MIRROR}/`, { waitUntil: 'load' });
  const ok = await waitFor(() => v2.evaluate(() => !!document.getElementById('h') && !!document.getElementById('card').shadowRoot), { timeout: 8000 });
  await v2.close();
  return ok === true;
});
await R.check('meta refresh + meta CSP: mirror stays put and keeps working', async () => {
  await real.goto(`http://127.0.0.1:${APP}/meta.html`);
  await waitFor(() => viewQ(() => location.pathname === '/meta.html' && !!document.getElementById('m')), { timeout: 8000 });
  await sleep(3000); // the refresh meta fires after 2s
  const m = await viewQ(() => location.pathname + '|' + document.querySelectorAll('meta').length);
  await real.goto(`http://127.0.0.1:${APP}/app.html`);
  const back = await waitFor(() => viewQ(() => !!document.getElementById('h')), { timeout: 8000 });
  return { ok: m === '/meta.html|2' && back === true, info: m };
});
await R.check('no errors in mirror console', async () => {
  const bad = logs.filter((l) => /PAGEERROR|Uncaught/.test(l));
  return { ok: bad.length === 0, info: bad.slice(0, 5).join(' | ') };
});

await view.screenshot({ path: new URL('./out/fixture-mirror.png', import.meta.url).pathname });
await real.bringToFront();
await real.screenshot({ path: new URL('./out/fixture-real.png', import.meta.url).pathname });
const ok = R.summary();
await browser.close();
server.kill();
app.close(); xapp.close();
process.exit(ok ? 0 : 1);
