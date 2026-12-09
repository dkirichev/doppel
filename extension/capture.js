// Doppel capture script.
// Runs in the shared tab as an extension content script (isolated world): the page's own
// JavaScript cannot see it, and it never modifies the page's DOM. It serializes the document,
// streams every mutation, and answers geometry / state questions from the background worker.
(() => {
  'use strict';
  // One instance per document; a new injection replaces the old one. That happens when a page
  // comes back from the back/forward cache (Chrome closed our port while it was frozen).
  if (globalThis.__doppelCapture) { try { globalThis.__doppelCapture.kill(); } catch {} }
  globalThis.__doppelCapture = { kill: () => { try { port.disconnect(); } catch {} shutdown(); } };

  // A same-origin child frame is captured inline by its parent's script.
  if (window !== window.top) {
    try { if (window.frameElement) return; } catch { /* cross-origin: capture here */ }
  }

  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  // Every listener is tied to this signal, so shutting down leaves nothing behind in the page.
  const life = new AbortController();
  const signal = life.signal;
  const POLL_MS = 1000; // fallback; the extension sends faster ticks

  // ---------------------------------------------------------------------------------------
  // Node identity. ids are assigned when a node is serialized ("known" to viewers).
  const ids = new WeakMap();
  const refs = new Map(); // id -> WeakRef(node)
  let nextId = 1;
  const idOf = (n) => {
    let i = ids.get(n);
    if (!i) { i = nextId++; ids.set(n, i); refs.set(i, new WeakRef(n)); }
    return i;
  };
  const known = (n) => ids.has(n);
  const nodeById = (i) => refs.get(i)?.deref() || null;
  const forget = (n) => {
    const stack = [n];
    while (stack.length) {
      const x = stack.pop();
      const i = ids.get(x);
      if (i) { ids.delete(x); refs.delete(i); }
      for (let c = x.firstChild; c; c = c.nextSibling) stack.push(c);
      if (x.nodeType === 1) {
        const sr = shadowOf(x);
        if (sr) { stack.push(sr); roots.delete(sr); }
        if (x.localName === 'template' && x.content) stack.push(x.content);
      }
    }
  };

  const shadowOf = (el) => {
    try { return chrome.dom.openOrClosedShadowRoot(el) || null; } catch { return el.shadowRoot || null; }
  };
  // Cross-origin child frames are linked to their <iframe> element through the background:
  // each child reports its window index path from the top window (indexed frame access is
  // allowed across origins), and the script that owns the matching element claims it.
  const frameOf = new WeakMap(); // <iframe> -> extension frameId
  const frameEls = new Map();    // extension frameId -> WeakRef(<iframe>)
  const frameIdOf = (el) => frameOf.get(el) ?? -1;
  function framePath() {
    const path = [];
    let w = window;
    try {
      while (w !== w.parent) {
        const p = w.parent;
        let idx = -1;
        for (let k = 0; k < p.length; k++) if (p[k] === w) { idx = k; break; }
        if (idx < 0) return null;
        path.unshift(idx);
        w = p;
      }
    } catch { return null; }
    return path;
  }
  function linkFrame(fid, path) {
    let w = window.top;
    try { for (const k of path) w = w[k]; } catch { return; }
    if (!w) return;
    for (const root of roots) {
      for (const fe of root.querySelectorAll('iframe,frame')) {
        let cw = null;
        try { cw = fe.contentWindow; } catch {}
        if (cw !== w) continue;
        const prev = frameOf.get(fe);
        frameOf.set(fe, fid);
        frameEls.set(fid, new WeakRef(fe));
        if (known(fe) && prev !== fid) push({ o: 'fr', i: ids.get(fe), fr: fid });
        return;
      }
    }
  }
  const innerDoc = (el) => {
    try { return el.contentDocument || null; } catch { return null; }
  };

  // ---------------------------------------------------------------------------------------
  // Roots we observe: this document, every shadow root, every same-origin child document.
  const roots = new Set();
  const mo = new MutationObserver(onRecords);
  const hooked = new WeakSet();

  function watchRoot(root) {
    if (!alive || roots.has(root)) return;
    roots.add(root);
    mo.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
    if (hooked.has(root)) return;
    hooked.add(root);
    const opts = { capture: true, passive: true, signal };
    root.addEventListener('scroll', onScroll, opts);
    root.addEventListener('input', onValueEvent, opts);
    root.addEventListener('change', onValueEvent, opts);
    root.addEventListener('focusin', onFocus, opts);
    root.addEventListener('contextmenu', onContextMenu, { signal });
    root.addEventListener('toggle', onToggle, opts);
    if (root.nodeType === 9) root.addEventListener('wheel', onWheel, opts);
  }

  // ---------------------------------------------------------------------------------------
  // Serialization.
  const customCandidates = new Set(); // custom elements without a shadow root yet
  const shadowHosts = new WeakSet();  // elements whose shadow root viewers already have
  const SHADOW_HOSTS = ['div', 'span', 'section', 'article', 'aside', 'main', 'nav', 'header', 'footer', 'p'].map((t) => t + ':empty').join(',');
  const styleState = new WeakMap();   // <style> -> last sent signature
  const sheetIds = new WeakMap();     // constructed CSSStyleSheet -> id
  const sheetSig = new WeakMap();
  let nextSheet = 1;

  function serAttrs(el) {
    const out = [];
    for (const a of el.attributes) {
      out.push(a.namespaceURI ? [a.name, a.value, a.namespaceURI] : [a.name, a.value]);
    }
    return out;
  }

  function ser(n) {
    const i = idOf(n);
    switch (n.nodeType) {
      case 1: return serEl(n, i);
      case 3: case 4: return { i, x: n.data };
      case 8: return { i, m: n.data };
      case 10: return { i, d: n.name, p: n.publicId || undefined, y: n.systemId || undefined };
      case 11: return { i, c: kids(n) };
      default: return { i, m: '' }; // processing instructions etc: keep the slot, harmless
    }
  }

  function kids(parent) {
    const out = [];
    for (let c = parent.firstChild; c; c = c.nextSibling) out.push(ser(c));
    return out;
  }

  // Which custom element names are defined matters for rendering (`:defined` / `:not(:defined)`).
  const defState = new WeakMap(); // Document -> {def: Set(name), undef: Map(name -> WeakRef(el))}
  function defsOf(doc) {
    let s = defState.get(doc);
    if (!s) defState.set(doc, (s = { def: new Set(), undef: new Map() }));
    return s;
  }
  function noteCustom(el) {
    const doc = el.ownerDocument;
    const s = defsOf(doc);
    const n = el.localName;
    if (s.def.has(n) || s.undef.has(n)) return;
    let d = false;
    try { d = el.matches(':defined'); } catch {}
    if (d) { s.def.add(n); if (known(doc)) push({ o: 'def', i: ids.get(doc), n }); }
    else s.undef.set(n, new WeakRef(el));
  }
  function pollDefs(doc) {
    const s = defState.get(doc);
    if (!s) return;
    for (const [n, ref] of s.undef) {
      const el = ref.deref();
      if (!el) { s.undef.delete(n); continue; }
      let d = false;
      try { d = el.matches(':defined'); } catch {}
      if (d) { s.undef.delete(n); s.def.add(n); if (known(doc)) push({ o: 'def', i: ids.get(doc), n }); }
    }
  }

  function serEl(el, i) {
    const o = { i, n: el.localName };
    if (o.n.includes('-') && el.namespaceURI === HTML_NS) noteCustom(el);
    if (el.namespaceURI !== HTML_NS) o.ns = el.namespaceURI;
    if (el.attributes.length) o.a = serAttrs(el);
    const tag = el.localName;
    if (tag === 'template' && el.content) o.tc = ser(el.content);
    else if (el.firstChild) o.c = kids(el);

    const sr = shadowOf(el);
    if (sr) {
      shadowHosts.add(el);
      o.s = { i: idOf(sr), m: sr.mode, c: kids(sr) };
      const as = adoptedList(sr, true);
      if (as) o.s.as = as;
      if (sr.delegatesFocus) o.s.df = 1;
      watchRoot(sr);
      customCandidates.delete(el);
    } else if (tag.includes('-')) {
      customCandidates.add(el);
    }

    if (el.nonce) o.nc = el.nonce;
    if (el.namespaceURI === HTML_NS) {
      if (tag === 'input' || tag === 'textarea' || tag === 'select') o.v = valueState(el);
      else if (tag === 'style') { const css = styleRules(el, true); if (css) o.css = css; }
      else if (tag === 'iframe' || tag === 'frame') serFrame(el, o);
      else if (tag === 'dialog' && el.open) { try { if (el.matches(':modal')) o.mod = 1; } catch {} }
      if (el.hasAttribute('popover')) { try { if (el.matches(':popover-open')) o.pop = 1; } catch {} }
    }
    if (el.scrollTop || el.scrollLeft) o.sc = [el.scrollLeft, el.scrollTop];
    return o;
  }

  function serFrame(el, o) {
    if (el.hasAttribute('src')) o.rs = el.src; // resolved against the real page's base URL
    const d = innerDoc(el);
    if (d) {
      o.cd = serDoc(d);
      hookFrameLoad(el);
    } else {
      const fid = frameIdOf(el);
      if (fid > 0) o.fr = fid;
      hookFrameLoad(el);
    }
  }

  const frameHooked = new WeakSet();
  function hookFrameLoad(el) {
    if (frameHooked.has(el)) return;
    frameHooked.add(el);
    el.addEventListener('load', () => {
      if (!known(el)) return;
      const d = innerDoc(el);
      if (d) push({ o: 'cd', i: idOf(el), cd: serDoc(d) });
      else {
        const fid = frameIdOf(el);
        push({ o: 'fr', i: idOf(el), fr: fid > 0 ? fid : 0 });
      }
    }, { passive: true, signal });
  }

  function serDoc(doc) {
    const o = { i: idOf(doc), c: kids(doc), url: doc.URL, cm: doc.compatMode === 'BackCompat' ? 'q' : 's' };
    o.def = [...defsOf(doc).def];
    const as = adoptedList(doc, true);
    if (as) o.as = as;
    const se = doc.scrollingElement;
    if (se && (se.scrollTop || se.scrollLeft)) o.sc = [se.scrollLeft, se.scrollTop];
    watchRoot(doc);
    return o;
  }

  // Form control state lives in properties, not attributes.
  function valueState(el) {
    const tag = el.localName;
    if (tag === 'select') {
      const sel = [];
      for (let k = 0; k < el.options.length; k++) if (el.options[k].selected) sel.push(k);
      return { si: sel };
    }
    if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio')) {
      return { ck: el.checked ? 1 : 0, ind: el.indeterminate ? 1 : 0 };
    }
    if (tag === 'input' && el.type === 'file') return {};
    // Passwords never leave the tab: viewers get same-length placeholder dots.
    const v = { v: tag === 'input' && el.type === 'password' ? '\u2022'.repeat(el.value.length) : el.value };
    if (el.ownerDocument.activeElement === el || deepActive() === el) {
      try { v.ss = el.selectionStart; v.se = el.selectionEnd; } catch {}
    }
    return v;
  }

  // CSS rules inserted through the CSSOM (CSS-in-JS) are invisible in textContent.
  function styleRules(el, initial) {
    const sheet = el.sheet;
    if (!sheet) return null;
    let rules;
    try { rules = sheet.cssRules; } catch { return null; }
    const len = rules.length;
    const last = len ? rules[len - 1].cssText.length : 0;
    const textLen = el.textContent.length;
    const sig = `${len}|${last}|${textLen}`;
    const prev = styleState.get(el);
    if (prev && prev.sig === sig && !(initial && prev.managed)) return null;
    // Managed = CSSOM content differs from what the text would produce.
    let managed = prev ? prev.managed : false;
    if (!managed) {
      if (len > 0 && el.textContent.trim() === '') managed = true;
      else if (prev && prev.textLen === textLen && prev.len !== len) managed = true;
    }
    styleState.set(el, { sig, managed, textLen, len });
    if (!managed) return null;
    const out = new Array(len);
    for (let k = 0; k < len; k++) out[k] = rules[k].cssText;
    return out;
  }

  function sheetText(sheet) {
    try { return Array.from(sheet.cssRules, (r) => r.cssText).join('\n'); } catch { return ''; }
  }

  // adoptedStyleSheets of a Document or ShadowRoot -> [[id, cssText|undefined], ...]
  function adoptedList(root, includeAll) {
    let list;
    try { list = root.adoptedStyleSheets; } catch { return null; }
    if (!list || !list.length) return null;
    const out = [];
    for (const sh of list) {
      let id = sheetIds.get(sh);
      const fresh = !id;
      if (!id) { id = nextSheet++; sheetIds.set(sh, id); }
      const len = (() => { try { return sh.cssRules.length; } catch { return 0; } })();
      const sig = `${len}|${len ? sh.cssRules[len - 1].cssText.length : 0}`;
      const changed = sheetSig.get(sh) !== sig;
      sheetSig.set(sh, sig);
      out.push(fresh || changed || includeAll ? [id, sheetText(sh)] : [id]);
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------
  // Mutation processing. For each changed parent we send its complete child list, where
  // already-known nodes are references and new nodes are fully serialized. This makes
  // ordering inside a batch irrelevant and keeps viewers exactly in sync.
  // Flushed in a microtask, not a timer: background tabs throttle timers to >= 1s.
  let outbox = [];
  let flushQueued = false;
  function push(op) {
    if (!alive) return;
    outbox.push(op);
    if (!flushQueued) { flushQueued = true; queueMicrotask(flush); }
  }
  function flush() {
    flushQueued = false;
    if (!outbox.length || !alive) return;
    const ops = outbox;
    outbox = [];
    post({ t: 'ops', ops });
  }

  function onRecords(records) {
    const dirty = new Set();
    const attrs = new Map(); // node -> Set(attrName|ns)
    const texts = new Set();
    const removed = [];
    for (const r of records) {
      if (r.type === 'childList') {
        dirty.add(r.target);
        for (const n of r.removedNodes) removed.push(n);
      } else if (r.type === 'attributes') {
        let s = attrs.get(r.target);
        if (!s) attrs.set(r.target, (s = new Map()));
        s.set(r.attributeName, r.attributeNamespace);
      } else if (r.type === 'characterData') {
        texts.add(r.target);
      }
    }
    for (const p of dirty) {
      if (!known(p) || !p.isConnected) continue;
      const list = [];
      for (let c = p.firstChild; c; c = c.nextSibling) list.push(known(c) && c.isConnected ? { r: ids.get(c) } : ser(c));
      push({ o: 'k', p: ids.get(p), c: list });
    }
    for (const [el, names] of attrs) {
      if (!known(el)) continue;
      const i = ids.get(el);
      for (const [name, ns] of names) {
        if (ns) {
          const node = el.getAttributeNodeNS(ns, name);
          push({ o: 'a', i, k: node ? node.name : name, l: name, v: node ? node.value : null, ns });
        } else {
          const op = { o: 'a', i, k: name, v: el.getAttribute(name) };
          if (name === 'src' && (el.localName === 'iframe' || el.localName === 'frame')) op.rs = el.src;
          push(op);
        }
      }
      // value attribute changes may also change the value property
      if (names.has('value') && (el.localName === 'input' || el.localName === 'textarea')) queueValue(el);
      if (el.localName === 'dialog' && names.has('open')) queueModal(el);
      if (names.has('popover')) queueModal(el);
    }
    for (const t of texts) if (known(t)) push({ o: 't', i: ids.get(t), x: t.data });
    for (const n of removed) if (!n.isConnected && known(n)) forget(n);
  }

  // ---------------------------------------------------------------------------------------
  // State that does not show up as DOM mutations.
  const lastVal = new WeakMap();
  function queueValue(el) {
    if (!known(el)) return;
    const v = valueState(el);
    const key = JSON.stringify(v);
    if (lastVal.get(el) === key) return;
    lastVal.set(el, key);
    push({ o: 'v', i: ids.get(el), ...v });
  }
  function onValueEvent(e) {
    const el = e.composedPath()[0];
    if (el && el.nodeType === 1 && /^(input|textarea|select)$/.test(el.localName)) queueValue(el);
  }

  const lastModal = new WeakMap();
  function queueModal(el) {
    if (!known(el)) return;
    let mod = 0, pop = 0;
    try { mod = el.localName === 'dialog' && el.open && el.matches(':modal') ? 1 : 0; } catch {}
    try { pop = el.hasAttribute('popover') && el.matches(':popover-open') ? 1 : 0; } catch {}
    const key = mod + ',' + pop;
    if (lastModal.get(el) === key) return;
    lastModal.set(el, key);
    push({ o: 'm', i: ids.get(el), mod, pop });
  }
  function onToggle(e) {
    const el = e.composedPath()[0];
    if (el && el.nodeType === 1) queueModal(el);
  }

  const scrollQ = new Set();
  let scrollQueued = false;
  function onScroll(e) {
    scrollQ.add(e.target);
    if (!scrollQueued) { scrollQueued = true; queueMicrotask(flushScroll); }
  }
  function flushScroll() {
    scrollQueued = false;
    for (const t of scrollQ) {
      if (t.nodeType === 9) {
        const se = t.scrollingElement;
        if (se && known(t)) push({ o: 'sc', i: ids.get(t), x: se.scrollLeft, y: se.scrollTop });
      } else if (t.nodeType === 1 && known(t)) {
        push({ o: 'sc', i: ids.get(t), x: t.scrollLeft, y: t.scrollTop });
      }
    }
    scrollQ.clear();
    if (lastMediaKey && lastMediaKey !== '[]') pollMedia(); // canvas/video moved with the scroll
  }

  function deepActive() {
    let a = document.activeElement;
    for (;;) {
      if (!a) return null;
      const sr = a.shadowRoot || shadowOf(a);
      if (sr && sr.activeElement) { a = sr.activeElement; continue; }
      if (/^(iframe|frame)$/.test(a.localName)) {
        const d = innerDoc(a);
        if (d && d.activeElement && d.activeElement !== d.body) { a = d.activeElement; continue; }
      }
      return a;
    }
  }
  let lastFocus = null;
  function onFocus() {
    setTimeout(() => {
      const a = deepActive();
      if (a === lastFocus) return;
      lastFocus = a;
      if (a && known(a)) {
        push({ o: 'f', i: ids.get(a) });
        if (/^(input|textarea)$/.test(a.localName)) queueValue(a);
      }
    }, 0);
  }

  // Suppress the native context menu for right-clicks that came from a viewer,
  // but only if the page itself did not handle it (custom menus keep working).
  let viewerCtxUntil = 0;
  function onContextMenu(e) {
    if (Date.now() < viewerCtxUntil && !e.defaultPrevented) e.preventDefault();
  }

  // A hidden tab has no compositor, so wheel events fire but never scroll anything. If the page
  // didn't handle the wheel itself, scroll the right element by hand.
  let manualWheelUntil = 0; // set by the background when the tab isn't actually on screen
  function onWheel(e) {
    if (!e.isTrusted || Date.now() > manualWheelUntil) return;
    const start = e.composedPath()[0];
    let dx = e.deltaX, dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 40; dy *= 40; } else if (e.deltaMode === 2) { dx *= innerWidth; dy *= innerHeight; }
    afterDispatch(() => { if (!e.defaultPrevented && !e.ctrlKey) scrollChain(start, dx, dy); });
  }
  // Scroll the first ancestor that can move in that direction, crossing shadow roots and
  // same-origin frames; past the top of this frame, hand over to the parent frame's script.
  function scrollChain(n, dx, dy) {
    while (n) {
      if (n.nodeType === 1 && canScroll(n, dx, dy)) { n.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return; }
      if (n.nodeType === 9) {
        const se = n.scrollingElement, w = n.defaultView;
        if (se && w && canScrollDoc(se, w, dx, dy)) { w.scrollBy({ left: dx, top: dy, behavior: 'instant' }); return; }
        let fe = null;
        try { fe = w && w.frameElement; } catch {}
        if (fe) { n = fe; continue; }
        if (w === window && window !== window.top) post({ t: 'chain', dx, dy });
        return;
      }
      n = n.parentNode || n.host || (n.nodeType === 11 ? null : null);
    }
  }
  function canScroll(el, dx, dy) {
    const doc = el.ownerDocument;
    if (el === doc.scrollingElement || el === doc.body || el === doc.documentElement) return false;
    const cs = doc.defaultView.getComputedStyle(el);
    const oy = /(auto|scroll|overlay)/.test(cs.overflowY), ox = /(auto|scroll|overlay)/.test(cs.overflowX);
    return (dy && oy && room(el.scrollTop, el.clientHeight, el.scrollHeight, dy)) || (dx && ox && room(el.scrollLeft, el.clientWidth, el.scrollWidth, dx));
  }
  function canScrollDoc(se, w, dx, dy) {
    return (dy && room(w.scrollY, w.innerHeight, se.scrollHeight, dy)) || (dx && room(w.scrollX, w.innerWidth, se.scrollWidth, dx));
  }
  const room = (pos, size, total, d) => (d > 0 ? pos + size < total - 1 : pos > 0);
  const afterDispatch = (() => {
    const mc = new MessageChannel(); // message tasks are not throttled like timers
    const q = [];
    mc.port1.onmessage = () => { const fns = q.splice(0); for (const fn of fns) fn(); };
    return (fn) => { q.push(fn); mc.port2.postMessage(0); };
  })();

  // URL changes (SPA navigation, hash changes).
  let lastUrl = location.href;

  // Periodic sweep for state with no events: programmatic value changes, CSSOM edits,
  // constructed stylesheets, late shadow roots, dialog/popover state, URL, media rects.
  const lastAdopted = new WeakMap();
  let pollN = 0;
  function poll(full) {
    if (!alive) return;
    if (location.href !== lastUrl) { lastUrl = location.href; post({ t: 'url', url: lastUrl }); }
    // Cheap every tick: the focused control (covers programmatic edits while someone types).
    const act = deepActive();
    if (act && /^(input|textarea|select)$/.test(act.localName)) queueValue(act);
    if (pollN++ % 4 && !full) return; // the full sweep runs about once a second
    for (const root of roots) {
      if (root.nodeType === 11 && !root.host?.isConnected) { roots.delete(root); continue; }
      if (root.nodeType === 9 && root !== document && !root.defaultView) { roots.delete(root); continue; }
      for (const el of root.querySelectorAll('input,textarea,select')) queueValue(el);
      for (const el of root.querySelectorAll('style')) {
        if (!known(el)) continue;
        const css = styleRules(el, false);
        if (css) push({ o: 'css', i: ids.get(el), css });
      }
      for (const el of root.querySelectorAll('dialog,[popover]')) queueModal(el);
      if (root.nodeType === 9) pollDefs(root);
      const as = adoptedList(root, false);
      const key = as ? as.map((x) => x[0] + (x.length > 1 ? '*' : '')).join(',') : '';
      const prev = lastAdopted.get(root);
      if (as && (key !== prev?.key || as.some((x) => x.length > 1))) {
        if (known(root)) push({ o: 'as', i: ids.get(root), l: as });
      } else if (!as && prev && prev.key) {
        if (known(root)) push({ o: 'as', i: ids.get(root), l: [] });
      }
      lastAdopted.set(root, { key: as ? as.map((x) => x[0]).join(',') : '' });
    }
    // Ordinary elements can get a shadow root later too (widgets mounting into an empty <div>).
    const late = new Set(customCandidates);
    for (const root of roots) for (const el of root.querySelectorAll(SHADOW_HOSTS)) if (!shadowHosts.has(el) && known(el)) late.add(el);
    for (const el of late) {
      if (!el.isConnected || !known(el)) { customCandidates.delete(el); continue; }
      const sr = shadowOf(el);
      if (sr) {
        customCandidates.delete(el);
        shadowHosts.add(el);
        const s = { i: idOf(sr), m: sr.mode, c: kids(sr) };
        const as = adoptedList(sr, true);
        if (as) s.as = as;
        if (sr.delegatesFocus) s.df = 1;
        watchRoot(sr);
        push({ o: 's', i: ids.get(el), s });
      }
    }
    pollMedia();
  }

  // Canvas / video / WebGL content is pixels, not DOM. Report where those elements are so the
  // background can stream their pixels from the screencast.
  let lastMediaKey = '';
  function pollMedia() {
    const list = [];
    const vw = innerWidth, vh = innerHeight;
    for (const root of roots) {
      for (const el of root.querySelectorAll('canvas,video')) {
        if (!known(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) continue;
        const off = docOffset(el.ownerDocument);
        const x = r.left + off.x, y = r.top + off.y;
        if (x + r.width < 0 || y + r.height < 0 || x > vw || y > vh) continue;
        // content box
        const cs = el.ownerDocument.defaultView.getComputedStyle(el);
        const bl = parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
        const bt = parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
        const br = parseFloat(cs.borderRightWidth) + parseFloat(cs.paddingRight);
        const bb = parseFloat(cs.borderBottomWidth) + parseFloat(cs.paddingBottom);
        list.push([ids.get(el), Math.round(x + bl), Math.round(y + bt), Math.round(r.width - bl - br), Math.round(r.height - bt - bb)]);
      }
    }
    const key = JSON.stringify(list);
    if (key !== lastMediaKey) { lastMediaKey = key; post({ t: 'media', list }); }
  }

  // Fallback when the tab is not on screen (no screencast frames): read canvas pixels directly.
  // Works for non-tainted canvases and same-origin video. Elements are never attached anywhere.
  const lastGrab = new WeakMap();
  let grabCanvas = null;
  function grabPixels() {
    const items = [];
    let budget = 4e6;
    let list;
    try { list = JSON.parse(lastMediaKey || '[]'); } catch { list = []; }
    for (const [id] of list) {
      const el = nodeById(id);
      if (!el || !el.isConnected) continue;
      let url = null;
      try {
        if (el.localName === 'canvas') {
          if (el.width * el.height > budget || !el.width || !el.height) continue;
          budget -= el.width * el.height;
          url = el.toDataURL('image/jpeg', 0.85);
        } else if (el.localName === 'video' && el.readyState >= 2) {
          const w = el.videoWidth, h = el.videoHeight;
          if (!w || !h || w * h > budget) continue;
          budget -= w * h;
          grabCanvas = grabCanvas || document.createElement('canvas');
          grabCanvas.width = w; grabCanvas.height = h;
          grabCanvas.getContext('2d').drawImage(el, 0, 0, w, h);
          url = grabCanvas.toDataURL('image/jpeg', 0.8);
        }
      } catch { continue; } // tainted
      if (!url || lastGrab.get(el) === url) continue;
      lastGrab.set(el, url);
      items.push([id, url]);
    }
    if (items.length) post({ t: 'grab', items });
  }

  // Offset of a same-origin child document's viewport inside this frame's viewport.
  function docOffset(doc) {
    let x = 0, y = 0;
    let w = doc.defaultView;
    while (w && w !== window) {
      const fe = w.frameElement;
      if (!fe) break;
      const o = contentOrigin(fe);
      x += o.x; y += o.y;
      w = w.parent;
    }
    return { x, y };
  }
  function contentOrigin(fe) {
    const r = fe.getBoundingClientRect();
    const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
    const off = docOffset(fe.ownerDocument);
    return {
      x: r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft) + off.x,
      y: r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop) + off.y,
    };
  }

  // ---------------------------------------------------------------------------------------
  // Commands from the background worker.
  function onCmd(m) {
    switch (m.q) {
      case 'snap': {
        // Bring every existing viewer up to date first: serializing updates the trackers the
        // sweep uses to decide what to broadcast, so anything pending would be lost to them.
        onRecords(mo.takeRecords());
        poll(true);
        flush();
        post({ t: 'snap', to: m.to, doc: serDoc(document) });
        break;
      }
      case 'pt': { // element-relative point -> this frame's viewport coordinates
        const el = nodeById(m.i);
        let res = null;
        if (el && el.isConnected) {
          const target = el.nodeType === 1 ? el : el.parentElement;
          if (target) {
            const r = target.getBoundingClientRect();
            if (r.width || r.height) {
              const off = docOffset(target.ownerDocument);
              res = { x: r.left + m.rx * r.width + off.x, y: r.top + m.ry * r.height + off.y };
            }
          }
        }
        reply(m.rid, res);
        break;
      }
      case 'fo': { // where is the iframe hosting extension frame m.fid?
        const fe = frameEls.get(m.fid)?.deref();
        reply(m.rid, fe && fe.isConnected ? contentOrigin(fe) : null);
        break;
      }
      case 'link': linkFrame(m.fid, m.path); break;
      case 'wheelfb': manualWheelUntil = Date.now() + 800; break;
      case 'chain': { const fe = frameEls.get(m.fid)?.deref(); if (fe) scrollChain(fe, m.dx, m.dy); break; }
      case 'grab': grabPixels(); break;
      case 'path': { // element path for CDP lookup: steps of element-child indexes, 's' = shadow root
        const el = nodeById(m.i);
        reply(m.rid, el ? elementPath(el) : null);
        break;
      }
      case 'setv': {
        const el = nodeById(m.i);
        if (el) setValue(el, m);
        reply(m.rid, true);
        break;
      }
      case 'scroll': {
        const n = nodeById(m.i);
        if (n && n.nodeType === 9) n.defaultView?.scrollTo({ left: m.x, top: m.y, behavior: 'instant' });
        else if (n && n.nodeType === 1) n.scrollTo({ left: m.x, top: m.y, behavior: 'instant' });
        break;
      }
      case 'ctx': viewerCtxUntil = Date.now() + 400; break;
      case 'media': lastMediaKey = ''; pollMedia(); break;
      case 'tick': poll(false); break; // driven by the extension: page timers are throttled in background tabs
    }
  }

  function elementPath(el) {
    const steps = [];
    let n = el;
    while (n && n !== document) {
      const p = n.parentNode;
      if (!p) return null;
      if (p.nodeType === 11 && p.host) { // shadow root
        steps.push(indexAmongElements(p, n), 's');
        n = p.host;
        continue;
      }
      if (p.nodeType === 9) { // a document: ours or a same-origin child
        steps.push(indexAmongElements(p, n));
        if (p === document) break;
        const fe = p.defaultView?.frameElement;
        if (!fe) return null;
        steps.push('d');
        n = fe;
        continue;
      }
      steps.push(indexAmongElements(p, n));
      n = p;
    }
    return steps.reverse();
  }
  function indexAmongElements(parent, child) {
    let k = 0;
    for (let c = parent.firstElementChild; c; c = c.nextElementSibling) {
      if (c === child) return k;
      k++;
    }
    return -1;
  }

  function setValue(el, m) {
    const tag = el.localName;
    const fire = () => {
      el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    if (tag === 'select' && Array.isArray(m.si)) {
      for (let k = 0; k < el.options.length; k++) el.options[k].selected = m.si.includes(k);
      fire();
    } else if (tag === 'input' && (el.type === 'checkbox' || el.type === 'radio') && m.ck !== undefined) {
      if (!!m.ck !== el.checked) el.click();
    } else if ((tag === 'input' || tag === 'textarea') && typeof m.v === 'string') {
      const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, m.v);
      fire();
    } else if (el.isContentEditable && typeof m.v === 'string') {
      el.textContent = m.v;
      fire();
    }
    queueValue(el);
  }

  // ---------------------------------------------------------------------------------------
  // Wiring.
  let alive = true;
  const port = chrome.runtime.connect({ name: 'doppel' });
  const post = (msg) => { if (alive) { try { port.postMessage(msg); } catch { shutdown(); } } };
  const reply = (rid, res) => post({ t: 'r', rid, res });
  function shutdown() {
    if (!alive) return;
    alive = false;
    life.abort();
    outbox = [];
    clearInterval(pruneTimer);
    mo.disconnect();
    clearInterval(pollTimer);
  }
  port.onDisconnect.addListener(shutdown);
  port.onMessage.addListener(onCmd);

  const start = () => {
    post({ t: 'snap', doc: serDoc(document) });
    if (window !== window.top) { const path = framePath(); if (path) post({ t: 'path', path }); }
  };
  start();
  const pollTimer = setInterval(poll, POLL_MS);
  // prune dead WeakRefs occasionally
  const pruneTimer = setInterval(() => {
    for (const [i, r] of refs) if (!r.deref()) refs.delete(i);
    for (const [f, r] of frameEls) if (!r.deref()) frameEls.delete(f);
  }, 15000);
})();
