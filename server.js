#!/usr/bin/env node
'use strict';
// Doppel server: serves the mirror on localhost and relays between the Chrome extension
// (the "host", which owns the real tab) and any number of viewers.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

// ---------------------------------------------------------------------------------------------
// Config
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name) => { const a = argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.split('=')[1] : undefined; };
if (flag('help') || flag('h')) {
  console.log(`Usage: node server.js [--port=8787] [--lan]

  --port=N   Port to listen on (default 8787, or $PORT)
  --lan      Also accept viewers from your local network (default: this computer only)`);
  process.exit(0);
}
const PORT = Number(opt('port') || process.env.PORT || 8787);
const LAN = flag('lan');
const DEBUG = !!process.env.DOPPEL_DEBUG;
const HOST = LAN ? '0.0.0.0' : '127.0.0.1';
const CLIENT_DIR = path.join(__dirname, 'client');
const UPLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'doppel-uploads-'));
const MAX_UPLOAD = 200 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// State
let host = null;           // the extension's WebSocket
let topUrl = '';           // real URL of the shared tab
let topMode = 's';         // 's' standards / 'q' quirks
const viewers = new Map(); // vid -> ws
let nextVid = 1;
const uploads = new Map(); // token -> absolute path

// ---------------------------------------------------------------------------------------------
// Origin / host checks.
// Plain IP addresses and localhost names only: blocks DNS-rebinding attacks, where a hostile
// website points its own domain at 127.0.0.1 to reach this server from your browser.
const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
function hostOk(hostHeader) {
  if (!hostHeader) return false;
  let name;
  try { name = new URL(`http://${hostHeader}`).hostname; } catch { return false; }
  if (LOCAL_NAMES.has(name) || name.endsWith('.localhost')) return true;
  return LAN && (/^\d{1,3}(\.\d{1,3}){3}$/.test(name) || name.startsWith('['));
}
const isLoopback = (a) => a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
function sameOrigin(origin, hostHeader) {
  try { return new URL(origin).host === hostHeader; } catch { return false; }
}

// ---------------------------------------------------------------------------------------------
// Proxy: assets are fetched by the extension, inside the user's real browser session.
const CACHE_MAX = 256 * 1024 * 1024;
const CACHE_TTL = 10 * 60 * 1000;
const cache = new Map(); // url -> {status, type, body, at}
let cacheBytes = 0;
const inflight = new Map(); // url -> Promise
const pendingFetch = new Map(); // rid -> resolve
let nextRid = 1;

function cacheGet(url) {
  const e = cache.get(url);
  if (!e) return null;
  if (Date.now() - e.at > CACHE_TTL) { cache.delete(url); cacheBytes -= e.body.length; return null; }
  cache.delete(url); cache.set(url, e); // LRU bump
  return e;
}
function cachePut(url, e) {
  if (e.status !== 200 || e.body.length > 32 * 1024 * 1024) return;
  cache.set(url, e);
  cacheBytes += e.body.length;
  for (const [k, v] of cache) {
    if (cacheBytes <= CACHE_MAX) break;
    cache.delete(k); cacheBytes -= v.body.length;
  }
}
function clearCache() { cache.clear(); cacheBytes = 0; }

function hostFetch(url, accept) {
  const hit = cacheGet(url);
  if (hit) return Promise.resolve(hit);
  if (inflight.has(url)) return inflight.get(url);
  const p = new Promise((resolve) => {
    if (!host) return resolve({ status: 503, type: 'text/plain', body: Buffer.from('Doppel: nothing is being shared') });
    const rid = nextRid++;
    const timer = setTimeout(() => {
      pendingFetch.delete(rid);
      resolve({ status: 504, type: 'text/plain', body: Buffer.alloc(0) });
    }, 30000);
    pendingFetch.set(rid, (r) => { clearTimeout(timer); resolve(r); });
    host.send(JSON.stringify({ t: 'fetch', rid, url, accept }));
  }).then((r) => { inflight.delete(url); r.at = Date.now(); cachePut(url, r); return r; });
  inflight.set(url, p);
  return p;
}

