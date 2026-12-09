// Drag-and-drop through the mirror: HTML5 drags inside the page, pointer drags, and files/text
// dropped onto the mirror from outside the browser.
import { startServer, launch, share, waitFor, reporter, sleep } from './lib.mjs';
import { serveFixtures } from './static.mjs';

const MIRROR = 9791, APP = 9703;
const app = await serveFixtures(APP);
const server = await startServer(MIRROR);
const { browser, worker } = await launch({ headless: process.env.HEADFUL ? false : true });
const R = reporter();
const real = process.env.REAL_WINDOW ? await browser.newPage({ type: 'window' }) : await browser.newPage();
await real.goto(`http://127.0.0.1:${APP}/dnd.html`, { waitUntil: 'load' });
await share(worker, real, MIRROR);
const view = await browser.newPage();
const logs = [];
view.on('console', (m) => logs.push(m.text()));
view.on('pageerror', (e) => logs.push('PAGEERROR ' + e.message));
await view.goto(`http://localhost:${MIRROR}/`, { waitUntil: 'load' });
await waitFor(() => view.evaluate(() => !!document.getElementById('dh')), { timeout: 8000 });
await sleep(800);
const realQ = (fn, ...a) => real.evaluate(fn, ...a);
const dropFile = new URL('./out/drop.txt', import.meta.url).pathname;
(await import('node:fs')).mkdirSync(new URL('./out/', import.meta.url), { recursive: true });
(await import('node:fs')).writeFileSync(dropFile, 'dropped bytes');
const viewQ = (fn, ...a) => view.evaluate(fn, ...a);
const center = (sel) => viewQ((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }, sel);
async function drag(from, to) {
  await view.mouse.move(from.x, from.y);
  await view.mouse.down();
  for (let i = 1; i <= 10; i++) { await view.mouse.move(from.x + (to.x - from.x) * i / 10, from.y + (to.y - from.y) * i / 10); await sleep(30); }
  await sleep(150);
  await view.mouse.up();
}

