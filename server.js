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
const MAX_UPLOADS_TOTAL = 1024 * 1024 * 1024;
// The extension's ID is pinned by the "key" in its manifest; only it may act as the host.
const EXTENSION_ID = process.env.DOPPEL_EXTENSION_ID || 'hfhniihinjjdnlnopmjdpkkppdbbcpjo';
// LAN mode: every device needs this key (given once in the URL, then kept as a cookie).
const LAN_KEY = crypto.randomBytes(12).toString('hex');

// ---------------------------------------------------------------------------------------------
// State
let host = null;           // the extension's WebSocket
let topUrl = '';           // real URL of the shared tab
let topMode = 's';         // 's' standards / 'q' quirks
const viewers = new Map(); // vid -> ws
let nextVid = 1;
const uploads = new Map(); // token -> absolute path
let uploadBytes = 0;
const navTokens = new Map(); // one-time tokens allowing a freshly opened mirror to steer the tab
// Mirror loads started by a Chrome extension (Claude in Chrome, automation tools). Chrome labels
// them Sec-Fetch-Site: cross-site, same as a link on any website, so the bootstrap can't trust
// them; the Doppel extension sees their unforgeable webRequest initiator and reports them here.
const extNavs = [];
function takeExtNav(path) {
  const now = Date.now();
  while (extNavs.length && now - extNavs[0].at > 15000) extNavs.shift();
  const i = extNavs.findIndex((e) => e.path === path);
  if (i < 0) return false;
  extNavs.splice(i, 1);
  return true;
}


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
function cookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}
const keyOk = (req) => cookie(req, 'doppel_k') === LAN_KEY;
// LAN mode: requests from other devices must carry the access key. This computer is trusted.
const authed = (req) => !LAN || isLoopback(req.socket.remoteAddress) || keyOk(req);

// Addresses on this machine or the local network. In LAN mode another device must not be able
// to use the proxy to reach them with your cookies (routers, dev servers, Docker, Jupyter...).
function privateHost(hostname) {
  const h = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return false;
  const [a, b] = [+m[1], +m[2]];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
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
    // Proxied bytes come from arbitrary sites. If a response is ever rendered as a document
    // (HTML, SVG) it must not run script on the mirror's origin.
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
  });
  res.end(r.body);
}

