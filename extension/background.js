// Doppel background worker.
// Owns the sharing session: talks to the local Doppel server, injects the capture script into
// every frame of the shared tab, relays DOM streams out and viewer input back in (as trusted
// input through the Chrome debugger), and fetches assets with the tab's own session.

const DEFAULTS = { port: 8787, control: true, matchSize: true };
const settings = { ...DEFAULTS };
const ready = chrome.storage.local.get(DEFAULTS).then((v) => Object.assign(settings, v));
chrome.action.setBadgeText({ text: '' }); // a fresh worker has no session

// When another extension (Claude in Chrome, an automation tool) opens the mirror at some path,
// Chrome sends the request as Sec-Fetch-Site: cross-site, exactly like a link on a random
// website, so the server won't let it steer the real tab. Chrome does record who started it:
// `initiator` is chrome-extension://<id>, which no web page can forge. Report those loads so the
// server treats them like a typed address. (Any extension allowed to do this can already steer
// tabs directly, so it gains nothing new.)
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (!S.ws || !d.initiator?.startsWith('chrome-extension://')) return;
  let u;
  try { u = new URL(d.url); } catch { return; }
  if (!LOOPBACK.has(u.hostname) || u.port !== String(settings.port)) return;
  send({ t: 'xnav', path: u.pathname + u.search });
}, { urls: ['http://*/*'], types: ['main_frame'] });

const S = {
  tabId: null,
  ws: null,
  ports: new Map(),      // extension frameId -> Port
  parents: new Map(),    // frameId -> parentFrameId
  viewers: 0,
  vps: new Map(),        // viewer id -> {w, h}
  driver: null,          // viewer whose window size the tab follows
  emulated: null,
  lastViewerInput: 0,
  media: new Map(),      // frameId -> [[id, x, y, w, h], ...] (frame viewport coords)
  frameOffsets: new Map(),
  casting: false,
  chooser: null,         // {backendNodeId, at}
  intercepting: false,
  drag: null,            // in-page drag being played out for a viewer: {data, entered, at, start}
  dragIntercept: false,
  xdrag: null,           // something dragged in from outside, hovering the mirror: {data, vid}
  lastPtr: null,
  error: '',
  topUrl: '',
  paths: new Map(),      // frameId -> window index path from top (for linking iframes)
  visible: true,         // is the shared tab really on screen (focus emulation hides this from the page)
  lastCastFrame: 0,
};
let keepAlive = 0;
let tickTimer = 0;
let mediaTimer = 0;
let interceptTimer = 0;

// ---------------------------------------------------------------------------------------------
// Popup API
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  (async () => {
    await ready;
    if (msg.cmd !== 'status') S.error = '';
    try {
      if (msg.cmd === 'start') await start(msg.tabId);
      else if (msg.cmd === 'stop') await stop();
      else if (msg.cmd === 'set') await updateSettings(msg.settings || {});
    } catch (e) {
      S.error = e.message || String(e);
    }
    reply(status());
  })();
  return true;
});

function status() {
  return { sharing: S.tabId !== null, tabId: S.tabId, viewers: S.viewers, error: S.error, settings: { ...settings } };
}

async function updateSettings(next) {
  Object.assign(settings, next);
  await chrome.storage.local.set(settings);
  if (S.tabId !== null) {
    if (!settings.matchSize) await clearEmulation();
    else applyEmulation();
  }
}

// ---------------------------------------------------------------------------------------------
// Session lifecycle
let session = 0; // bumps on every start/stop, so an interrupted start() can tell it's stale

