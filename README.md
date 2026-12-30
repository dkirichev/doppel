<p align="center"><img src="extension/icons/128.png" width="88" alt="Doppel"></p>

<h1 align="center">Doppel</h1>

<p align="center"><b>Turn any Chrome tab into an identical twin on <code>localhost</code>, and anyone who opens it can use the real thing.</b></p>

---

Doppel shares a **real tab** from your Chrome (with your logins, cookies and state) at `http://localhost:8787`. Whoever opens that address gets a page that is **the same page**, not a video of it:

- **Identical DOM.** Same elements, attributes, text, shadow roots, iframes, title and favicon. Open DevTools on the mirror and you see the original page's markup. There is no toolbar, wrapper or extra element.
- **Identical look.** Same stylesheets, fonts, images and layout. The real tab is laid out at the viewer's window size, so responsive designs match pixel for pixel.
- **Fully interactive.** Clicks, typing, scrolling, hovering, drag-select, drag-and-drop (inside the page, and files or text dropped in from your desktop), right-click, forms, file uploads and back/forward are all forwarded to the real tab as genuine (trusted) browser input. The mirror updates live.
- **The address bar follows along.** When the real tab is on `/wiki/Cat`, the mirror is on `localhost:8787/wiki/Cat`. Type a path there (or have an extension like Claude in Chrome open one) and the real tab navigates to it.

Because the mirror is real DOM, automation and accessibility tools (screen readers, Claude in Chrome, Playwright, `document.querySelector`) work on it exactly as they would on the original site.

## How it works

```
 ┌───────────── your Chrome ─────────────┐                        ┌──── any browser ────┐
 │  real tab ◄── trusted input (CDP) ──┐ │      ┌──────────────┐   │                     │
 │     │                               │ │      │ Doppel server│   │  localhost:8787     │
 │  capture script ── DOM stream ──► extension ◄──► (Node.js)  ◄──►  identical DOM,      │
 │  (isolated world)                   │ │      │              │   │  forwards input     │
 │                    asset fetches ◄──┘ │      └──────────────┘   │  (service worker    │
 └───────────────────────────────────────┘                        │   proxies assets)   │
                                                                   └─────────────────────┘
```

1. **Capture.** A content script runs in every frame of the shared tab in Chrome's *isolated world*. The page's own JavaScript can't see it, and it never modifies the page. It serializes the document and streams every mutation, along with state that isn't in the DOM: form values, scroll positions, CSS-in-JS rules, constructed stylesheets, open dialogs/popovers and custom-element definitions.
2. **Relay.** The extension sends the stream to the local Doppel server, which fans it out to viewers.
3. **Rebuild.** The mirror page rebuilds the exact DOM. The page's `<script>` tags and `onclick` attributes stay in the DOM, identical to the original, but a nonce-based Content-Security-Policy guarantees none of them run. Only the mirror's own client runs, and it removes its own `<script>` tag first.
4. **Assets.** A service worker catches every image, stylesheet and font request. The original URLs stay untouched in the DOM, and the request is routed through the extension, which fetches it **inside your real browser session**. Logged-in images and private CDNs work.
5. **Input.** Viewer input is mapped to the *same element* in the real tab (robust to small layout differences) and injected via the Chrome debugger API as real, trusted mouse/keyboard events. HTML5 drags are played out through Chrome's drag interception (the page gets the full `dragstart` → `drop` → `dragend` sequence with its own data), and files dragged onto the mirror hover over the real page too (as empty stand-ins of the same type, since a browser only reveals file contents on drop, so drop zones light up), then are uploaded and dropped there at the same spot.
6. **Pixels.** Canvas, WebGL and video have no DOM content, so Doppel streams their pixels from the real tab into the mirrored `<canvas>`/`<video>` elements. The DOM is still unchanged.

## Setup

Requires Node.js 18+ and Chrome 116+.

```bash
git clone https://github.com/dkirichev/doppel.git
cd doppel
npm install --omit=dev      # only the server's dependency (ws); drop the flag to also get the test tools
npm start
```

Load the extension once:

1. Open `chrome://extensions` and switch on **Developer mode** (top right).
2. Click **Load unpacked** and pick the `extension/` folder.
3. Pin the Doppel icon for easy access.

## Use it

1. `npm start` (leave it running).
2. Go to the tab you want to share, click the **Doppel** icon, then **Share this tab**.
3. Open **http://localhost:8787** in any browser window (the popup has an *Open mirror* link).

Chrome shows a "*Doppel started debugging this browser*" bar while sharing. That's Chrome's built-in notice for the debugger API Doppel uses to inject input. Clicking **Cancel** on it stops sharing.

### Popup settings

| Setting | Default | What it does |
|---|---|---|
| Viewers can control | on | Off = viewers can only watch. |
| Match viewer's window size | on | The real tab lays out at the size of the viewer's window (the most recently active viewer, if several). Makes the mirror pixel-identical. |
| Port | 8787 | Must match the server's `--port`. |

### Other devices on your network

```bash
npm run lan          # = node server.js --lan
```

The server prints links like `http://192.168.1.20:8787/?k=3f9c…`. The `k` is an access key that changes every time the server starts. Without it, other devices get nothing. Opening the link once stores the key in that browser as a cookie.

On plain-HTTP LAN addresses browsers don't allow service workers, so assets on *other* domains (CDNs) load directly from the internet instead of through your session. Public assets are fine, logged-in-only ones may not show. On `localhost` everything goes through your session.

