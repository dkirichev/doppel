// Renders the Doppel logo (two overlapping circles: the page and its twin) to PNG icons.
import puppeteer from 'puppeteer';
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
<defs><radialGradient id="g" cx="35%" cy="35%" r="70%"><stop offset="0" stop-color="#c9bbff"/><stop offset=".6" stop-color="#7c5cff"/><stop offset="1" stop-color="#5a3fe0"/></radialGradient></defs>
<rect width="128" height="128" rx="28" fill="#101116"/>
<circle cx="76" cy="64" r="34" fill="#3d2f8f"/>
<circle cx="54" cy="64" r="34" fill="url(#g)"/>
</svg>`;
const browser = await puppeteer.launch({ headless: true });
const page = await browser.newPage();
for (const s of [16, 32, 48, 128]) {
  await page.setViewport({ width: s, height: s });
  await page.setContent(`<style>html,body{margin:0;background:transparent}</style><img src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}" width="${s}" height="${s}">`);
  await page.screenshot({ path: `extension/icons/${s}.png`, omitBackground: true });
}
await browser.close();
