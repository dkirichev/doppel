// Long-running demo host: shares a real page from Chrome for Testing until killed.
// Usage: node test/host.mjs <url> [port]
import { startServer, launch, share, sleep } from './lib.mjs';
const url = process.argv[2] || 'https://en.wikipedia.org/wiki/Main_Page';
const port = +(process.argv[3] || 8787);
const server = await startServer(port);
const { browser, worker } = await launch();
const real = await browser.newPage({ type: 'window' });
await real.goto(url, { waitUntil: 'networkidle2', timeout: 45000 }).catch(() => {});
console.log(JSON.stringify(await share(worker, real, port)));
console.log('READY', `http://localhost:${port}/`);
setInterval(async () => {
  try { console.log('real:', real.url(), '| title:', await real.title()); } catch {}
}, 5000);
const bye = () => { server.kill(); setTimeout(() => process.exit(0), 1500); browser.close().catch(() => {}).finally(() => process.exit(0)); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
await new Promise(() => {});