function sendProxied(res, r) {
  res.writeHead(r.status === 0 ? 502 : r.status, {
    'content-type': r.type || 'application/octet-stream',
    'content-length': r.body.length,
    'cache-control': 'private, max-age=300',
    'cross-origin-resource-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
  });
  res.end(r.body);
}

// Proxied responses are fetched with the user's real cookies, so only the mirror itself may ask
// for them. Another website open in the same browser must never be able to read (or even
// trigger) them. Fetch Metadata tells us who's asking; on plain-http LAN addresses browsers
// don't send it, so fall back to the Referer (the mirror sends it to its own origin only).
function fromMirror(req) {
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const ref = req.headers.referer;
  if (!ref) return false;
  try { return new URL(ref).host === req.headers.host; } catch { return false; }
}

// /__doppel/o/<base64url origin>/rest  ->  https://origin/rest
const encOrigin = (o) => Buffer.from(o).toString('base64url');
function decOrigin(s) {
  try {
    const o = Buffer.from(s, 'base64url').toString();
    const u = new URL(o);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch { return null; }
}
function topOrigin() {
  try { return new URL(topUrl).origin; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------
// Documents
function readClient(file) { return fs.readFileSync(path.join(CLIENT_DIR, file), 'utf8'); }

function bootstrap(res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  const client = readClient('mirror.js').replace(/<\/script/gi, '<\\/script');
  const doctype = topMode === 'q' ? '' : '<!DOCTYPE html>';
  const html = `${doctype}<html><head><meta charset="utf-8"><script nonce="${nonce}">${client}</script></head><body></body></html>`;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // Mirrored <script> tags and inline handlers stay in the DOM (identical to the real page)
    // but can never run: only the nonce'd mirror client is allowed to execute.
    'content-security-policy': `script-src 'nonce-${nonce}'; worker-src 'self'; object-src 'none'; frame-ancestors 'self'`,
    'referrer-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
    'x-content-type-options': 'nosniff',
  });
  res.end(html);
}

function blankFrame(res) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "script-src 'none'; object-src 'none'; frame-ancestors 'self'",
    'referrer-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
  });
  res.end('<!DOCTYPE html><html><head></head><body></body></html>');
}

function isDocRequest(req) {
  const dest = req.headers['sec-fetch-dest'];
  if (dest) return dest === 'document' ? 'doc' : dest === 'iframe' || dest === 'frame' ? 'frame' : null;
  // Older browsers / plain http on a LAN address don't send Sec-Fetch-*.
  return /text\/html/.test(req.headers.accept || '') ? 'doc' : null;
}

