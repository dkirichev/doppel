import { startServer, launch, share, sleep } from './lib.mjs';
import { serveFixtures } from './static.mjs';
const app = await serveFixtures(9701);
const server = await startServer(9790);
const { browser, worker } = await launch();
const real = await browser.newPage();
await real.goto('http://127.0.0.1:9701/meta.html'); await sleep(300);
await share(worker, real, 9790);
const view = await browser.newPage();
view.on('console', (m) => console.log('[view]', m.text()));
await view.goto('http://localhost:9790/'); await sleep(3500);
console.log('real', real.url(), 'mirror', view.url());
console.log(await view.evaluate(async () => {
  const v = [];
  document.addEventListener('securitypolicyviolation', (e) => v.push(e.violatedDirective));
  let f; try { await fetch('/__doppel/sw.js'); f = 'fetch ok'; } catch (e) { f = 'fetch blocked'; }
  const img = new Image(); img.src = '/logo.svg'; document.body.append(img);
  await new Promise((r) => setTimeout(r, 800));
  const ok = img.naturalWidth > 0; img.remove();
  return JSON.stringify({ f, img: ok, v, metas: [...document.querySelectorAll('meta')].map((m) => m.outerHTML) });
}));
await browser.close(); server.kill(); app.close();
