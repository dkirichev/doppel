// Doppel mirror client.
// Served inline (nonce'd) in the bootstrap document; removes its own <script> tag, then turns
// this document into an exact replica of the shared tab and keeps it in sync. All interaction
// is forwarded to the real tab; the replica itself never runs any of the page's scripts.
(() => {
  'use strict';
  const SELF = document.currentScript;
  if (SELF) SELF.remove();
  // The mirror only ever runs as a top-level page. Inside a frame (a mirrored <iframe> whose src
  // points back at this server) there is nothing to do.
  if (window.top !== window) return;
  const NAV_TOKEN = /*__DOPPEL_NAV__*/'';

  const W = window;
  const D = document;
  const HTML_NS = 'http://www.w3.org/1999/xhtml';
  const RAF = (fn) => W.requestAnimationFrame(fn);
  const now = () => performance.now();

  // ---------------------------------------------------------------------------------------------
  // State
  const streams = new Map();          // frame stream id -> Stream
  const rev = new WeakMap();          // node -> [stream, id]
  const frameRecs = new WeakMap();    // mirrored <iframe> -> record
  const closedRoots = new WeakMap();  // host -> shadow root (closed roots are not reachable otherwise)
  const lastApplied = new WeakMap();  // form control -> last state received from the real tab
  const formEls = new Set();
  const expectedScroll = new WeakMap();
  const localScrollAt = new WeakMap();
  const sheetCaches = new WeakMap();  // window -> Map(key -> {sheet, css})
  const hookedDocs = new WeakSet();
  const hookedRoots = new WeakSet();

  let ws = null;
  let failures = 0;
  let vid = 0;
  let sharing = false;
  let histIdx = 0;

  function stream(f) {
    let st = streams.get(f);
    if (!st) {
      st = {
        f, ready: false, map: new Map(), docId: 0, cur: null, mount: null, url: '',
        scroll: new Map(), css: new Map(), modal: new Map(), adopted: new Map(), sheetCss: new Map(), post: [],
        defs: new Map(), // document id -> Set of custom element names defined in the real page
      };
      streams.set(f, st);
    }
    return st;
  }
  const live = () => sharing && ws && ws.readyState === 1 && streams.get(0)?.ready;
  const mounts = new Map(); // frame stream id -> the mirrored <iframe> showing it
  let resyncAsked = 0;
  function resync() {
    if (performance.now() - resyncAsked < 3000) return;
    resyncAsked = performance.now();
    send({ t: 'resync' });
  }

  // ---------------------------------------------------------------------------------------------
  // Connection
  function send(m) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); }

  function connect() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/__doppel/ws`);
    ws.onopen = () => {
      send({ t: 'hello', nt: NAV_TOKEN, path: location.pathname + location.search + location.hash, w: W.innerWidth, h: W.innerHeight });
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      try { onMessage(m); } catch (err) { console.debug('[doppel]', err); }
    };
    let opened = false;
    ws.addEventListener('open', () => { opened = true; failures = 0; });
    ws.onclose = () => {
      ws = null;
      // A mirrored <meta http-equiv="Content-Security-Policy"> can forbid new connections from
      // this document; a fresh load of the mirror starts clean.
      if (!opened && ++failures >= 2 && streams.get(0)?.ready) { allowNav = true; location.reload(); return; }
      setTimeout(connect, 1500);
    };
  }

  function onMessage(m) {
    switch (m.t) {
      case 'hi':
        vid = m.vid;
        sharing = m.sharing;
        if (!sharing) showWaiting();
        break;
      case 'state':
        sharing = m.sharing;
        if (!sharing) { streams.clear(); showWaiting(); }
        break;
      case 'snap': onSnap(m); break;
      case 'ops': onOps(m); break;
      case 'gone': onGone(m.f); break;
      case 'top': onTop(m.url); break;
      case 'furl': { const st = streams.get(m.f); if (st) st.url = m.url; break; }
      case 'px': onPixels(m); break;
      case 'grab': onGrab(m); break;
      case 'chooser': if (m.vid === vid) openChooser(m.multiple); break;
      case 'uploaded': { const w = uploadWaits.get(m.seq); if (w) { uploadWaits.delete(m.seq); w(m.token); } break; }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Building nodes
  function remember(st, id, node) {
    st.map.set(id, node);
    rev.set(node, [st, id]);
  }

  function build(st, x, doc) {
    let n;
    if (x.n !== undefined) n = buildEl(st, x, doc);
    else if (x.x !== undefined) n = doc.createTextNode(x.x);
    else if (x.m !== undefined) n = doc.createComment(x.m);
    else if (x.d !== undefined) n = doc.implementation.createDocumentType(x.d, x.p || '', x.y || '');
    else if (x.c !== undefined) { // document fragment (template content is handled in buildEl)
      n = doc.createDocumentFragment();
      for (const c of x.c) n.appendChild(build(st, c, doc));
    } else n = doc.createComment('');
    remember(st, x.i, n);
    return n;
  }

  function inertScript(doc, svg) {
    // Scripts created by the HTML fragment parser are flagged "already started" and never run
    // (the page's CSP blocks them as well; this is the second lock).
    const t = doc.createElement('template');
    t.innerHTML = svg ? '<svg><script></script></svg>' : '<script></script>';
    const el = svg ? t.content.firstChild.firstChild : t.content.firstChild;
    return doc.adoptNode(el);
  }

  function defineCE(win, name) {
    if (!win || !win.customElements || win.customElements.get(name)) return;
    try { win.customElements.define(name, class extends win.HTMLElement {}); } catch {}
  }

  function buildEl(st, x, doc) {
    const ns = x.ns || HTML_NS;
    const html = ns === HTML_NS;
    let el;
    if (html && x.n === 'script') el = inertScript(doc, false);
    else if (ns === 'http://www.w3.org/2000/svg' && x.n === 'script') el = inertScript(doc, true);
    else {
      try { el = doc.createElementNS(ns, x.n); } catch { el = doc.createElementNS(ns, 'doppel-x'); }
    }
    const isFrame = html && (x.n === 'iframe' || x.n === 'frame');
    if (x.a) {
      for (const a of x.a) {
        if (isFrame && a[0] === 'src') { setAttr(el, 'src', frameSrc(st, a[1], x.rs)); continue; }
        setAttr(el, a[0], a[1], a[2]);
      }
    }
    if (x.tc) {
      remember(st, x.tc.i, el.content);
      for (const c of x.tc.c || []) el.content.appendChild(build(st, c, el.content.ownerDocument));
    } else if (x.c) {
      for (const c of x.c) el.appendChild(build(st, c, doc));
    }
    if (x.nc) { try { el.nonce = x.nc; } catch {} } // nonce is hidden from attributes; styles need it
    if (x.s) attachShadowTree(st, el, x.s);
    if (x.v) applyValue(el, x.v);
    if (isFrame) setupFrame(st, el, x);
    if (x.css) st.css.set(x.i, x.css);
    if (x.mod || x.pop) st.modal.set(x.i, { mod: x.mod || 0, pop: x.pop || 0 });
    if (x.sc) st.scroll.set(x.i, x.sc);
    if (x.css || x.mod || x.pop || x.sc) {
      st.post.push(() => {
        if (x.css) applyCss(el, st.css.get(x.i));
        if (x.mod || x.pop) applyModal(el, st.modal.get(x.i));
        if (x.sc) applyScroll(el, x.sc[0], x.sc[1]);
      });
    }
    return el;
  }

  function setAttr(el, name, value, ns) {
    try {
      if (ns) el.setAttributeNS(ns, name, value);
      else el.setAttribute(name, value);
    } catch {
      // Names the DOM API rejects but the HTML parser accepts (e.g. "@click", "[prop]").
      try {
        const t = el.ownerDocument.createElement('template');
        t.innerHTML = `<i ${name.replace(/[\s"'>/=]/g, '')}=""></i>`;
        const at = t.content.firstChild && t.content.firstChild.attributes[0];
        if (at) { const c = at.cloneNode(); c.value = value; el.setAttributeNode(el.ownerDocument.adoptNode(c)); }
      } catch {}
    }
  }

  function attachShadowTree(st, el, s) {
    let sr = el.shadowRoot || closedRoots.get(el);
    if (!sr) {
      try { sr = el.attachShadow({ mode: s.m === 'closed' ? 'closed' : 'open', delegatesFocus: !!s.df }); } catch { sr = null; }
      if (!sr) return;
      closedRoots.set(el, sr);
    }
    remember(st, s.i, sr);
    const old = Array.from(sr.childNodes);
    const kids = (s.c || []).map((c) => build(st, c, el.ownerDocument));
    sr.replaceChildren(...kids);
    for (const n of old) if (!n.isConnected) forget(st, n);
    hookRoot(sr);
    if (s.as) st.post.push(() => applyAdopted(st, s.i, s.as));
  }

  // ---------------------------------------------------------------------------------------------
  // Documents and frames
  // Document.replaceChildren() validates the new doctype against the *old* root element, so
  // documents are emptied first.
  function setDocChildren(doc, kids) {
    while (doc.firstChild) doc.removeChild(doc.firstChild);
    for (const k of kids) doc.appendChild(k);
  }

  function buildDoc(st, ser, doc) {
    remember(st, ser.i, doc);
    st.defs.set(ser.i, new Set(ser.def || []));
    const kids = (ser.c || []).map((c) => build(st, c, doc));
    setDocChildren(doc, kids);
    if (ser.as) st.adopted.set(ser.i, ser.as.map((x) => x[0])), ser.as.forEach((x) => x.length > 1 && st.sheetCss.set(x[0], x[1]));
    if (ser.sc) st.scroll.set(ser.i, ser.sc);
    runPost(st);
    postMount(st, doc);
  }

  function runPost(st) {
    const list = st.post;
    st.post = [];
    for (const fn of list) { try { fn(); } catch {} }
  }

  const b64url = (s) => btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // Frames never load anything real: they get an empty local document that the mirror fills in.
  // A relative src keeps its value (it resolves to this server), unless a <base> element makes it
  // point elsewhere in the real page; then, like absolute URLs, it's rewritten to a local path.
  function frameSrc(st, value, resolved) {
    const v = String(value).trim();
    if (!v || /^about:/i.test(v)) return value;
    if (/^(javascript|data|blob|filesystem):/i.test(v)) return 'about:blank';
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//');
    if (!absolute) {
      let plain = null;
      try { plain = new URL(v, st.url || location.href).href; } catch {}
      if (!resolved || plain === resolved) return value;
    }
    let u;
    try { u = new URL(resolved || v, st.url || location.href); } catch { return 'about:blank'; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'about:blank';
    return '/__doppel/o/' + b64url(u.origin) + u.pathname + u.search;
  }

  function setupFrame(st, el, x) {
    let rec = frameRecs.get(el);
    if (!rec) {
      rec = { st, docId: 0, cur: null, f: 0 };
      frameRecs.set(el, rec);
      el.addEventListener('load', () => mountFrame(el));
    }
    setFrameContent(el, rec, x.cd, x.fr);
  }

  function setFrameContent(el, rec, cd, fr) {
    if (cd) {
      rec.f = 0;
      rec.docId = cd.i;
      const target = loadedDoc(el) || D.implementation.createHTMLDocument('');
      rec.cur = target;
      buildDoc(rec.st, cd, target);
    } else if (fr) {
      rec.f = fr;
      rec.docId = 0;
      mounts.set(fr, el);
      mountFrame(el);
    }
  }

  function loadedDoc(el) {
    if (!el.isConnected) return null;
    try {
      const d = el.contentDocument;
      return d && d.defaultView && d.readyState === 'complete' ? d : null;
    } catch { return null; }
  }

  function moveInto(st, docId, from, to) {
    if (from && from !== to) {
      setDocChildren(to, Array.from(from.childNodes));
    }
    st.map.set(docId, to);
    rev.set(to, [st, docId]);
    postMount(st, to);
  }

  function mountFrame(el) {
    const rec = frameRecs.get(el);
    if (!rec) return;
    const doc = loadedDoc(el);
    if (!doc) return;
    if (rec.f) {
      const cs = streams.get(rec.f);
      if (!cs || !cs.ready) return;
      mounts.set(rec.f, el);
      if (cs.cur === doc) return;
      moveInto(cs, cs.docId, cs.cur, doc);
      cs.cur = doc;
    } else if (rec.docId) {
      if (rec.cur === doc) return;
      moveInto(rec.st, rec.docId, rec.cur, doc);
      rec.cur = doc;
    }
  }

  // After a (sub)document is in place: custom element definitions, constructed stylesheets,
  // CSSOM rules, modal state, scroll positions and event hooks all need a live window.
  function postMount(st, doc) {
    const win = doc.defaultView;
    const dr0 = rev.get(doc);
    if (win && dr0) for (const name of dr0[0].defs.get(dr0[1]) || []) defineCE(win, name);
    walk(doc, (n) => {
      if (n.nodeType !== 1) return;
      const r = rev.get(n);
      if (!r) return;
      const [s, id] = r;
      if (s.css.has(id)) applyCss(n, s.css.get(id));
      if (s.modal.has(id)) applyModal(n, s.modal.get(id));
      if (s.scroll.has(id)) applyScroll(n, ...s.scroll.get(id));
      const sr = n.shadowRoot || closedRoots.get(n);
      if (sr) { const rr = rev.get(sr); if (rr && rr[0].adopted.has(rr[1])) setAdopted(rr[0], sr, rr[1]); hookRoot(sr); }
      if (/^(input|textarea|select)$/.test(n.localName)) formEls.add(n);
    });
    const dr = rev.get(doc);
    if (dr && dr[0].adopted.has(dr[1])) setAdopted(dr[0], doc, dr[1]);
    if (dr && dr[0].scroll.has(dr[1])) applyScroll(doc, ...dr[0].scroll.get(dr[1]));
    if (win) hookDoc(doc);
  }

  function walk(root, fn) {
    const stack = [root];
    while (stack.length) {
      const n = stack.pop();
      fn(n);
      for (let c = n.lastChild; c; c = c.previousSibling) stack.push(c);
      if (n.nodeType === 1) {
        const sr = n.shadowRoot || closedRoots.get(n);
        if (sr) stack.push(sr);
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Snapshots and mutation ops
  function onSnap(m) {
    const st = stream(m.f);
    // a fresh document: forget everything about the previous one
    st.map.clear(); st.scroll.clear(); st.css.clear(); st.modal.clear(); st.adopted.clear(); st.sheetCss.clear(); st.post = [];
    st.ready = true;
    st.url = m.doc.url || '';
    st.docId = m.doc.i;
    if (m.f === 0) {
      const quirks = m.doc.cm === 'q';
      if (quirks !== (D.compatMode === 'BackCompat')) { allowNav = true; location.reload(); return; }
      setUrl(m.doc.url, true);
      st.cur = D;
      buildDoc(st, m.doc, D);
    } else {
      const temp = D.implementation.createHTMLDocument('');
      buildDoc(st, m.doc, temp);
      st.cur = temp;
      const el = mounts.get(m.f);
      if (el && el.isConnected) mountFrame(el);
    }
  }

  function onGone(f) {
    if (f === 0) return; // the next top-level snapshot replaces everything
    streams.delete(f); // a new snapshot for this frame (if it navigated) starts a fresh stream
  }

  function onOps(m) {
    const st = streams.get(m.f);
    if (!st || !st.ready) return;
    const removed = [];
    for (const op of m.ops) {
      try { applyOp(st, op, removed); } catch (e) { console.debug('[doppel] op failed', op.o, e); }
    }
    runPost(st);
    for (const n of removed) if (!n.isConnected) forget(st, n);
  }

  function applyOp(st, op, removed) {
    switch (op.o) {
      case 'k': { // complete child list of a parent
        const p = st.map.get(op.p);
        if (!p) return;
        const doc = p.nodeType === 9 ? p : p.ownerDocument;
        const want = [];
        const fresh = [];
        for (const c of op.c) {
          const n = c.r ? st.map.get(c.r) : build(st, c, doc);
          if (!n) { resync(); continue; } // out of step with the real page: heal with a snapshot
          want.push(n);
          if (!c.r && n.nodeType === 1) fresh.push(n);
        }
        if (p.nodeType === 9) {
          for (let c = p.firstChild; c; c = c.nextSibling) if (!want.includes(c)) removed.push(c);
          // Reconcile in place (a comment added next to <html> must not rebuild the page);
          // fall back to a full rebuild if the document's structure rules get in the way.
          try {
            let cur = p.firstChild;
            for (const n of want) {
              if (cur === n) { cur = cur.nextSibling; continue; }
              p.insertBefore(n, cur);
            }
            while (cur) { const nx = cur.nextSibling; p.removeChild(cur); cur = nx; }
          } catch {
            setDocChildren(p, want);
          }
          postMount(st, p);
          return;
        }
        const reconcile = () => {
          let cur = p.firstChild;
          for (const n of want) {
            if (cur === n) { cur = cur.nextSibling; continue; }
            p.insertBefore(n, cur);
          }
          while (cur) { const nx = cur.nextSibling; removed.push(cur); p.removeChild(cur); cur = nx; }
        };
        reconcile();
        if (doc.defaultView) for (const n of fresh) postMountNode(st, n);
        return;
      }
      case 'a': {
        const el = st.map.get(op.i);
        if (!el || el.nodeType !== 1) return;
        if (op.ns) {
          if (op.v === null) el.removeAttributeNS(op.ns, op.l || op.k);
          else setAttr(el, op.k, op.v, op.ns);
          return;
        }
        if (op.v === null) { el.removeAttribute(op.k); return; }
        if (op.k === 'src' && (el.localName === 'iframe' || el.localName === 'frame')) { setAttr(el, 'src', frameSrc(st, op.v, op.rs)); return; }
        setAttr(el, op.k, op.v);
        return;
      }
      case 't': { const n = st.map.get(op.i); if (n) n.data = op.x; return; }
      case 'v': { const el = st.map.get(op.i); if (el) applyValue(el, op); return; }
      case 'css': { st.css.set(op.i, op.css); const el = st.map.get(op.i); if (el) applyCss(el, op.css); return; }
      case 'as': applyAdopted(st, op.i, op.l); return;
      case 'sc': setScroll(st, op.i, op.x, op.y); return;
      case 'm': {
        st.modal.set(op.i, { mod: op.mod, pop: op.pop });
        const el = st.map.get(op.i);
        if (el) applyModal(el, st.modal.get(op.i));
        return;
      }
      case 'f': {
        const el = st.map.get(op.i);
        if (el && el.focus && D.hasFocus()) { try { el.focus({ preventScroll: true }); } catch {} }
        return;
      }
      case 's': { const el = st.map.get(op.i); if (el) attachShadowTree(st, el, op.s); return; }
      case 'def': {
        let set = st.defs.get(op.i);
        if (!set) st.defs.set(op.i, (set = new Set()));
        set.add(op.n);
        const doc = st.map.get(op.i);
        if (doc && doc.defaultView) defineCE(doc.defaultView, op.n);
        return;
      }
      case 'cd': case 'fr': {
        const el = st.map.get(op.i);
        if (!el) return;
        let rec = frameRecs.get(el);
        if (!rec) { setupFrame(st, el, op); return; }
        setFrameContent(el, rec, op.cd, op.fr);
        return;
      }
    }
  }

  // Newly inserted subtree in a live document: define custom elements, apply pending state.
  function postMountNode(st, n) {
    const win = n.ownerDocument.defaultView;
    walk(n, (x) => {
      if (x.nodeType !== 1) return;
      if (/^(input|textarea|select)$/.test(x.localName)) formEls.add(x);
      const sr = x.shadowRoot || closedRoots.get(x);
      if (sr) { const rr = rev.get(sr); if (rr && rr[0].adopted.has(rr[1])) setAdopted(rr[0], sr, rr[1]); }
    });
  }

  function forget(st, root) {
    walk(root, (n) => {
      const r = rev.get(n);
      if (r && r[0].map.get(r[1]) === n) {
        const [s, id] = r;
        s.map.delete(id); s.css.delete(id); s.scroll.delete(id); s.modal.delete(id); s.adopted.delete(id);
      }
      if (n.nodeType === 1) {
        formEls.delete(n);
        const rec = frameRecs.get(n);
        if (rec && rec.f && mounts.get(rec.f) === n) mounts.delete(rec.f);
        if (rec && rec.docId && rec.cur && rec.cur !== D) forget(st, rec.cur); // the frame's inline document
        if (n.localName === 'template' && n.content) forget(st, n.content);
      }
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Non-DOM state: values, CSSOM, constructed sheets, modal/popover, scroll
  const stateKey = (el) => {
    if (el.localName === 'select') return 's' + Array.from(el.options).map((o) => (o.selected ? 1 : 0)).join('');
    if (el.type === 'checkbox' || el.type === 'radio') return 'c' + (el.checked ? 1 : 0);
    return 'v' + el.value;
  };

  function applyValue(el, v) {
    try {
      if (Array.isArray(v.si)) {
        for (let k = 0; k < el.options.length; k++) el.options[k].selected = v.si.includes(k);
      } else if (v.ck !== undefined) {
        el.checked = !!v.ck;
        el.indeterminate = !!v.ind;
      } else if (typeof v.v === 'string' && el.type !== 'file') {
        if (el.value !== v.v) el.value = v.v;
        if (typeof v.ss === 'number' && el.ownerDocument.activeElement === el) {
          try { el.setSelectionRange(v.ss, v.se); } catch {}
        }
      }
    } catch {}
    lastApplied.set(el, stateKey(el));
    formEls.add(el);
  }

  function applyCss(el, rules) {
    const sh = el.sheet;
    if (!sh || !rules) return;
    try {
      while (sh.cssRules.length) sh.deleteRule(sh.cssRules.length - 1);
      for (const r of rules) { try { sh.insertRule(r, sh.cssRules.length); } catch {} }
    } catch {}
  }

  function applyAdopted(st, rootId, list) {
    for (const it of list) if (it.length > 1) st.sheetCss.set(it[0], it[1]);
    st.adopted.set(rootId, list.map((x) => x[0]));
    const root = st.map.get(rootId);
    if (root) setAdopted(st, root, rootId);
  }

  function setAdopted(st, root, rootId) {
    const doc = root.nodeType === 9 ? root : root.ownerDocument;
    const win = doc.defaultView;
    if (!win) return;
    let cache = sheetCaches.get(win);
    if (!cache) sheetCaches.set(win, (cache = new Map()));
    const sheets = [];
    for (const id of st.adopted.get(rootId) || []) {
      const key = st.f + ':' + id;
      let e = cache.get(key);
      if (!e) { e = { sheet: new win.CSSStyleSheet(), css: null }; cache.set(key, e); }
      const css = st.sheetCss.get(id) || '';
      if (e.css !== css) {
        try { e.sheet.replaceSync(css); } catch { try { e.sheet.replaceSync(css.replace(/@import[^;]*;/g, '')); } catch {} }
        e.css = css;
      }
      sheets.push(e.sheet);
    }
    try { root.adoptedStyleSheets = sheets; } catch {}
  }

  function applyModal(el, s) {
    if (!s || !el.isConnected || !el.ownerDocument.defaultView) return;
    try {
      if (el.localName === 'dialog') {
        const isModal = el.open && el.matches(':modal');
        if (s.mod && !isModal) { if (el.open) el.close(); el.showModal(); }
        else if (!s.mod && isModal) { el.close(); el.setAttribute('open', ''); }
      }
      if (el.hasAttribute('popover')) {
        const isOpen = el.matches(':popover-open');
        if (s.pop && !isOpen) el.showPopover();
        else if (!s.pop && isOpen) el.hidePopover();
      }
    } catch {}
  }

  function scrollPos(n) {
    if (n.nodeType === 9) { const w = n.defaultView; return w ? [w.scrollX, w.scrollY] : [0, 0]; }
    return [n.scrollLeft, n.scrollTop];
  }
  function applyScroll(n, x, y) {
    try {
      if (n.nodeType === 9) {
        const w = n.defaultView;
        if (!w) return;
        w.scrollTo({ left: x, top: y, behavior: 'instant' });
      } else if (n.nodeType === 1) {
        n.scrollTo({ left: x, top: y, behavior: 'instant' });
      }
      expectedScroll.set(n, scrollPos(n));
    } catch {}
  }
  function setScroll(st, id, x, y) {
    st.scroll.set(id, [x, y]);
    const n = st.map.get(id);
    if (!n) return;
    if (now() - (localScrollAt.get(n) || -1e9) < 500) return;
    applyScroll(n, x, y);
  }
  // Layout settles over time (images, fonts): keep converging on the real scroll positions.
  setInterval(() => {
    for (const st of streams.values()) {
      if (!st.ready) continue;
      for (const [id, [x, y]] of st.scroll) {
        const n = st.map.get(id);
        if (!n || !n.isConnected) continue;
        if (now() - (localScrollAt.get(n) || -1e9) < 500) continue;
        const [cx, cy] = scrollPos(n);
        if (Math.abs(cx - x) > 1 || Math.abs(cy - y) > 1) applyScroll(n, x, y);
      }
    }
  }, 250);

  // ---------------------------------------------------------------------------------------------
  // URL / history: the mirror's address bar follows the real tab's path.
  function mirrorPath(url) {
    try { const u = new URL(url); return u.pathname + u.search + u.hash; } catch { return null; }
  }
  function setUrl(url, replace) {
    const p = mirrorPath(url);
    if (!p || p.startsWith('/__doppel/')) return;
    if (p === location.pathname + location.search + location.hash) return;
    if (replace && histIdx === 0) history.replaceState({ doppel: histIdx }, '', p);
    else { histIdx++; history.pushState({ doppel: histIdx }, '', p); }
  }
  function onTop(url) {
    const st = streams.get(0);
    if (st) st.url = url;
    setUrl(url, false);
  }
  W.addEventListener('popstate', (e) => {
    const idx = e.state && e.state.doppel;
    if (typeof idx !== 'number') return;
    const d = idx - histIdx;
    histIdx = idx;
    if (d) send({ t: 'hist', d });
  });

  // ---------------------------------------------------------------------------------------------
  // Pixels for canvas / video elements
  const videoCanvases = new WeakMap();
  let pxBusy = false;
  let pxNext = null;
  function onPixels(m) {
    pxNext = m;
    if (!pxBusy) drawPixels();
  }
  async function drawPixels() {
    pxBusy = true;
    while (pxNext) {
      const m = pxNext;
      pxNext = null;
      try {
        const bin = atob(m.d);
        const u8 = new Uint8Array(bin.length);
        for (let k = 0; k < bin.length; k++) u8[k] = bin.charCodeAt(k);
        const bmp = await createImageBitmap(new Blob([u8], { type: 'image/jpeg' }));
        const sx = bmp.width / m.dw;
        const sy = bmp.height / m.dh;
        for (const [f, i, x, y, w, h] of m.l) {
          const el = streams.get(f)?.map.get(i);
          if (!el || !el.isConnected) continue;
          paintMedia(el, bmp, x * sx, (y + (m.top || 0)) * sy, w * sx, h * sy);
        }
        bmp.close();
      } catch {}
    }
    pxBusy = false;
  }

  function paintMedia(el, src, sx, sy, sw, sh) {
    if (el.localName === 'canvas') {
      const ctx = el.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, el.width, el.height);
      ctx.drawImage(src, sx, sy, sw, sh, 0, 0, el.width, el.height);
    } else if (el.localName === 'video') {
      let c = videoCanvases.get(el);
      if (!c) {
        c = el.ownerDocument.createElement('canvas');
        videoCanvases.set(el, c);
        try { el.srcObject = c.captureStream(); el.muted = true; el.play().catch(() => {}); } catch {}
      }
      const cw = Math.max(2, Math.round(sw)), ch = Math.max(2, Math.round(sh));
      if (c.width !== cw || c.height !== ch) { c.width = cw; c.height = ch; }
      c.getContext('2d').drawImage(src, sx, sy, sw, sh, 0, 0, cw, ch);
    }
  }
  function onGrab(m) {
    const st = streams.get(m.f);
    if (!st) return;
    for (const [i, url] of m.items) {
      const el = st.map.get(i);
      if (!el || !el.isConnected) continue;
      const img = new Image();
      img.onload = () => paintMedia(el, img, 0, 0, img.naturalWidth, img.naturalHeight);
      img.src = url;
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Input forwarding
  const mods = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

  function targetOf(e) {
    let n = e.composedPath()[0];
    while (n && !rev.has(n)) n = n.parentNode || n.host || null;
    return n;
  }

  function frameOffset(win) {
    let x = 0, y = 0;
    while (win && win !== W) {
      const fe = win.frameElement;
      if (!fe) break;
      const r = fe.getBoundingClientRect();
      const cs = fe.ownerDocument.defaultView.getComputedStyle(fe);
      x += r.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
      y += r.top + parseFloat(cs.borderTopWidth) + parseFloat(cs.paddingTop);
      win = win.parent;
    }
    return { x, y };
  }

  // Where the event happened: the target element plus the relative position inside it (robust to
  // small layout differences), and absolute top-level coordinates as a fallback.
  function where(e, n) {
    const off = frameOffset(e.view || (e.target && e.target.ownerDocument && e.target.ownerDocument.defaultView));
    const out = { x: e.clientX + off.x, y: e.clientY + off.y, f: 0, i: 0, rx: 0.5, ry: 0.5 };
    if (n) {
      const [st, id] = rev.get(n);
      const el = n.nodeType === 1 ? n : n.parentElement;
      if (el && st.f !== undefined) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          out.f = st.f;
          out.i = id;
          out.rx = clamp01((e.clientX - r.left) / r.width);
          out.ry = clamp01((e.clientY - r.top) / r.height);
        }
      }
    }
    return out;
  }
  const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
  const isSelect = (n) => n && n.nodeType === 1 && (n.localName === 'select' || n.localName === 'option' || n.localName === 'optgroup');

  let clicks = { t: 0, x: 0, y: 0, b: -1, n: 0 };
  let pendingMove = null;
  let moveScheduled = false;
  const touch = new Map();

  function onPointer(e) {
    if (!live()) return;
    if (e.pointerType === 'touch') return onTouch(e);
    const n = targetOf(e);
    if (isSelect(n) || isSelect(e.composedPath()[0])) return;
    if (e.type === 'pointermove') {
      pendingMove = { t: 'ptr', type: 'move', ...where(e, n), bs: e.buttons, m: mods(e) };
      if (!moveScheduled) { moveScheduled = true; RAF(flushMove); }
      return;
    }
    if (e.type === 'pointercancel') return;
    flushMove();
    const type = e.type === 'pointerdown' ? 'down' : 'up';
    if (type === 'down') {
      const t = now();
      const same = clicks.b === e.button && t - clicks.t < 500 && Math.hypot(e.clientX - clicks.x, e.clientY - clicks.y) < 6;
      clicks = { t, x: e.clientX, y: e.clientY, b: e.button, n: same ? clicks.n + 1 : 1 };
    }
    send({ t: 'ptr', type, ...where(e, n), b: e.button, bs: e.buttons, cc: clicks.n, m: mods(e) });
  }
  function flushMove() {
    moveScheduled = false;
    if (pendingMove) { send(pendingMove); pendingMove = null; }
  }

  // Touch: let the browser scroll natively (synced back as scroll positions); taps become clicks.
  function onTouch(e) {
    if (e.type === 'pointerdown') {
      touch.set(e.pointerId, { x: e.clientX, y: e.clientY, t: now(), moved: false });
    } else if (e.type === 'pointermove') {
      const s = touch.get(e.pointerId);
      if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) > 10) s.moved = true;
    } else if (e.type === 'pointercancel') {
      touch.delete(e.pointerId);
    } else if (e.type === 'pointerup') {
      const s = touch.get(e.pointerId);
      touch.delete(e.pointerId);
      if (!s || s.moved || now() - s.t > 800 || touch.size) return;
      const n = targetOf(e);
      if (isSelect(n)) return;
      const w = where(e, n);
      send({ t: 'ptr', type: 'move', ...w, bs: 0, m: 0 });
      send({ t: 'ptr', type: 'down', ...w, b: 0, bs: 1, cc: 1, m: 0 });
      send({ t: 'ptr', type: 'up', ...w, b: 0, bs: 0, cc: 1, m: 0 });
    }
  }

  let wheelAcc = null;
  function onWheel(e) {
    if (!live()) return;
    e.preventDefault();
    let k = 1;
    if (e.deltaMode === 1) k = 40;
    else if (e.deltaMode === 2) k = W.innerHeight;
    const n = targetOf(e);
    if (wheelAcc && wheelAcc.i === (n ? rev.get(n)[1] : 0)) {
      wheelAcc.dx += e.deltaX * k; wheelAcc.dy += e.deltaY * k;
      return;
    }
    if (wheelAcc) send(wheelAcc);
    wheelAcc = { t: 'wheel', ...where(e, n), dx: e.deltaX * k, dy: e.deltaY * k, m: mods(e) };
    RAF(() => { if (wheelAcc) { send(wheelAcc); wheelAcc = null; } });
  }

  function onKey(e) {
    if (!live()) return;
    const tg = e.composedPath()[0];
    if (isSelect(tg)) return;
    if (e.isComposing || e.keyCode === 229) return;
    const accel = e.ctrlKey || e.metaKey;
    const k = e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key;
    if (accel && (k === 'c' || k === 'v')) return; // copy from the mirror; paste goes through 'paste'
    e.preventDefault();
    send({ t: 'key', type: e.type === 'keydown' ? 'down' : 'up', key: e.key, code: e.code, kc: e.keyCode, m: mods(e), loc: e.location, rep: e.repeat });
  }
  function tapKey(key, code, kc) {
    send({ t: 'key', type: 'down', key, code, kc, m: 0, loc: 0 });
    send({ t: 'key', type: 'up', key, code, kc, m: 0, loc: 0 });
  }

  function onPaste(e) {
    if (!live()) return;
    e.preventDefault();
    const s = e.clipboardData && e.clipboardData.getData('text/plain');
    if (s) send({ t: 'text', s });
  }

  function onBeforeInput(e) {
    if (!live() || e.isComposing) return;
    const it = e.inputType || '';
    if (it === 'insertText' || it === 'insertReplacementText') {
      e.preventDefault();
      const s = e.data || (e.dataTransfer && e.dataTransfer.getData('text/plain'));
      if (s) send({ t: 'text', s });
    } else if (it === 'deleteContentBackward') { e.preventDefault(); tapKey('Backspace', 'Backspace', 8); }
    else if (it === 'deleteContentForward') { e.preventDefault(); tapKey('Delete', 'Delete', 46); }
    else if (it === 'insertLineBreak' || it === 'insertParagraph') { e.preventDefault(); tapKey('Enter', 'Enter', 13); }
    else if (it.startsWith('insertFrom') || it.startsWith('history') || it.startsWith('format')) e.preventDefault();
  }
  function onCompositionEnd(e) {
    if (live() && e.data) send({ t: 'text', s: e.data });
  }

  // Value changes made directly in the mirror (autofill, IME, automation tools setting .value).
  function checkValue(el) {
    if (!live() || !el || el.nodeType !== 1) return;
    if (!/^(input|textarea|select)$/.test(el.localName)) return;
    if (el.type === 'file') return;
    const key = stateKey(el);
    if (lastApplied.get(el) === key) return;
    const r = rev.get(el);
    if (!r) return;
    lastApplied.set(el, key);
    const msg = { t: 'val', f: r[0].f, i: r[1] };
    if (el.localName === 'select') msg.si = Array.from(el.options).flatMap((o, k) => (o.selected ? [k] : []));
    else if (el.type === 'checkbox' || el.type === 'radio') msg.ck = el.checked ? 1 : 0;
    else msg.v = el.value;
    send(msg);
  }
  function onValueEvent(e) {
    if (e.isComposing) return;
    const el = e.composedPath()[0];
    if (el && el.type === 'file' && e.type === 'change') { uploadFiles(el.files, el); return; }
    checkValue(el);
  }
  setInterval(() => {
    for (const el of formEls) {
      if (!el.isConnected) { formEls.delete(el); continue; }
      if (lastApplied.has(el)) checkValue(el);
    }
  }, 400);

  function onScrollEvent(e) {
    if (!live()) return;
    const t = e.target;
    if (!t || !rev.has(t)) return;
    const pos = scrollPos(t);
    const exp = expectedScroll.get(t);
    if (exp && Math.abs(exp[0] - pos[0]) <= 1 && Math.abs(exp[1] - pos[1]) <= 1) return;
    localScrollAt.set(t, now());
    expectedScroll.set(t, pos);
    const [st, id] = rev.get(t);
    st.scroll.set(id, pos);
    send({ t: 'scroll', f: st.f, i: id, x: pos[0], y: pos[1] });
  }

  function onContextMenu(e) {
    const t = e.composedPath()[0];
    const sel = String((t && t.ownerDocument && t.ownerDocument.getSelection()) || '');
    const el = t && t.nodeType === 1 ? t : t && t.parentElement;
    if (sel || (el && (el.isContentEditable || el.closest('a[href],img,input,textarea')))) return; // keep the viewer's own menu
    e.preventDefault();
  }

  const prevent = (e) => { if (live()) e.preventDefault(); };

  // The mirror never navigates by itself (e.g. a mirrored <meta http-equiv="refresh">): only
  // the real tab navigates, and the mirror follows. Address-bar navigations aren't cancelable.
  let allowNav = false;
  function guardNavigation(win) {
    const nav = win.navigation;
    if (!nav) return;
    nav.addEventListener('navigate', (e) => {
      if (allowNav || !e.cancelable || e.navigationType === 'traverse') return;
      if (e.destination.sameDocument && e.navigationType !== 'reload') return;
      if (win !== W) {
        // a frame: allow the loads this client starts by setting src
        const fe = win.frameElement;
        if (fe && e.navigationType !== 'reload' && fe.src && e.destination.url === fe.src) return;
      }
      e.preventDefault();
    });
  }

  function hookDoc(doc) {
    if (hookedDocs.has(doc)) return;
    hookedDocs.add(doc);
    if (doc.defaultView) guardNavigation(doc.defaultView);
    const o = { capture: true, passive: false };
    for (const t of ['pointerdown', 'pointermove', 'pointerup', 'pointercancel']) doc.addEventListener(t, onPointer, o);
    // The viewer's own browser never runs a drag on the mirror (that would swallow the mouse
    // events): drags happen on the real page, driven by the forwarded pointer.
    for (const t of ['click', 'auxclick', 'dblclick', 'submit', 'dragstart']) doc.addEventListener(t, prevent, o);
    doc.addEventListener('dragenter', onDragEnter, o);
    doc.addEventListener('dragover', onDragOver, o);
    doc.addEventListener('dragleave', onDragLeave, o);
    doc.addEventListener('drop', onDrop, o);
    doc.addEventListener('wheel', onWheel, o);
    doc.addEventListener('keydown', onKey, o);
    doc.addEventListener('keyup', onKey, o);
    doc.addEventListener('paste', onPaste, o);
    doc.addEventListener('beforeinput', onBeforeInput, o);
    doc.addEventListener('compositionend', onCompositionEnd, o);
    doc.addEventListener('input', onValueEvent, o);
    doc.addEventListener('change', onValueEvent, o);
    doc.addEventListener('scroll', onScrollEvent, { capture: true, passive: true });
    doc.addEventListener('contextmenu', onContextMenu, o);
  }
  function hookRoot(sr) {
    if (hookedRoots.has(sr)) return;
    hookedRoots.add(sr);
    sr.addEventListener('scroll', onScrollEvent, { capture: true, passive: true });
    sr.addEventListener('change', onValueEvent, { capture: true });
  }

  let resizeTimer = 0;
  W.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => send({ t: 'vp', w: W.innerWidth, h: W.innerHeight }), 150);
  });

  // ---------------------------------------------------------------------------------------------
  // File uploads: files picked in the mirror are handed to the real page's file input.
  // Sent over the open WebSocket rather than fetch(): a mirrored meta CSP may block fetch.
  let uploadSeq = 0;
  const uploadWaits = new Map();
  async function upload(files) {
    const tokens = [];
    for (const file of files) {
      if (!ws) break;
      let bytes;
      try { bytes = new Uint8Array(await file.arrayBuffer()); } catch { continue; } // e.g. a folder
      const seq = ++uploadSeq;
      const head = new TextEncoder().encode(JSON.stringify({ t: 'upload', seq, name: file.name }));
      const buf = new Uint8Array(4 + head.length + bytes.length);
      new DataView(buf.buffer).setUint32(0, head.length);
      buf.set(head, 4);
      buf.set(bytes, 4 + head.length);
      const token = await new Promise((resolve) => {
        uploadWaits.set(seq, resolve);
        setTimeout(() => { if (uploadWaits.delete(seq)) resolve(null); }, 60000);
        ws.send(buf);
      });
      if (token) tokens.push(token);
    }
    return tokens;
  }
  async function uploadFiles(files, el) {
    if (!files || !files.length || !ws) return;
    const tokens = await upload(files);
    const r = el && rev.get(el);
    send({ t: 'files', tokens, f: r ? r[0].f : 0, i: r ? r[1] : 0 });
  }
  // Files or text dragged onto the mirror from outside (the desktop, another app or tab) are
  // dropped on the real page at the same spot.
  // While something from outside hovers the mirror, the real page sees it hover too (its drop
  // zone lights up). Only the kinds/types are readable until the drop. dragenter on the new
  // element comes before dragleave on the old one, so the count only reaches 0 on leaving the
  // window; a short grace covers moves between frames (separate documents).
  let dragDepth = 0, dragLeaveTimer = 0, dragHover = null, dragHoverQueued = false;
  function onDragEnter(e) {
    dragDepth++;
    onDragOver(e);
  }
  function onDragOver(e) {
    e.preventDefault();
    clearTimeout(dragLeaveTimer);
    const dt = e.dataTransfer;
    if (!live() || !dt) return;
    const kinds = [...dt.items].slice(0, 16).map((it) => ({ k: it.kind === 'file' ? 'f' : 's', type: it.type }));
    dragHover = { t: 'dragover', ...where(e, targetOf(e)), kinds, m: mods(e) };
    if (!dragHoverQueued) {
      dragHoverQueued = true;
      RAF(() => { dragHoverQueued = false; if (dragHover) { send(dragHover); dragHover = null; } });
    }
  }
  function onDragLeave() {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth) return;
    clearTimeout(dragLeaveTimer);
    dragLeaveTimer = setTimeout(() => { dragHover = null; send({ t: 'dragleave' }); }, 60);
  }
  function onDrop(e) {
    e.preventDefault();
    dragDepth = 0;
    clearTimeout(dragLeaveTimer);
    dragHover = null;
    const dt = e.dataTransfer;
    if (!live() || !dt) return;
    const w = where(e, targetOf(e));
    const items = []; // read now: the data is only available during the event
    for (const type of dt.types) {
      if (type === 'Files' || items.length >= 8) continue;
      const data = dt.getData(type);
      if (data) items.push({ mimeType: type, data });
    }
    const files = [...dt.files];
    (async () => {
      const tokens = files.length ? await upload(files) : [];
      if (items.length || tokens.length) send({ t: 'drop', ...w, items, tokens, m: mods(e) });
      else send({ t: 'dragleave' });
    })();
  }
  function openChooser(multiple) {
    // A detached input: nothing is added to the mirrored DOM.
    const input = D.createElement('input');
    input.type = 'file';
    input.multiple = !!multiple;
    input.addEventListener('change', () => uploadFiles(input.files, null));
    try { input.click(); } catch {}
  }

  // ---------------------------------------------------------------------------------------------
  // Shown only while nothing is being shared.
  function showWaiting() {
    const doc = D;
    const html = doc.createElement('html');
    const head = doc.createElement('head');
    const title = doc.createElement('title');
    title.textContent = 'Doppel';
    const style = doc.createElement('style');
    style.textContent = 'html,body{height:100%;margin:0}body{display:grid;place-items:center;background:#101116;color:#8b90a3;font:15px/1.5 system-ui,sans-serif}b{color:#eceef4;font-size:22px;letter-spacing:.3px}p{margin:6px 0 0}';
    head.append(title, style);
    const body = doc.createElement('body');
    const box = doc.createElement('div');
    box.style.textAlign = 'center';
    const b = doc.createElement('b');
    b.textContent = 'Doppel';
    const p = doc.createElement('p');
    p.textContent = 'Waiting for a shared tab… Click the Doppel icon in Chrome and choose “Share this tab”.';
    box.append(b, p);
    body.append(box);
    html.append(head, body);
    setDocChildren(doc, [doc.implementation.createDocumentType('html', '', ''), html]);
  }

  // ---------------------------------------------------------------------------------------------
  // Boot: install the service worker first so every asset request goes through it.
  async function boot() {
    hookDoc(D);
    if ('serviceWorker' in navigator && W.isSecureContext) {
      try {
        await navigator.serviceWorker.register('/__doppel/sw.js', { scope: '/' });
        if (!navigator.serviceWorker.controller) {
          await new Promise((r) => {
            navigator.serviceWorker.addEventListener('controllerchange', r, { once: true });
            setTimeout(r, 3000);
          });
        }
      } catch {}
    }
    connect();
  }
  boot();
})();
