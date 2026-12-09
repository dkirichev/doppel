// Tiny static server for fixtures. Each port is a separate origin.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const dir = new URL('./fixtures/', import.meta.url).pathname;
const types = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.js': 'text/javascript' };
export function serveFixtures(port, xorigin) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let p = new URL(req.url, 'http://x').pathname;
      if (p === '/' || p === '/spa-route') p = '/app.html';
      if (p === '/__doppel/proxy') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('the real page sees an innocent URL'); return; }
      const f = path.join(dir, path.normalize(p));
      if (!f.startsWith(dir) || !fs.existsSync(f)) { res.writeHead(404); res.end('nope'); return; }
      let body = fs.readFileSync(f);
      if (p.endsWith('.html')) body = Buffer.from(body.toString().replaceAll('XORIGIN', xorigin || ''));
      res.writeHead(200, { 'content-type': types[path.extname(f)] || 'application/octet-stream' });
      res.end(body);
    }).listen(port, '127.0.0.1', () => resolve(srv));
  });
}