async function start(tabId) {
  await stop();
  const my = ++session;
  const stale = () => my !== session;
  const tab = await chrome.tabs.get(tabId);
  if (!/^https?:|^file:/.test(tab.url || '')) throw new Error('Doppel can only share normal web pages (http/https).');
  const ws = await connect(settings.port);
  if (stale()) { ws.close(); throw new Error('Sharing was stopped.'); }
  try {
    await attach(tabId);
  } catch (e) {
    ws.close();
    throw new Error(`Can't attach to this tab: ${e.message}`);
  }
  if (stale()) { ws.close(); chrome.debugger.detach({ tabId }).catch(() => {}); throw new Error('Sharing was stopped.'); }
  S.tabId = tabId;
  S.ws = ws;
  S.topUrl = tab.url;
  ws.onclose = () => { if (S.ws === ws) stop('Lost connection to the Doppel server.'); };
  await cdp('Page.enable').catch(() => {});
  // A background tab has no compositor: without focus emulation, mouse-move and wheel input
  // never gets acknowledged. It also keeps :focus / document.hasFocus() true for typing.
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  if (stale()) throw new Error('Sharing was stopped.');
  keepAlive = setInterval(() => send({ t: 'ping' }), 20000);
  tickTimer = setInterval(tick, 250);
  send({ t: 'top', url: tab.url });
  // Messages the server sent while we were attaching (viewers already waiting) are handled now.
  ws.onmessage = onServerMessage;
  for (const ev of ws.early.splice(0)) onServerMessage(ev);
  try {
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ['capture.js'], injectImmediately: true });
  } catch (e) {
    await stop();
    throw new Error(`Can't read this page: ${e.message}`);
  }
  if (stale()) return;
  chrome.action.setBadgeBackgroundColor({ color: '#7c5cff' });
  chrome.action.setBadgeText({ text: 'ON' });
}

// If the worker was restarted while sharing, Chrome may still hold our old debugger session.
async function attach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(e.message)) throw e;
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await chrome.debugger.attach({ tabId }, '1.3');
  }
}

async function stop(reason = '') {
  session++;
  const { tabId, ws } = S;
  inq.length = 0;
  S.dialogOpen = false;
  S.tabId = null;
  S.ws = null;
  clearInterval(keepAlive);
  clearInterval(tickTimer);
  clearInterval(mediaTimer);
  mediaTimer = 0;
  for (const p of S.ports.values()) { try { p.disconnect(); } catch {} }
  S.ports.clear();
  S.parents.clear();
  S.media.clear();
  S.paths.clear();
  S.frameOffsets.clear();
  S.vps.clear();
  S.driver = null;
  S.emulated = null;
  S.casting = false;
  S.viewers = 0;
  S.chooser = null;
  S.intercepting = false;
  S.drag = null;
  S.dragIntercept = false;
  S.xdrag = null;
  for (const p of pending.values()) p(null);
  pending.clear();
  if (tabId !== null) {
    try { await chrome.debugger.detach({ tabId }); } catch {}
    // Tear the capture scripts down completely (observers, listeners, timers).
    try {
      await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => { try { globalThis.__doppelCapture?.kill(); } catch {} globalThis.__doppelCapture = null; },
      });
    } catch {}
  }
  if (ws) { try { ws.close(); } catch {} }
  if (reason) S.error = reason;
  chrome.action.setBadgeText({ text: '' });
}

function connect(port) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(`ws://127.0.0.1:${port}/__doppel/host`); } catch (e) { reject(e); return; }
    ws.binaryType = 'arraybuffer';
    const fail = () => {
      clearTimeout(timer);
      reject(new Error(`Doppel server isn't running on port ${port}. Start it with: npm start`));
    };
    const timer = setTimeout(() => { try { ws.close(); } catch {} fail(); }, 3000);
    ws.early = [];
    ws.onmessage = (ev) => ws.early.push(ev); // held until the session is ready
    ws.onopen = () => { clearTimeout(timer); ws.onerror = null; resolve(ws); };
    ws.onerror = fail;
  });
}

function send(msg) {
  const ws = S.ws;
  if (ws && ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg));
}
function sendBinary(header, body) {
  const ws = S.ws;
  if (!ws || ws.readyState !== 1) return;
  const h = new TextEncoder().encode(JSON.stringify(header));
  const out = new Uint8Array(4 + h.length + body.byteLength);
  new DataView(out.buffer).setUint32(0, h.length);
  out.set(h, 4);
  out.set(new Uint8Array(body), 4 + h.length);
  ws.send(out.buffer);
}

const cdp = (method, params = {}, timeout = 4000) => Promise.race([
  chrome.debugger.sendCommand({ tabId: S.tabId }, method, params),
  new Promise((_, reject) => setTimeout(() => reject(new Error(`${method} timed out`)), timeout)),
]);

chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId !== S.tabId) return;
  stop(reason === 'canceled_by_user' ? 'Sharing was cancelled from the Chrome banner.' : `Debugger detached (${reason}).`);
});
chrome.tabs.onRemoved.addListener((tabId) => { if (tabId === S.tabId) stop('The shared tab was closed.'); });
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (tabId !== S.tabId) return;
  if (info.url) { S.topUrl = info.url; send({ t: 'top', url: info.url }); }
});

// Inject into frames as soon as they commit, so viewers see pages build progressively.
chrome.webNavigation.onCommitted.addListener((d) => {
  if (d.tabId !== S.tabId) return;
  if (d.frameId === 0) { S.parents.clear(); S.frameOffsets.clear(); }
  inject(d.frameId);
});
chrome.webNavigation.onDOMContentLoaded.addListener((d) => {
  if (d.tabId !== S.tabId) return;
  if (!S.ports.has(d.frameId)) inject(d.frameId);
});
// Back/forward cache restores don't always look like a commit; re-inject when one completes.
chrome.webNavigation.onCompleted.addListener((d) => {
  if (d.tabId !== S.tabId) return;
  if (!S.ports.has(d.frameId)) inject(d.frameId);
});
function inject(frameId) {
  chrome.scripting.executeScript({
    target: { tabId: S.tabId, frameIds: [frameId] }, files: ['capture.js'], injectImmediately: true,
  }).catch(() => {});
}

let tickN = 0;
async function tick() {
  if (S.tabId === null) return;
  for (const p of S.ports.values()) { try { p.postMessage({ q: 'tick' }); } catch {} }
  if (++tickN % 2) return;
  try {
    const tab = await chrome.tabs.get(S.tabId);
    const win = await chrome.windows.get(tab.windowId);
    S.visible = tab.active && win.state !== 'minimized';
  } catch {}
  // Canvas/video pixels: screencast when on screen, direct reads otherwise.
  if (S.media.size && S.viewers && (!S.visible || Date.now() - S.lastCastFrame > 1200)) {
    for (const f of S.media.keys()) { const p = S.ports.get(f); if (p) { try { p.postMessage({ q: 'grab' }); } catch {} } }
  }
}

function broadcastLinks(port) {
  for (const [fid, path] of S.paths) {
    const msg = { q: 'link', fid, path };
    if (port) { try { port.postMessage(msg); } catch {} } else for (const p of S.ports.values()) { try { p.postMessage(msg); } catch {} }
  }
}

// ---------------------------------------------------------------------------------------------
// Capture script ports
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'doppel') return;
  const tabId = port.sender?.tab?.id;
  const f = port.sender?.frameId ?? 0;
  if (tabId !== S.tabId || S.tabId === null) { port.disconnect(); return; }
  S.ports.set(f, port);
  port.onMessage.addListener((m) => onCapture(f, port, m));
  broadcastLinks(port);
  port.onDisconnect.addListener(() => {
    if (S.ports.get(f) !== port) return;
    S.ports.delete(f);
    S.media.delete(f);
    S.paths.delete(f);
    send({ t: 'gone', f });
  });
});

function onCapture(f, port, m) {
  if (S.ports.get(f) !== port) return;
  switch (m.t) {
    case 'snap':
      if (f === 0 && m.doc?.url) { S.topUrl = m.doc.url; }
      send({ t: 'snap', f, to: m.to, doc: m.doc });
      break;
    case 'ops': send({ t: 'ops', f, ops: m.ops }); break;
    case 'url':
      if (f === 0) { S.topUrl = m.url; send({ t: 'top', url: m.url }); }
      else send({ t: 'furl', f, url: m.url });
      break;
    case 'path':
      S.paths.set(f, m.path);
      for (const p of S.ports.values()) { try { p.postMessage({ q: 'link', fid: f, path: m.path }); } catch {} }
      break;
    case 'grab': send({ t: 'grab', f, items: m.items }); break;
    case 'chain': (async () => { // wheel scroll continues in the parent frame
      let anc = await parentOf(f);
      while (anc > 0 && !S.ports.has(anc)) anc = await parentOf(anc);
      const p = anc >= 0 && S.ports.get(anc);
      if (p) p.postMessage({ q: 'chain', fid: f, dx: m.dx, dy: m.dy });
    })(); break;
    case 'media':
      if (m.list.length) S.media.set(f, m.list); else S.media.delete(f);
      updateCast();
      break;
    case 'r': {
      const p = pending.get(m.rid);
      if (p) { pending.delete(m.rid); p(m.res); }
      break;
    }
  }
}

