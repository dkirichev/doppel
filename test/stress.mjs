import { startServer, launch, share, canon, domDiff, sleep } from './lib.mjs';
import { serveFixtures } from './static.mjs';
const SECS = +(process.argv[2] || 60);
const app = await serveFixtures(9701);
const server = await startServer(9790);
const { browser, worker } = await launch();
const real = await browser.newPage({ type: 'window' });
await real.goto('http://127.0.0.1:9701/stress.html'); await sleep(300);
await share(worker, real, 9790);
const view = await browser.newPage({ type: 'window' });
await view.goto('http://localhost:9790/'); await sleep(1500);
const view2 = await browser.newPage({ type: 'window' });
let heap0 = null;
for (let t = 0; t < SECS; t += 15) {
  await sleep(15000);
  const h = await view.evaluate(() => performance.memory.usedJSHeapSize / 1e6);
  heap0 ??= h;
  console.log(`t=${t + 15}s mirror heap ${h.toFixed(1)}MB`);
}
await real.evaluate(() => clearInterval(window.stressTimer));
if (!view2.url().startsWith('http')) await view2.goto('http://localhost:9790/');
await sleep(2500);
const R = await canon(real, { frames: false });
for (const [name, v] of [['long-lived viewer', view], ['late-joining viewer', view2]]) {
  const d = await domDiff(R, await canon(v));
  console.log(`${name}: ${d.total} nodes, ${d.changed} differ`, d.samples.slice(0, 3).join(' | '));
}
const sw = await worker.evaluate(() => ({ ports: doppel.S.ports.size, pending: doppel.S.viewers }));
console.log('worker', JSON.stringify(sw));
await browser.close(); server.kill(); app.close();
