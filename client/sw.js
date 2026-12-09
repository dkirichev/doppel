// Doppel service worker.
// The mirrored DOM keeps every original URL (src, href, srcset, CSS url()). This worker catches
// those requests and routes them through the Doppel server, which fetches them inside the real
// browser session (cookies, logins) via the extension.
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

const ORIGIN_PREFIX = /^\/__doppel\/o\/([^/]+)\//;

function decodeOrigin(s) {
  try {
    const b = s.replace(/-/g, '+').replace(/_/g, '/');
    return new URL(atob(b + '==='.slice((b.length + 3) % 4))).origin;
  } catch { return null; }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;
  if (req.mode === 'navigate') return; // documents are served by the Doppel server
  if (url.origin === location.origin && url.pathname.startsWith('/__doppel/')) return;
  // Media in the mirror is painted from the real tab; never download or play it here.
  if (req.destination === 'video' || req.destination === 'audio' || req.destination === 'track') {
    e.respondWith(new Response(null, { status: 204 }));
    return;
  }
  e.respondWith(route(e, url));
});

async function route(e, url) {
  let target = url.href;
  if (url.origin === location.origin) {
    // A same-origin path. If the requesting document is a mirrored cross-origin frame, the path
    // is relative to that frame's real origin; otherwise the server maps it to the shared tab.
    const client = e.clientId ? await self.clients.get(e.clientId) : null;
    const m = client && new URL(client.url).pathname.match(ORIGIN_PREFIX);
    const origin = m && decodeOrigin(m[1]);
    if (!origin) return fetch(e.request);
    target = origin + url.pathname + url.search;
  }
  const res = await fetch('/__doppel/proxy?u=' + encodeURIComponent(target), {
    headers: { accept: e.request.headers.get('accept') || '*/*' },
    credentials: 'same-origin',
  });
  // Re-wrap so the response is attributed to the original URL (relative url() in CSS resolves
  // against the stylesheet's real location).
  const nullBody = [101, 204, 205, 304].includes(res.status);
  return new Response(nullBody ? null : res.body, { status: res.status, statusText: res.statusText, headers: res.headers });
}