let rid = 0;
const pending = new Map();
function ask(f, q, timeout = 800) {
  const port = S.ports.get(f);
  if (!port) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = ++rid;
    pending.set(id, resolve);
    setTimeout(() => { if (pending.delete(id)) resolve(null); }, timeout);
    try { port.postMessage({ ...q, rid: id }); } catch { pending.delete(id); resolve(null); }
  });
}

async function parentOf(f) {
  if (S.parents.has(f)) return S.parents.get(f);
  try {
    const info = await chrome.webNavigation.getFrame({ tabId: S.tabId, frameId: f });
    const p = info ? info.parentFrameId : -1;
    S.parents.set(f, p);
    return p;
  } catch { return -1; }
}

// Offset of frame f's viewport within the top-level viewport.
async function frameOffset(f) {
  let x = 0, y = 0, cur = f;
  while (cur !== 0) {
    let anc = await parentOf(cur);
    // nearest ancestor that runs its own capture script (same-origin frames are captured inline)
    while (anc > 0 && !S.ports.has(anc)) anc = await parentOf(anc);
    if (anc < 0) return null;
    const o = await ask(anc, { q: 'fo', fid: cur });
    if (!o) return null;
    x += o.x; y += o.y;
    cur = anc;
  }
  return { x, y };
}

async function resolvePoint(m) {
  if (m.i && S.ports.has(m.f)) {
    const p = await ask(m.f, { q: 'pt', i: m.i, rx: m.rx, ry: m.ry }, 300);
    if (p) {
      if (m.f === 0) return p;
      const o = await frameOffset(m.f);
      if (o) return { x: p.x + o.x, y: p.y + o.y };
    }
  }
  if (typeof m.x === 'number') return { x: m.x, y: m.y };
  return null;
}

// ---------------------------------------------------------------------------------------------
// Server messages
function onServerMessage(ev) {
  if (typeof ev.data !== 'string') return;
  let m;
  try { m = JSON.parse(ev.data); } catch { return; }
  switch (m.t) {
    case 'join':
      for (const port of S.ports.values()) { try { port.postMessage({ q: 'snap', to: m.vid }); } catch {} }
      for (const f of S.ports.keys()) ask(f, { q: 'media' }, 50);
      break;
    case 'left':
      if (S.drag && S.lastVid === m.vid) endDrag('dragCancel').catch(() => {});
      if (S.xdrag && S.xdrag.vid === m.vid) endExternalDrag();
      S.vps.delete(m.vid);
      if (S.driver === m.vid) {
        S.driver = [...S.vps.keys()].pop() ?? null;
        applyEmulation();
      }
      break;
    case 'viewers':
      S.viewers = m.n;
      updateCast();
      if (!m.n) clearEmulation();
      break;
    case 'in':
      if (m.m && typeof m.m === 'object') enqueue({ ...m.m, vid: m.vid });
      break;
    case 'fetch':
      proxyFetch(m);
      break;
  }
}