## Security

**Anyone who can open the mirror can use the shared tab as you**: your logged-in accounts, your email, your bank. Share only tabs you're comfortable handing over, and only with people you trust.

What Doppel does to keep it that way:

- The server listens on `127.0.0.1` only. With `--lan`, other devices also need the per-run access key.
- **Password fields are never sent.** Viewers see the right number of dots, never the value.
- Requests whose `Host` isn't `localhost` or an IP address are rejected (blocks DNS rebinding).
- The viewer WebSocket only accepts the mirror's own origin, so other websites you visit can't connect to it.
- The asset proxy (which fetches with your cookies) only answers the mirror itself. Cross-site requests from other websites get `403`, and no CORS headers are ever sent.
- The extension channel only accepts the Doppel extension itself (its ID is pinned in the manifest), from this computer.
- In LAN mode, other devices can't use the proxy to reach addresses on your machine or network (router, dev servers, Docker…), except the shared page's own.
- The mirror can't be framed by other sites (`frame-ancestors 'self'`).
- None of the mirrored page's scripts can execute on `localhost`, and nothing the proxy fetches can ever be rendered there as a page.
- A mirror opened by *another website* (a link, `window.open`, a form, a meta refresh) can't steer the shared tab to a URL of its choosing. Chrome labels those loads `Sec-Fetch-Site: cross-site`, and so it labels loads started by extensions too; Doppel tells the two apart with the request's `initiator` (`chrome-extension://…`), which web pages can't forge. Any extension that can do this could already steer your tabs directly.
  - Not covered: Chrome labels a mirror link opened *from another app* (email, chat) the same as an address you typed, and likewise a redirect at the end of a page load you started yourself. So while you're sharing, don't open `localhost:8787/…` links other people send you.
- Native dialogs (`alert`/`confirm`) and file pickers triggered by a viewer are handled so they never get stuck on the host screen. File pickers open on the viewer's side instead.

## What's mirrored, and what isn't

Works: regular pages, SPAs (React, Vue, Angular, Svelte…), web components with open **and closed** shadow roots, CSS-in-JS (styled-components, emotion), `adoptedStyleSheets`, same-origin and cross-origin iframes, forms and `contenteditable`, modal `<dialog>`s and popovers, hover menus, infinite scroll, canvas/WebGL/video (as pixels), file uploads, back/forward, back/forward-cache restores, quirks-mode pages.

Known limits:

- **Audio** plays only on the host computer.
- **Cross-origin iframes:** the `<iframe>`'s `src` attribute points to a local path (also for relative `src` values that a `<base>` element sends to another site). That's the only place the mirrored DOM differs. Their contents are mirrored normally.
- **Password fields** show placeholder dots in the mirror (by design, see Security).
- **Assets are fetched a second time**, by the extension, for the mirror. Single-use URLs (some signed download links) may have expired by then.
- **Dialogs (`alert`/`confirm`)** caused by a viewer are accepted automatically. Ones the page opens on its own wait for someone at the real tab.
- **Canvas/video in a background tab** come through as periodic snapshots instead of a live stream (Chrome doesn't render tabs that aren't on screen), and cross-origin video can't be read that way. For smooth video, give the shared tab its own window.
- **Native browser UI** isn't part of the page: autofill dropdowns, the native `<select>` popup (the viewer gets its own), permission prompts, and the browser's own right-click menu.
- **Drag-and-drop out of the mirror** (into another app or tab) isn't supported. Drags inside the page and drops into it are.
- **Pages with a `<meta http-equiv="Content-Security-Policy">`** (uncommon) apply that policy to the mirror as well. If it pins resources to the page's own domain, a few of them may not load in the mirror.
- **DevTools-level inspection** of the mirror (network tab, JS globals, service worker list) shows it's a mirror. The DOM and the rendering don't.

## Development

```
extension/   Chrome extension (MV3)
  capture.js     DOM capture + mutation stream (content script, isolated world)
  background.js  session, debugger input, asset fetching, frame linking, pixels
  popup.*        the popup UI
client/
  mirror.js      mirror engine: rebuilds the DOM, forwards input (inlined into the page)
  sw.js          service worker: routes asset requests through your session
server.js      HTTP + WebSocket relay
test/
  e2e.mjs        50 end-to-end checks on a fixture app (fidelity + every input path)
  dnd.mjs        drag-and-drop: in-page drags, pointer drags, files hovering/dropped from outside
  sites.mjs      real-website fidelity: DOM diff + pixel diff, real tab vs mirror
  stress.mjs     mutation flood (60s, or pass seconds); long-lived + late-joining viewers must stay identical
  perf.mjs       CPU cost of sharing on a heavy page (default YouTube)
  quirks.mjs     quirks-mode page fidelity
  host.mjs       demo: share a page from a test browser, e.g. `npm run demo -- https://example.com`
```

```bash
npm install
npm test                # e2e + drag-and-drop, each twice: shared tab in the background, and in its own window
npm run test:sites      # DOM + screenshot comparison on ~10 real sites
```

The tests use Chrome for Testing (installed by Puppeteer), which, unlike regular Chrome, can load unpacked extensions from the command line.

## License

[MIT + No Capture License (MITNC-1.1)](LICENSE). Source-available, not OSI open source.
