// CPU cost of sharing on a heavy page: script time in the real tab with and without Doppel.
import { startServer, launch, share, sleep } from './lib.mjs';
const url = process.argv[2] || 'https://www.youtube.com/';
const server = await startServer(9790);
const { browser, worker } = await launch();
const real = await browser.newPage({ type: 'window' });
await real.goto(url, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
await sleep(3000);
const cdp = await real.createCDPSession();
await cdp.send('Performance.enable');
const metric = async () => Object.fromEntries((await cdp.send('Performance.getMetrics')).metrics.map((m) => [m.name, m.value]));
const measure = async (label) => {
  const a = await metric(); await sleep(10000); const b = await metric();
  console.log(label, 'script ms/s:', ((b.ScriptDuration - a.ScriptDuration) * 100).toFixed(1), ' layout ms/s:', ((b.LayoutDuration - a.LayoutDuration) * 100).toFixed(1), ' style ms/s:', ((b.RecalcStyleDuration - a.RecalcStyleDuration) * 100).toFixed(1));
};
await measure('idle, not shared  ');
await share(worker, real, 9790);
const view = await browser.newPage({ type: 'window' });
await view.goto('http://localhost:9790/'); await sleep(4000);
await measure('shared, 1 viewer  ');
await browser.close(); server.kill();