// ---------------------------------------------------------------------------------------------
// Asset proxy: fetch with the user's real session (cookies) and stream the bytes back.
async function proxyFetch(m) {
  let url;
  try { url = new URL(m.url); } catch { return sendBinary({ t: 'fetched', rid: m.rid, status: 400 }, new ArrayBuffer(0)); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return sendBinary({ t: 'fetched', rid: m.rid, status: 400 }, new ArrayBuffer(0));
  try {
    const res = await fetch(url.href, { credentials: 'include', redirect: 'follow', headers: m.accept ? { accept: m.accept } : {} });
    const body = await readCapped(res, MAX_ASSET);
    if (!body) return sendBinary({ t: 'fetched', rid: m.rid, status: 413 }, new ArrayBuffer(0));
    sendBinary({
      t: 'fetched', rid: m.rid, status: res.status,
      type: res.headers.get('content-type') || '',
    }, body);
  } catch (e) {
    sendBinary({ t: 'fetched', rid: m.rid, status: 502 }, new ArrayBuffer(0));
  }
}

const MAX_ASSET = 64 * 1024 * 1024;
async function readCapped(res, cap) {
  const len = +res.headers.get('content-length');
  if (len > cap) { res.body?.cancel().catch(() => {}); return null; }
  if (!res.body) return new ArrayBuffer(0);
  const reader = res.body.getReader();
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out.buffer;
}

// ---------------------------------------------------------------------------------------------
// Viewer input -> trusted input in the real tab
const inq = [];
let draining = false;
function enqueue(m) {
  const last = inq[inq.length - 1];
  if (last && m.t === 'ptr' && m.type === 'move' && last.t === 'ptr' && last.type === 'move') { inq[inq.length - 1] = m; return; }
  if (last && m.t === 'dragover' && last.t === 'dragover') { inq[inq.length - 1] = m; return; }
  if (last && m.t === 'wheel' && last.t === 'wheel' && last.i === m.i && last.f === m.f) {
    last.dx += m.dx; last.dy += m.dy; return;
  }
  inq.push(m);
  if (!draining) drain();
}
// Mouse moves aren't awaited: a background tab holds each one until it next paints, which
// can be a second away, and input behind it would queue up. Presses and releases flush held
// moves in order inside Chrome, so ordering holds; at most two are in flight (the rest coalesce).
const movesInFlight = new Set();
async function drain() {
  draining = true;
  while (inq.length) {
    if (movesInFlight.size >= 2 && inq[0].t === 'ptr' && inq[0].type === 'move') {
      await Promise.race(movesInFlight);
      continue;
    }
    const m = inq.shift();
    try { await handleInput(m); } catch (e) { /* keep going */ }
  }
  draining = false;
}

const BUTTONS = ['left', 'middle', 'right', 'back', 'forward'];
const PTR_TYPES = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' };

async function handleInput(m) {
  if (S.tabId === null) return;
  if (S.dialogOpen && m.t !== 'vp') return;
  if (m.t === 'vp') { // window size is not "control"
    S.vps.set(m.vid, { w: m.w | 0, h: m.h | 0 });
    if (m.drive || S.driver === null || S.driver === m.vid) { S.driver = m.vid; applyEmulation(); }
    return;
  }
  if (!settings.control) return;
  S.lastViewerInput = Date.now();
  S.lastVid = m.vid;
  if (S.driver !== m.vid && S.vps.has(m.vid) && (m.t === 'ptr' || m.t === 'key' || m.t === 'wheel')) {
    S.driver = m.vid;
    applyEmulation();
  }
  switch (m.t) {
    case 'ptr': {
      const type = PTR_TYPES[m.type];
      if (!type) return;
      if (type === 'mousePressed') { await armInterception(); await setDragIntercept(true); }
      const p = await resolvePoint(m);
      if (!p) return;
      if (S.drag && type !== 'mousePressed') {
        // Button already up (released outside the viewer's window): like a native drag dropped
        // over nothing, it's cancelled.
        if (type === 'mouseMoved' && !(m.bs & 1)) await endDrag('dragCancel');
        else await dragTo(type, p, m.m | 0);
        return;
      }
      if (type === 'mousePressed' && m.b === 2) for (const f of S.ports.keys()) ask(f, { q: 'ctx' }, 1);
      S.lastPtr = p;
      const bs = m.bs | 0;
      const button = type === 'mouseMoved' ? (bs & 1 ? 'left' : bs & 4 ? 'middle' : bs & 2 ? 'right' : 'none') : (BUTTONS[m.b] || 'left');
      const sent = cdp('Input.dispatchMouseEvent', {
        type, x: p.x, y: p.y, button, buttons: bs, clickCount: type === 'mouseMoved' ? 0 : Math.max(1, m.cc | 0), modifiers: m.m | 0,
        pointerType: 'mouse',
      }).catch(() => {});
      if (type === 'mouseMoved') {
        movesInFlight.add(sent);
        sent.finally(() => movesInFlight.delete(sent));
        break;
      }
      await sent;
      if (type === 'mouseReleased') {
        // A move still held when the button came up may have started a drag only now: the
        // release is its drop, as it would be for a native drag.
        if (S.drag) await dragTo('mouseReleased', p, m.m | 0);
        else await setDragIntercept(false);
      }
      break;
    }
    case 'wheel': {
      const p = await resolvePoint(m);
      if (!p) return;
      // Off-screen tabs don't scroll on wheel input (no compositor): let the capture script do it.
      if (!S.visible) for (const port of S.ports.values()) { try { port.postMessage({ q: 'wheelfb' }); } catch {} }
      await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: clampD(m.dx), deltaY: clampD(m.dy), modifiers: m.m | 0 });
      break;
    }
    case 'key': {
      const key = String(m.key || ''), code = String(m.code || ''), kc = m.kc | 0, mod = m.m | 0;
      if (S.drag) {
        if (key === 'Escape' && m.type !== 'up') await endDrag('dragCancel');
        return; // keys don't reach the page during a native drag either
      }
      if (m.type === 'up') {
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc, modifiers: mod, location: m.loc | 0 });
        return;
      }
      let text;
      if ([...key].length === 1 && !(mod & 6)) text = key;
      else if (key === 'Enter') text = '\r';
      await cdp('Input.dispatchKeyEvent', {
        type: text ? 'keyDown' : 'rawKeyDown', key, code, windowsVirtualKeyCode: kc, nativeVirtualKeyCode: kc,
        modifiers: mod, text, unmodifiedText: text, autoRepeat: !!m.rep, location: m.loc | 0,
      });
      break;
    }
    case 'text':
      if (typeof m.s === 'string' && m.s) await cdp('Input.insertText', { text: m.s.slice(0, 100000) });
      break;
    case 'val':
      await ask(m.f, { q: 'setv', i: m.i, v: m.v, ck: m.ck, si: m.si });
      break;
    case 'scroll':
      await ask(m.f, { q: 'scroll', i: m.i, x: +m.x || 0, y: +m.y || 0 }, 1);
      break;
    case 'hist': {
      const h = await cdp('Page.getNavigationHistory');
      const e = h.entries[h.currentIndex + (m.d | 0)];
      if (e) await cdp('Page.navigateToHistoryEntry', { entryId: e.id });
      break;
    }
    case 'nav': {
      const u = safeUrl(m.url);
      if (u) await cdp('Page.navigate', { url: u });
      break;
    }
    case 'files':
      await setFiles(m);
      break;
    // Files / text dragged onto the mirror from outside the browser. While hovering, the real page
    // gets dragenter/dragover with stand-in data of the same types (so drop zones light up); the
    // drop carries the real, uploaded files.
    case 'dragover': {
      const p = await resolvePoint(m);
      if (!p) return;
      if (!S.xdrag) {
        S.xdrag = { data: dragData(m), vid: m.vid };
        await cdp('Input.dispatchDragEvent', { type: 'dragEnter', x: p.x, y: p.y, data: S.xdrag.data, modifiers: m.m | 0 });
      }
      await cdp('Input.dispatchDragEvent', { type: 'dragOver', x: p.x, y: p.y, data: S.xdrag.data, modifiers: m.m | 0 });
      break;
    }
    case 'dragleave':
      await endExternalDrag();
      break;
    case 'drop': {
      const p = await resolvePoint(m);
      if (!p) { await endExternalDrag(); return; }
      const data = dragData(m);
      if (!S.xdrag) await cdp('Input.dispatchDragEvent', { type: 'dragEnter', x: p.x, y: p.y, data, modifiers: m.m | 0 });
      S.xdrag = null;
      await cdp('Input.dispatchDragEvent', { type: 'dragOver', x: p.x, y: p.y, data, modifiers: m.m | 0 });
      await cdp('Input.dispatchDragEvent', { type: 'drop', x: p.x, y: p.y, data, modifiers: m.m | 0 });
      break;
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Drag and drop inside the page. Left alone, a drag the viewer starts on the real tab becomes a
// native drag: Chrome runs its own drag loop, which stalls input for a second and can leave the
// tab stuck. Instead, while a viewer holds a button, Chrome hands us the drag when it starts
// (Input.dragIntercepted) and we play it out ourselves: the page still gets dragstart, dragenter,
// dragover, drop and dragend, with its own DataTransfer data. Only armed while a viewer's button
// is down, so drags made by the person at the real tab stay native.
const DRAG_ALL = 1 | 2 | 16; // copy | link | move
function dragData(m) {
  const items = (Array.isArray(m.items) ? m.items : [])
    .filter((it) => it && typeof it.mimeType === 'string' && typeof it.data === 'string')
    .slice(0, 16).map((it) => ({ mimeType: it.mimeType.slice(0, 200), data: it.data.slice(0, 1e6) }));
  const files = Array.isArray(m.paths) ? m.paths.filter((x) => typeof x === 'string') : [];
  return { items, files, dragOperationsMask: DRAG_ALL };
}
// The external drag left the mirror (or was abandoned): hovering off the page gives the drop
// zone its dragleave; the cancel then closes the drag session.
async function endExternalDrag() {
  const d = S.xdrag;
  if (!d) return;
  S.xdrag = null;
  await cdp('Input.dispatchDragEvent', { type: 'dragOver', x: -50, y: -50, data: d.data }).catch(() => {});
  await cdp('Input.dispatchDragEvent', { type: 'dragCancel', x: -50, y: -50, data: d.data }).catch(() => {});
}
async function setDragIntercept(on) {
  if (S.dragIntercept === on || S.tabId === null) return;
  S.dragIntercept = on;
  await cdp('Input.setInterceptDrags', { enabled: on }).catch(() => {});
}
async function dragTo(type, p, modifiers) {
  const d = S.drag;
  d.at = p;
  if (!d.entered) {
    d.entered = true;
    await cdp('Input.dispatchDragEvent', { type: 'dragEnter', x: p.x, y: p.y, data: d.data, modifiers });
  }
  await cdp('Input.dispatchDragEvent', { type: 'dragOver', x: p.x, y: p.y, data: d.data, modifiers });
  if (type === 'mouseReleased') await endDrag('drop', modifiers);
}
async function endDrag(how, modifiers = 0) {
  const d = S.drag;
  if (!d) return;
  S.drag = null;
  const p = d.at || d.start;
  try {
    await cdp('Input.dispatchDragEvent', { type: how, x: p.x, y: p.y, data: d.data, modifiers });
  } finally {
    await setDragIntercept(false);
  }
}

const clampD = (d) => Math.max(-10000, Math.min(10000, +d || 0));
function safeUrl(s) {
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; }
}

