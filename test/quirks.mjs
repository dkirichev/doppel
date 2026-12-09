import { startServer, launch, share, canon, domDiff, waitFor, sleep } from './lib.mjs';
import { serveFixtures } from './static.mjs';
const app = await serveFixtures(9701);
const server = await startServer(9790);
const { browser, worker } = await launch();
const real = await browser.newPage();
await real.goto('http://127.0.0.1:9701/app.html'); await sleep(300);
await share(worker, real, 9790);
const view = await browser.newPage();
await view.goto('http://localhost:9790/'); await sleep(1500);
// navigate the real tab from standards mode to a quirks-mode page: the mirror must switch modes
await real.goto('http://127.0.0.1:9701/quirks.html'); await sleep(2500);
const r = await waitFor(() => view.evaluate(() => document.compatMode === 'BackCompat' && !!document.getElementById('q')), { timeout: 8000 });
const fs = await view.evaluate(() => getComputedStyle(document.getElementById('q')).fontSize);
const rfs = await real.evaluate(() => getComputedStyle(document.getElementById('q')).fontSize);
const d = await domDiff(await canon(real), await canon(view));
console.log(JSON.stringify({ quirksMirror: r, fontMirror: fs, fontReal: rfs, domDiff: d.changed }));
await browser.close(); server.kill(); app.close();