// Only subresources are proxied, never documents (see above), and never on behalf of another
// device for addresses on this machine or network.
const SUBRESOURCE = new Set(['image', 'style', 'font', 'empty', 'manifest', 'track', 'audio', 'video']);
function proxyAllowed(req, target) {
  const dest = req.headers['sec-fetch-dest'];
  if (dest ? !SUBRESOURCE.has(dest) : /text\/html/.test(req.headers.accept || '')) return false;
  if (LAN && !isLoopback(req.socket.remoteAddress)) {
    let t;
    try { t = new URL(target); } catch { return false; }
    if (privateHost(t.hostname) && t.origin !== topOrigin()) return false;
  }
  return true;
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

function bootstrap(req, res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  // Only a mirror opened by the user (typed, bookmarked, reloaded, same-origin link) may steer the
  // real tab to its own path. A page opened by another website (window.open) may not.
  const site = req.headers['sec-fetch-site'];
  const trusted = site ? site === 'none' || site === 'same-origin' : LAN && keyOk(req);
  if (DEBUG) log(`bootstrap ${req.url} sec-fetch-site=${site} sec-fetch-user=${req.headers['sec-fetch-user']} trusted=${trusted}`);
  let token = '';
  if (trusted) {
    token = crypto.randomBytes(12).toString('hex');
    navTokens.set(token, Date.now());
    for (const [k, at] of navTokens) if (Date.now() - at > 60000) navTokens.delete(k);
  }
  const client = readClient('mirror.js')
    .replace("/*__DOPPEL_NAV__*/''", JSON.stringify(token))
    .replace(/<\/script/gi, '<\\/script');
  const doctype = topMode === 'q' ? '' : '<!DOCTYPE html>';
  // Mirrored <script> tags and inline handlers stay in the DOM (identical to the real page) but can
  // never run: only the nonce'd mirror client may execute. The policy is set with a <meta> rather
  // than a header: it stays in force after the client replaces the document, and (unlike a header
  // policy) it doesn't make Chrome blank out the mirrored elements' nonce attributes.
  const csp = `script-src 'nonce-${nonce}'; worker-src 'self'; object-src 'none'; frame-src 'self'`;
  const html = `${doctype}<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><script nonce="${nonce}">${client}</script></head><body></body></html>`;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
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
    'referrer-policy': 'same-origin',
    'x-frame-options': 'SAMEORIGIN',
  });
  res.end(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy" content="script-src 'none'; object-src 'none'; frame-src 'self'"></head><body></body></html>`);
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
  if (LAN && url.searchParams.get('k') === LAN_KEY) {
    url.searchParams.delete('k');
    res.writeHead(302, {
      'set-cookie': `doppel_k=${LAN_KEY}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
      location: url.pathname + url.search,
    });
    res.end();
    return;
  }
  if (!authed(req)) {
    res.writeHead(401, { 'content-type': 'text/plain' });
    res.end('Doppel: open the full link (with ?k=...) printed by the server.');
    return;
  }

  try {
    if (p === '/__doppel/sw.js') {
      res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store', 'service-worker-allowed': '/' });
      res.end(readClient('sw.js'));
      return;
    }
    if (p === '/__doppel/proxy') {
      if (isDocRequest(req) === 'frame') { blankFrame(res); return; }
      const target = url.searchParams.get('u') || '';
      if (!fromMirror(req) || !proxyAllowed(req, target)) { res.writeHead(403); res.end(); return; }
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
      const target = origin + (slash < 0 ? '/' : rest.slice(slash)) + url.search;
      if (!fromMirror(req) || !proxyAllowed(req, target)) { res.writeHead(403); res.end(); return; }
      sendProxied(res, await hostFetch(target, req.headers.accept));
      return;
    }
    const kind = isDocRequest(req);
    if (kind === 'frame') { blankFrame(res); return; } // mirrored frames are filled in by the mirror
    if (p.startsWith('/__doppel/')) { res.writeHead(404); res.end(); return; }
    if (kind === 'doc') { bootstrap(req, res); return; }
    const origin = topOrigin();
    if (!host || !origin) { res.writeHead(404); res.end(); return; }
    const target = origin + p + url.search;
    if (!fromMirror(req) || !proxyAllowed(req, target)) { res.writeHead(403); res.end(); return; }
    sendProxied(res, await hostFetch(target, req.headers.accept));
  } catch (e) {
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});

// While files are dragged over the mirror their contents aren't readable yet (the browser only
// reveals them on drop), but the real page's drop zone should still react: it's shown empty
// stand-in files whose extensions give the same MIME types. The real files replace them on drop.
const STANDIN_EXT = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg',
  'image/avif': 'avif', 'image/bmp': 'bmp', 'image/x-icon': 'ico', 'image/heic': 'heic', 'image/tiff': 'tiff',
  'application/pdf': 'pdf', 'text/plain': 'txt', 'text/csv': 'csv', 'text/html': 'html', 'text/markdown': 'md',
  'text/css': 'css', 'text/javascript': 'js', 'application/json': 'json', 'application/xml': 'xml', 'text/xml': 'xml',
  'application/zip': 'zip', 'application/gzip': 'gz', 'application/x-tar': 'tar', 'application/x-7z-compressed': '7z',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/wav': 'wav',
  'audio/ogg': 'ogg', 'audio/flac': 'flac', 'audio/mp4': 'm4a', 'font/woff2': 'woff2', 'font/ttf': 'ttf',
  'application/msword': 'doc', 'application/vnd.ms-excel': 'xls', 'application/vnd.ms-powerpoint': 'ppt',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/rtf': 'rtf', 'application/epub+zip': 'epub',
};
function standIn(type) {
  const ext = STANDIN_EXT[type];
  const file = path.join(UPLOAD_DIR, 'standin', ext ? `file.${ext}` : 'file');
  if (!fs.existsSync(file)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  return file;
}

// Files picked in the mirror arrive over the viewer's WebSocket: [u32 header length][JSON][bytes].
function onUpload(ws, buf) {
  if (buf.length < 4 || buf.length > MAX_UPLOAD) return;
  const hl = buf.readUInt32BE(0);
  let h;
  try { h = JSON.parse(buf.subarray(4, 4 + hl).toString()); } catch { return; }
  if (h.t !== 'upload') return;
  const reply = (token) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'uploaded', seq: h.seq, token })); };
  const body = buf.subarray(4 + hl);
  if (uploadBytes + body.length > MAX_UPLOADS_TOTAL) return reply(null);
  let name = path.basename(String(h.name || 'file')).replace(/[^\w.\- ()]/g, '_').slice(0, 120);
  if (!name || /^\.+$/.test(name)) name = 'file';
  try {
    const file = path.join(fs.mkdtempSync(path.join(UPLOAD_DIR, 'f-')), name);
    fs.writeFile(file, body, (err) => {
      if (err) return reply(null);
      uploadBytes += body.length;
      const token = crypto.randomBytes(12).toString('hex');
      uploads.set(token, file);
      reply(token);
    });
  } catch { reply(null); }
}

// ---------------------------------------------------------------------------------------------
// WebSockets
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 * 1024, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  let p;
  try { p = new URL(req.url, 'http://x').pathname; } catch { socket.destroy(); return; }
  const origin = req.headers.origin || '';
  let ok = false;
  if (p === '/__doppel/host') ok = isLoopback(req.socket.remoteAddress) && origin === `chrome-extension://${EXTENSION_ID}`;
  else if (p === '/__doppel/ws') ok = hostOk(req.headers.host) && sameOrigin(origin, req.headers.host) && authed(req);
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
      case 'xnav': // another extension opened the mirror at this path (see background.js)
        if (typeof m.path === 'string') {
          extNavs.push({ path: m.path, at: Date.now() });
          if (extNavs.length > 32) extNavs.shift();
        }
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

const INPUT = new Set(['ptr', 'wheel', 'key', 'text', 'val', 'scroll', 'vp', 'hist', 'nav', 'files', 'drop', 'dragover', 'dragleave']);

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
      const path = typeof m.path === 'string' ? m.path : '/';
      const reqPath = path.split('#')[0]; // the fragment never reaches the network
      let trusted = typeof m.nt === 'string' && navTokens.delete(m.nt);
      if (!trusted) trusted = takeExtNav(reqPath);
      ws.vp = { t: 'vp', w: m.w | 0, h: m.h | 0, drive: trusted };
      if (!host) return;
      toHost({ t: 'in', vid, m: ws.vp });
      toHost({ t: 'join', vid });
      // Typing a path in the mirror's address bar navigates the real tab there.
      const steer = () => {
        const origin = topOrigin();
        if (!host || ws.readyState !== 1 || !origin || path === '/' || path.startsWith('/__doppel/')) return;
        const cur = new URL(topUrl);
        if (cur.pathname + cur.search + cur.hash !== path) toHost({ t: 'in', vid, m: { t: 'nav', url: origin + path } });
      };
      if (trusted) steer();
      else if (path !== '/') {
        // The extension's report normally lands long before the page boots, but it travels a
        // different pipe than the page load: give it a moment before deciding.
        let tries = 0;
        const again = () => {
          if (takeExtNav(reqPath)) { ws.vp.drive = true; toHost({ t: 'in', vid, m: ws.vp }); steer(); }
          else if (++tries < 4) setTimeout(again, 150);
        };
        setTimeout(again, 150);
      }
      return;
    }
    if (m.t === 'resync') { // the viewer noticed it's out of step: send it fresh snapshots
      if (host && Date.now() - (ws.lastResync || 0) > 2000) { ws.lastResync = Date.now(); toHost({ t: 'join', vid }); }
      return;
    }
    if (!INPUT.has(m.t) || !host) return;
    if (m.t === 'vp') ws.vp = { t: 'vp', w: m.w | 0, h: m.h | 0 };
    if (m.t === 'files' || m.t === 'drop') {
      m.paths = (Array.isArray(m.tokens) ? m.tokens : []).map((tk) => uploads.get(tk)).filter(Boolean);
      delete m.tokens;
    }
    if (m.t === 'dragover') {
      const kinds = Array.isArray(m.kinds) ? m.kinds.slice(0, 16) : [];
      m.paths = [];
      m.items = [];
      for (const k of kinds) {
        const type = k && typeof k.type === 'string' ? k.type.slice(0, 200) : '';
        if (k && k.k === 'f') { try { m.paths.push(standIn(type)); } catch {} } else if (type) m.items.push({ mimeType: type, data: '' });
      }
      delete m.kinds;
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
      for (const a of list || []) if (a.family === 'IPv4' && !a.internal) console.log(`           http://${a.address}:${PORT}/?k=${LAN_KEY}`);
    }
    console.log('\n  ⚠  LAN mode: anyone you give the link to can use the shared tab as you.');
    console.log('     The key in the link changes every time the server starts.');
  }
  console.log('\n  Click the Doppel extension icon in Chrome → "Share this tab".\n');
});

process.on('exit', () => { try { fs.rmSync(UPLOAD_DIR, { recursive: true, force: true }); } catch {} });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
// Leftovers from runs that crashed
try {
  for (const d of fs.readdirSync(os.tmpdir())) {
    const full = path.join(os.tmpdir(), d);
    if (d.startsWith('doppel-uploads-') && full !== UPLOAD_DIR && Date.now() - fs.statSync(full).mtimeMs > 86400000) fs.rmSync(full, { recursive: true, force: true });
  }
} catch {}