// ---------------------------------------------------------------------------------------------
// Window size: the real tab lays out at the driving viewer's window size, so the mirror is
// pixel-for-pixel the same layout (media queries, wrapping, everything).
async function applyEmulation() {
  if (S.tabId === null || !settings.matchSize) return;
  const vp = S.driver !== null ? S.vps.get(S.driver) : null;
  if (!vp || vp.w < 100 || vp.h < 100) return clearEmulation();
  const key = vp.w + 'x' + vp.h;
  if (S.emulated === key) return;
  S.emulated = key;
  await cdp('Emulation.setDeviceMetricsOverride', { width: vp.w, height: vp.h, deviceScaleFactor: 0, mobile: false }).catch(() => {});
}
async function clearEmulation() {
  if (S.tabId === null || !S.emulated) return;
  S.emulated = null;
  await cdp('Emulation.clearDeviceMetricsOverride').catch(() => {});
}

// ---------------------------------------------------------------------------------------------
// Native dialogs and file pickers triggered by viewers must not get stuck on the host screen.
chrome.debugger.onEvent.addListener((src, method, params) => {
  if (src.tabId !== S.tabId) return;
  if (method === 'Page.javascriptDialogOpening') {
    if (Date.now() - S.lastViewerInput < 4000) {
      cdp('Page.handleJavaScriptDialog', { accept: true, promptText: params.defaultPrompt || '' }).catch(() => {});
      send({ t: 'dialog', kind: params.type, message: params.message });
    } else {
      // Opened by the person at the real tab: leave it to them, and don't pile up viewer input
      // behind it (the page is frozen until it closes).
      S.dialogOpen = true;
      inq.length = 0;
    }
  } else if (method === 'Page.javascriptDialogClosed') {
    S.dialogOpen = false;
  } else if (method === 'Page.fileChooserOpened') {
    S.chooser = { backendNodeId: params.backendNodeId, at: Date.now() };
    send({ t: 'chooser', vid: S.lastVid, multiple: params.mode === 'selectMultiple' });
  } else if (method === 'Input.dragIntercepted') {
    S.drag = { data: params.data, entered: false, at: null, start: S.lastPtr };
  } else if (method === 'Page.screencastFrame') {
    cdp('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    onCastFrame(params);
  }
});

async function armInterception() {
  if (!S.intercepting) {
    S.intercepting = true;
    await cdp('Page.setInterceptFileChooserDialog', { enabled: true }).catch(() => {});
  }
  clearTimeout(interceptTimer);
  interceptTimer = setTimeout(() => {
    S.intercepting = false;
    if (S.tabId !== null) cdp('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }, 3000);
}

async function setFiles(m) {
  const files = Array.isArray(m.paths) ? m.paths.filter((p) => typeof p === 'string') : [];
  let backendNodeId = null;
  if (m.i && m.f === 0) {
    const path = await ask(0, { q: 'path', i: m.i });
    if (path) backendNodeId = await backendFromPath(path);
  }
  if (!backendNodeId && S.chooser && Date.now() - S.chooser.at < 120000) backendNodeId = S.chooser.backendNodeId;
  if (!backendNodeId) return;
  S.chooser = null;
  await cdp('DOM.setFileInputFiles', { files, backendNodeId });
}

async function backendFromPath(path) {
  const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true });
  let n = root;
  for (const step of path) {
    if (!n) return null;
    if (step === 's') n = n.shadowRoots?.[0];
    else if (step === 'd') n = n.contentDocument;
    else n = (n.children || []).filter((c) => c.nodeType === 1)[step];
  }
  return n ? n.backendNodeId : null;
}

// ---------------------------------------------------------------------------------------------
// Pixels for canvas / video / WebGL: screencast the tab while such elements are on screen and
// let viewers paint the matching regions into their mirrored elements.
function updateCast() {
  const want = S.tabId !== null && S.viewers > 0 && S.media.size > 0;
  if (want && !S.casting) {
    S.casting = true;
    cdp('Page.startScreencast', { format: 'jpeg', quality: 80, maxWidth: 2560, maxHeight: 2560, everyNthFrame: 1 }).catch(() => { S.casting = false; });
    clearInterval(mediaTimer);
    mediaTimer = setInterval(refreshFrameOffsets, 500);
    refreshFrameOffsets();
  } else if (!want && S.casting) {
    S.casting = false;
    clearInterval(mediaTimer);
    mediaTimer = 0;
    cdp('Page.stopScreencast').catch(() => {});
  }
}
async function refreshFrameOffsets() {
  for (const f of S.media.keys()) {
    if (f === 0) continue;
    const o = await frameOffset(f);
    if (o) S.frameOffsets.set(f, o);
  }
}
function onCastFrame(p) {
  if (!S.visible) return; // an off-screen tab's screencast frames are stale
  S.lastCastFrame = Date.now();
  if (!S.ws || S.ws.bufferedAmount > 4 * 1024 * 1024) return;
  const list = [];
  for (const [f, items] of S.media) {
    const o = f === 0 ? { x: 0, y: 0 } : S.frameOffsets.get(f);
    if (!o) continue;
    for (const [i, x, y, w, h] of items) list.push([f, i, x + o.x, y + o.y, w, h]);
  }
  if (!list.length) return;
  send({ t: 'px', d: p.data, dw: p.metadata.deviceWidth, dh: p.metadata.deviceHeight, top: p.metadata.offsetTop || 0, l: list });
}

// Test hook (used by the automated test-suite through the DevTools protocol).
globalThis.doppel = { start, stop, status, settings, updateSettings, S };