// ---------------------------------------------------------------------------------------------
// HTTP
const server = http.createServer(async (req, res) => {
  if (!hostOk(req.headers.host)) { res.writeHead(403); res.end('Forbidden host'); return; }
  let url;
  try { url = new URL(req.url, 'http://x'); } catch { res.writeHead(400); res.end(); return; }
  const p = url.pathname;

  try {
    if (p === '/__doppel/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'service-worker-allowed': '/' });
      res.end(readClient('sw.js'));
      return;
    }
    if (p === '/__doppel/proxy') {
      if (!fromMirror(req)) { res.writeHead(403); res.end(); return; }
      const target = url.searchParams.get('u') || '';
      let t;
      try { t = new URL(target); } catch { res.writeHead(400); res.end(); return; }
      if (t.protocol !== 'http:' && t.protocol !== 'https:') { res.writeHead(400); res.end(); return; }
      sendProxied(res, await hostFetch(t.href, req.headers.accept));
      return;
    }
    if (p.startsWith('/__doppel/o/')) {
      const rest = p.slice('/__doppel/o/'.length);
      const slash = rest.indexOf('/');
      const origin = decOrigin(slash < 0 ? rest : rest.slice(0, slash));
      if (!origin) { res.writeHead(404); res.end(); return; }
      if (isDocRequest(req)) { blankFrame(res); return; }
      if (!fromMirror(req)) { res.writeHead(403); res.end(); return; }
      sendProxied(res, await hostFetch(origin + (slash < 0 ? '/' : rest.slice(slash)) + url.search, req.headers.accept));
      return;
    }
    if (p.startsWith('/__doppel/')) { res.writeHead(404); res.end(); return; }

    const kind = isDocRequest(req);
    if (kind === 'doc') { bootstrap(res); return; }
    if (kind === 'frame') { blankFrame(res); return; }
    const origin = topOrigin();
    if (!host || !origin) { res.writeHead(404); res.end(); return; }
    if (!fromMirror(req)) { res.writeHead(403); res.end(); return; }
    sendProxied(res, await hostFetch(origin + p + url.search, req.headers.accept));
  } catch (e) {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// Files picked in the mirror arrive over the viewer's WebSocket: [u32 header length][JSON][bytes].
function onUpload(ws, buf) {
  if (buf.length < 4 || buf.length > MAX_UPLOAD) return;
  const hl = buf.readUInt32BE(0);
  let h;
  try { h = JSON.parse(buf.subarray(4, 4 + hl).toString()); } catch { return; }
  if (h.t !== 'upload') return;
  const name = path.basename(String(h.name || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 120) || 'file';
  const dir = fs.mkdtempSync(path.join(UPLOAD_DIR, 'f-'));
  const file = path.join(dir, name);
  fs.writeFile(file, buf.subarray(4 + hl), (err) => {
    if (err) return;
    const token = crypto.randomBytes(12).toString('hex');
    uploads.set(token, file);
    if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'uploaded', seq: h.seq, token }));
  });
}

// ---------------------------------------------------------------------------------------------
// WebSockets
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  let p;
  try { p = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
  const origin = req.headers.origin || '';
  let ok = false;
  if (p === '/__doppel/host') ok = isLoopback(req.socket.remoteAddress) && origin.startsWith('chrome-extension://');
  else if (p === '/__doppel/ws') ok = hostOk(req.headers.host) && sameOrigin(origin, req.headers.host);
  if (!ok) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => (p === '/__doppel/host' ? onHost(ws) : onViewer(ws)));
});

function broadcast(data, droppable) {
  for (const v of viewers.values()) {
    if (v.readyState !== 1) continue;
    if (droppable && v.bufferedAmount > 8 * 1024 * 1024) continue;
    v.send(data);
  }
}
function toHost(msg) { if (host && host.readyState === 1) host.send(JSON.stringify(msg)); }

function onHost(ws) {
  if (host) host.close(4000, 'Replaced by a new share');
  host = ws;
  clearCache();
  log('▶ Tab shared');
  broadcast(JSON.stringify({ t: 'state', sharing: true }));
  toHost({ t: 'viewers', n: viewers.size });
  for (const [vid, v] of viewers) {
    if (v.vp) toHost({ t: 'in', vid, m: v.vp });
    toHost({ t: 'join', vid });
  }

  ws.on('message', (data, isBinary) => {
    if (host !== ws) return;
    if (isBinary) return onHostBinary(data);
    const s = data.toString();
    let m;
    try { m = JSON.parse(s); } catch { return; }
    if (DEBUG && m.t === 'snap' && m.f === 0) log('iframes: ' + (s.match(/"n":"iframe"[^}]*\}[^}]*\}/g) || []).map((x) => x.slice(0, 200)).join(' || ') + ' fr=' + (s.match(/"fr":\d+/g) || []).join(','));
    if (DEBUG && m.t !== 'px') log(`host → ${m.t} f=${m.f ?? ''} ${m.to ? 'to=' + m.to : ''} ${m.t === 'ops' ? m.ops.map((o) => o.o).join('') .slice(0, 80) : m.t === 'snap' ? m.doc.url : m.url || ''}`);
    switch (m.t) {
      case 'snap':
        if (m.f === 0 && m.doc) {
          if (m.doc.url) topUrl = m.doc.url;
          topMode = m.doc.cm === 'q' ? 'q' : 's';
        }
        if (m.to) { const v = viewers.get(m.to); if (v && v.readyState === 1) v.send(s); }
        else broadcast(s);
        break;
      case 'top':
        if (m.url) {
          if (originOf(m.url) !== originOf(topUrl)) clearCache();
          topUrl = m.url;
        }
        broadcast(s);
        break;
      case 'px': broadcast(s, true); break;
      case 'grab': broadcast(s, true); break;
      case 'ops': case 'gone': case 'furl': case 'dialog': case 'chooser':
        broadcast(s);
        break;
    }
  });
  ws.on('close', () => {
    if (host !== ws) return;
    host = null;
    for (const r of pendingFetch.values()) r({ status: 503, type: 'text/plain', body: Buffer.alloc(0) });
    pendingFetch.clear();
    broadcast(JSON.stringify({ t: 'state', sharing: false }));
    log('■ Sharing stopped');
  });
}
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };

function onHostBinary(buf) {
  if (buf.length < 4) return;
  const hl = buf.readUInt32BE(0);
  let h;
  try { h = JSON.parse(buf.subarray(4, 4 + hl).toString()); } catch { return; }
  if (h.t === 'fetched') {
    const r = pendingFetch.get(h.rid);
    if (r) { pendingFetch.delete(h.rid); r({ status: h.status, type: h.type, body: Buffer.from(buf.subarray(4 + hl)) }); }
  }
}

const INPUT = new Set(['ptr', 'wheel', 'key', 'text', 'val', 'scroll', 'vp', 'hist', 'nav', 'files']);

function onViewer(ws) {
  const vid = nextVid++;
  ws.vid = vid;
  viewers.set(vid, ws);
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({ t: 'hi', vid, sharing: !!host, url: topUrl }));
  toHost({ t: 'viewers', n: viewers.size });
  log(`+ viewer ${vid} (${viewers.size} watching)`);

  ws.on('message', (data, isBinary) => {
    if (isBinary) { onUpload(ws, data); return; }
    if (data.length > 4 * 1024 * 1024) return;
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (m.t === 'hello') {
      ws.vp = { t: 'vp', w: m.w | 0, h: m.h | 0, drive: true };
      if (!host) return;
      toHost({ t: 'in', vid, m: ws.vp });
      toHost({ t: 'join', vid });
      // Typing a path in the mirror's address bar navigates the real tab there.
      const origin = topOrigin();
      if (origin && typeof m.path === 'string' && m.path !== '/' && !m.path.startsWith('/__doppel/')) {
        const want = origin + m.path;
        const cur = new URL(topUrl);
        if (cur.pathname + cur.search !== m.path) toHost({ t: 'in', vid, m: { t: 'nav', url: want } });
      }
      return;
    }
    if (!INPUT.has(m.t) || !host) return;
    if (m.t === 'vp') ws.vp = { t: 'vp', w: m.w | 0, h: m.h | 0 };
    if (m.t === 'files') {
      m.paths = (Array.isArray(m.tokens) ? m.tokens : []).map((tk) => uploads.get(tk)).filter(Boolean);
      delete m.tokens;
    }
    toHost({ t: 'in', vid, m });
  });
  ws.on('close', () => {
    viewers.delete(vid);
    toHost({ t: 'viewers', n: viewers.size });
    toHost({ t: 'left', vid });
    log(`- viewer ${vid} (${viewers.size} watching)`);
  });
}

setInterval(() => {
  for (const ws of viewers.values()) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 30000);

// ---------------------------------------------------------------------------------------------
function log(s) { console.log(`[${new Date().toLocaleTimeString()}] ${s}`); }

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. Try: node server.js --port=${PORT + 1}`);
  else console.error(e);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Doppel is running.\n\n  Mirror:  http://localhost:${PORT}/`);
  if (LAN) {
    for (const list of Object.values(os.networkInterfaces())) {
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`           http://${a.address}:${PORT}/`);
    }
    console.log('\n  ⚠  LAN mode: anyone on your network who opens the mirror can control the shared tab.');
  }
  console.log('\n  Click the Doppel extension icon in Chrome → "Share this tab".\n');
});

const cleanup = () => { try { fs.rmSync(UPLOAD_DIR, { recursive: true, force: true }); } catch {} process.exit(0); };
process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);
