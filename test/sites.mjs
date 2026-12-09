// Fidelity check on real websites: DOM diff + screenshot diff between the real tab and the mirror.
import fs from 'node:fs';
import { PNG } from 'pngjs';
import pixelmatch from 'pixelmatch';
import { startServer, launch, share, canon, domDiff, waitFor, sleep } from './lib.mjs';

const SITES = (process.argv[2] ? process.argv.slice(2) : [
  'https://example.com/',
  'https://en.wikipedia.org/wiki/Doppelg%C3%A4nger',
  'https://news.ycombinator.com/',
  'https://github.com/puppeteer/puppeteer',
  'https://developer.mozilla.org/en-US/docs/Web/API/ShadowRoot',
  'https://react.dev/',
  'https://lit.dev/',
  'https://www.youtube.com/',
  'https://www.bbc.com/news',
  'https://www.reddit.com/r/programming/',
]);
const PORT = 9791;
const out = new URL('./out/', import.meta.url).pathname;
fs.mkdirSync(out, { recursive: true });
const server = await startServer(PORT);
const { browser, worker } = await launch();
const rows = [];

for (const url of SITES) {
  const name = new URL(url).hostname.replace(/^www\./, '') + new URL(url).pathname.replace(/\W+/g, '_').slice(0, 30);
  let real, view;
  try {
    real = await browser.newPage({ type: 'window' });
    await real.goto(url, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
    await sleep(1500);
    await share(worker, real, PORT);
    view = await browser.newPage({ type: 'window' });
    const errors = [];
    view.on('pageerror', (e) => errors.push(e.message));
    await view.goto(`http://localhost:${PORT}/`, { waitUntil: 'load', timeout: 30000 });
    await waitFor(() => view.evaluate(() => document.body && document.body.childElementCount > 0), { timeout: 15000 });
    await view.waitForNetworkIdle({ idleTime: 1000, timeout: 20000 }).catch(() => {});
    await sleep(2500);
    // compare at (nearly) the same moment
    const [a, b] = await Promise.all([canon(real), canon(view)]);
    const d = await domDiff(a, b);
    const [ra, rb] = await Promise.all([real.screenshot(), view.screenshot()]);
    fs.writeFileSync(`${out}${name}-real.png`, ra);
    fs.writeFileSync(`${out}${name}-mirror.png`, rb);
    const A = PNG.sync.read(ra), B = PNG.sync.read(rb);
    let pix = null;
    if (A.width === B.width && A.height === B.height) {
      const diff = new PNG({ width: A.width, height: A.height });
      const n = pixelmatch(A.data, B.data, diff.data, A.width, A.height, { threshold: 0.15 });
      fs.writeFileSync(`${out}${name}-diff.png`, PNG.sync.write(diff));
      pix = n / (A.width * A.height);
    }
    const row = { name, nodes: d.total, domDiff: d.changed, sim: d.similarity.toFixed(4), pixDiff: pix === null ? `size ${A.width}x${A.height} vs ${B.width}x${B.height}` : (pix * 100).toFixed(2) + '%', errors: errors.length };
    rows.push(row);
    console.log(JSON.stringify(row));
    if (process.env.VERBOSE) console.log(d.samples.join('\n'));
    fs.writeFileSync(`${out}${name}-domdiff.txt`, d.samples.join('\n\n'));
  } catch (e) {
    rows.push({ name, error: e.message });
    console.log(name, 'ERROR', e.message);
  }
  await worker.evaluate(() => doppel.stop()).catch(() => {});
  await view?.close().catch(() => {});
  await real?.close().catch(() => {});
}
console.table(rows);
await browser.close();
server.kill();