await realQ(() => { window.stray = []; for (const t of ['click', 'mouseup', 'pointerup']) addEventListener(t, (e) => stray.push(t + '@' + (e.target.id || e.target.nodeName)), true); });
await R.check('HTML5 drag reorders items on the real page', async () => {
  await drag(await center('#A'), await center('#C'));
  const order = await waitFor(() => realQ(() => document.title === 'BCA' && document.title), { timeout: 5000 });
  const ev = await realQ(() => events.join(','));
  const m = await waitFor(() => viewQ(() => [...document.getElementById('list').children].map((c) => c.id).join('') === 'BCA'), { timeout: 5000 });
  await sleep(300);
  const stray = await realQ(() => stray.join(','));
  return { ok: order === 'BCA' && m === true && ev.includes('dragend:A') && !stray.includes('click'), info: `${await realQ(() => document.title)} ${ev} page also saw: ${stray || 'nothing'}` };
});
await R.check('mouse works normally after a drag', async () => {
  const p = await center('#dh');
  await view.mouse.click(p.x, p.y);
  const r = await realQ(() => document.title);
  await drag(await center('#knob'), { ...(await center('#knob')), x: (await center('#knob')).x + 150 });
  const left = await waitFor(() => realQ(() => parseInt(document.getElementById('knob').style.left) > 100 && document.getElementById('knob').style.left), { timeout: 5000 });
  return { ok: !!left, info: `${r} knob=${left}` };
});
await R.check('HTML5 drag back the other way', async () => {
  await realQ(() => { events.length = 0; });
  await drag(await center('#A'), await center('#B'));
  const order = await waitFor(() => realQ(() => document.title === 'BAC' && document.title), { timeout: 5000 });
  return { ok: order === 'BAC', info: await realQ(() => document.title + ' ' + events.join(',')) };
});
await R.check('Escape cancels a drag in progress', async () => {
  await realQ(() => { events.length = 0; });
  const a = await center('#A'), c = await center('#C');
  await view.mouse.move(a.x, a.y); await view.mouse.down();
  for (let i = 1; i <= 6; i++) { await view.mouse.move(a.x + (c.x - a.x) * i / 6, a.y); await sleep(30); }
  await sleep(150);
  await view.keyboard.press('Escape');
  await sleep(300);
  await view.mouse.up();
  await sleep(500);
  const ev = await realQ(() => events.join(','));
  return { ok: (await realQ(() => document.title)) === 'BAC' && ev.includes('dragend') && !ev.includes('drop-on'), info: ev };
});
await R.check('files + text dropped onto the mirror reach the real page', async () => {
  const z = await center('#zone');
  const cdp = await view.createCDPSession();
  const data = { items: [{ mimeType: 'text/plain', data: 'hello drop' }], files: [dropFile], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x: z.x, y: z.y, data });
  const out = await waitFor(() => realQ(() => { const t = document.getElementById('out').textContent; return t.includes('file') && t.includes('text') && t; }), { timeout: 8000 });
  const still = await viewQ(() => location.pathname);
  return { ok: !!out && out.includes('file drop.txt dropped bytes') && out.includes('text hello drop') && still === '/dnd.html', info: JSON.stringify(out) };
});
await R.check('files dragged over the mirror light up the real drop zone, and off again on leaving', async () => {
  await realQ(() => { document.getElementById('out').textContent = ''; });
  const z = await center('#zone');
  const cdp = await view.createCDPSession();
  const png = new URL('./out/photo.png', import.meta.url).pathname;
  (await import('node:fs')).writeFileSync(png, 'PNGDATA');
  const data = { items: [], files: [png], dragOperationsMask: 1 };
  const isOver = () => realQ(() => document.getElementById('zone').classList.contains('over'));
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: 5, y: 5, data });
  for (let i = 0; i <= 5; i++) { await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: 5 + (z.x - 5) * i / 5, y: 5 + (z.y - 5) * i / 5, data }); await sleep(40); }
  const lit = await waitFor(() => isOver(), { timeout: 5000 });
  const saw = await realQ(() => zoneSaw);
  const mirrorLit = await waitFor(() => viewQ(() => getComputedStyle(document.getElementById('zone')).borderTopColor === 'rgb(0, 128, 0)'), { timeout: 5000 });
  // out of the viewer's window
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: -20, y: -20, data });
  await cdp.send('Input.dispatchDragEvent', { type: 'dragCancel', x: -20, y: -20, data });
  const off = await waitFor(async () => !(await isOver()), { timeout: 5000 });
  // back in, then drop
  await cdp.send('Input.dispatchDragEvent', { type: 'dragEnter', x: z.x, y: z.y, data });
  await cdp.send('Input.dispatchDragEvent', { type: 'dragOver', x: z.x, y: z.y, data });
  const lit2 = await waitFor(() => isOver(), { timeout: 5000 });
  await cdp.send('Input.dispatchDragEvent', { type: 'drop', x: z.x, y: z.y, data });
  const out = await waitFor(() => realQ(() => document.getElementById('out').textContent.includes('photo.png') && document.getElementById('out').textContent), { timeout: 8000 });
  const after = await isOver();
  return {
    ok: lit === true && mirrorLit === true && saw === 'Files|file:image/png' && off === true && lit2 === true && !!out && out.includes('photo.png PNGDATA') && !after,
    info: `lit=${lit} mirrorLit=${mirrorLit} saw=${saw} off=${off} relit=${lit2} drop=${JSON.stringify(out)} litAfterDrop=${after}`,
  };
});
await R.check('no errors in mirror console', async () => {
  const bad = logs.filter((l) => /error|PAGEERROR/i.test(l));
  return { ok: bad.length === 0, info: bad.slice(0, 3).join(' | ') };
});
const ok = R.summary();
await browser.close(); server.kill(); app.close();
process.exit(ok ? 0 : 1);
