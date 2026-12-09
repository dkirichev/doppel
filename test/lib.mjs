// Shared test harness: Chrome for Testing with the Doppel extension loaded, the Doppel server,
// a "real" tab that gets shared, and a "viewer" tab showing the mirror.
import puppeteer from 'puppeteer';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export { sleep };
const root = new URL('..', import.meta.url).pathname;

export async function startServer(port) {
  const proc = spawn(process.execPath, [root + 'server.js', `--port=${port}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  proc.stdout.on('data', (d) => { out += d; if (process.env.DEBUG) process.stdout.write('[srv] ' + d); });
  proc.stderr.on('data', (d) => { out += d; process.stderr.write('[srv] ' + d); });
  for (let i = 0; i < 50 && !out.includes('Doppel is running'); i++) await sleep(100);
  return proc;
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';
export async function launch({ headless = true, width = 1280, height = 860 } = {}) {
  const browser = await puppeteer.launch({
    headless, pipe: true, enableExtensions: [root + 'extension'],
    defaultViewport: null,
    args: ['--no-sandbox', `--window-size=${width},${height}`, '--disable-features=Translate', `--user-agent=${UA}`, '--lang=en-US'],
  });
  const t = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'), { timeout: 15000 });
  const worker = await t.worker();
  return { browser, worker };
}

export async function share(worker, page, port) {
  const url = page.url();
  return worker.evaluate(async (url, port) => {
    await doppel.updateSettings({ port });
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url === url) || tabs.find((t) => t.url.startsWith(url.split('#')[0]));
    if (!tab) throw new Error('tab not found for ' + url);
    await doppel.start(tab.id);
    return doppel.status();
  }, url, port);
}

// Canonical DOM listing, for comparing the real page against the mirror.
export function canon(page, { frames = false } = {}) {
  return page.evaluate((frames) => {
    const out = [];
    const rec = (n, d) => {
      for (let c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 1) {
          const attrs = [...c.attributes]
            .filter((a) => !((c.localName === 'iframe' || c.localName === 'frame') && a.name === 'src'))
            .map((a) => `${a.name}=${JSON.stringify(a.value.slice(0, 300))}`).join(' ');
          out.push(`${d}<${c.localName}${attrs ? ' ' + attrs : ''}>`);
          if (c.shadowRoot) { out.push(`${d} #shadow-root`); rec(c.shadowRoot, d + '  '); }
          if (c.localName === 'template') rec(c.content, d + ' ');
          if (frames && c.localName === 'iframe') { try { if (c.contentDocument) { out.push(`${d} #document`); rec(c.contentDocument, d + '  '); } } catch {} }
          rec(c, d + ' ');
        } else if (c.nodeType === 3) {
          if (c.data.trim()) out.push(`${d}"${c.data.trim().slice(0, 300)}"`);
        } else if (c.nodeType === 8) out.push(`${d}<!--${c.data.slice(0, 80)}-->`);
        else if (c.nodeType === 10) out.push(`<!DOCTYPE ${c.name}>`);
      }
    };
    rec(document, '');
    return out;
  }, frames);
}

export async function domDiff(a, b) {
  const { diffArrays } = await import('diff');
  const parts = diffArrays(a, b);
  let changed = 0;
  const samples = [];
  for (const p of parts) {
    if (p.added || p.removed) {
      changed += p.value.length;
      if (samples.length < 12) samples.push((p.added ? '+ ' : '- ') + p.value.slice(0, 3).join('\n  ').slice(0, 400));
    }
  }
  const total = Math.max(a.length, b.length, 1);
  return { total, changed, similarity: 1 - changed / (a.length + b.length || 1), samples };
}

export async function waitFor(fn, { timeout = 5000, interval = 50 } = {}) {
  const t0 = Date.now();
  let last;
  while (Date.now() - t0 < timeout) {
    try { last = await fn(); if (last) return last; } catch (e) { last = e; }
    await sleep(interval);
  }
  return last;
}

export function reporter() {
  const results = [];
  return {
    results,
    async check(name, fn) {
      const t0 = Date.now();
      try {
        const r = await fn();
        const ok = r === true || (r && r.ok);
        results.push({ name, ok, info: r && r.info, ms: Date.now() - t0 });
        console.log(`${ok ? '✔' : '✘'} ${name}${r && r.info ? '  — ' + r.info : ''}`);
      } catch (e) {
        results.push({ name, ok: false, info: e.message });
        console.log(`✘ ${name}  — ${e.message}`);
      }
    },
    summary() {
      const pass = results.filter((r) => r.ok).length;
      console.log(`\n${pass}/${results.length} passed`);
      return pass === results.length;
    },
  };
}
