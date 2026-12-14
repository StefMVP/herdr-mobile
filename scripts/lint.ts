// Structural performance and mobile-responsiveness checks run by `bun run check`.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const errors: string[] = [];
const fail = (file: string, msg: string) => errors.push(`${file}: ${msg}`);

function read(rel: string): string {
  return readFileSync(join(root, rel), "utf8");
}

function listTs(dir: string): string[] {
  return readdirSync(join(root, dir))
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts"))
    .map((f) => `${dir}/${f}`);
}

/** Extract brace-delimited block starting at the first '{' at or after `from`. */
function extractBlock(src: string, from: number): string {
  const start = src.indexOf("{", from);
  if (start < 0) return "";
  let depth = 0;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return src.slice(start, i + 1);
  }
  return src.slice(start);
}

// 1. Server: no synchronous subprocesses (blocks all WebSockets and HTTP requests on Bun's event loop).
for (const file of listTs("server")) {
  const src = read(file);
  if (/\b(?:Bun\.spawnSync|spawnSync|execFileSync|execSync)\s*\(/.test(src)) {
    fail(file, "avoid synchronous subprocesses in server/; use async Bun.spawn()");
  }
}

// 2. Web touchmove handlers: no layout-reflow reads or innerHTML rewrites on every frame.
for (const file of listTs("web/src")) {
  const src = read(file);
  const re = /addEventListener\(\s*["']touchmove["']\s*,/g;
  for (let m; (m = re.exec(src)); ) {
    const body = extractBlock(src, m.index);
    if (/\b(?:querySelector|getBoundingClientRect|clientHeight|clientWidth|offsetHeight|offsetWidth)\b/.test(body)) {
      // Allow scroll-containment check inside sheet backdrop guard (only runs on non-scrolling sheets).
      if (!body.includes("scrollHeight")) {
        fail(file, "touchmove handler reads layout or queries DOM; cache dimensions on touchstart/resize");
      }
    }
  }
}

// 3. Web row builders: no localStorage reads or JSON.parse inside per-row template functions.
{
  const app = read("web/src/app.ts");
  const reportsView = read("web/src/reports-view.ts");
  for (const [file, src, fn] of [
    ["web/src/app.ts", app, "rowHtml"],
    ["web/src/app.ts", app, "spaceRowHtml"],
    ["web/src/reports-view.ts", reportsView, "groupRow"],
  ] as const) {
    const idx = src.indexOf(`function ${fn}(`);
    if (idx < 0) continue;
    const body = extractBlock(src, idx);
    if (/\b(?:localStorage|JSON\.parse)\b/.test(body)) {
      fail(file, `${fn}() reads localStorage/JSON.parse per row; compute once per draw`);
    }
  }
  // 4. No /api/me fetch waterfall on the client (me arrives on /ws/mux connect).
  if (/fetch\(\s*["'`]\/api\/me["'`]/.test(app)) {
    fail("web/src/app.ts", "do not fetch /api/me on the client; read ME from /ws/mux");
  }
}

// 5. Service Worker + build contract: navigate stays network-first (with bounded fallback), immutable chunks stay cache-first and precached.
{
  const sw = read("web/public/sw.js");
  const navIdx = sw.indexOf("function navigateNetworkFirst(");
  const navBody = navIdx >= 0 ? extractBlock(sw, navIdx) : "";
  const directNav = /mode === ["']navigate["']\)\s*\{\s*e\.respondWith\(fetch\(e\.request\)/.test(sw);
  const helperNav = /mode === ["']navigate["']\)\s*\{\s*e\.respondWith\(navigateNetworkFirst\(e\.request\)\)/.test(sw)
    && /^\{\s*const net = fetch\(req\)/.test(navBody);
  if (!directNav && !helperNav) {
    fail("web/public/sw.js", "navigate requests must stay network-first so phones pick up new builds");
  }
  if (!/chunk-/.test(sw)) {
    fail("web/public/sw.js", "immutable hashed chunks must be served cache-first (no background re-fetch)");
  }
  const build = read("scripts/build.ts");
  if (!/\.\.\.out\.map\(/.test(build)) {
    fail("scripts/build.ts", "SHELL precache must include all built chunks (including lazy xterm chunk)");
  }
}

// 6. Reliable terminal delivery: compose sheet must await submit before clearing draft, and term reconnect must clear attached.
{
  const composeSrc = read("web/src/compose-sheet.ts");
  const composeIdx = composeSrc.indexOf("export function openComposeSheet(");
  const composeBody = composeIdx >= 0 ? extractBlock(composeSrc, composeIdx) : "";
  const submitAt = composeBody.indexOf("await submit(");
  const clearAt = composeBody.indexOf("draft.clear()");
  if (submitAt < 0 || clearAt < 0 || submitAt > clearAt) {
    fail("web/src/compose-sheet.ts", "openComposeSheet() must await submit() before calling draft.clear()");
  }
  const onTextIdx = composeBody.indexOf("const onText =");
  const onTextBody = onTextIdx >= 0 ? extractBlock(composeBody, onTextIdx) : "";
  if (!onTextBody || /\b(?:submit|dispatch|sendBtn\.click)\s*\(/.test(onTextBody)) {
    fail("web/src/compose-sheet.ts", "onText() must append dictation to the draft without auto-submitting; user must click Send");
  }
  const intakeSrc = read("web/src/intake.ts");
  if (!intakeSrc.includes("openComposeSheet(") || intakeSrc.includes("<textarea")) {
    fail("web/src/intake.ts", "Quick Dispatch must reuse openComposeSheet() instead of duplicating compose markup");
  }
  const term = read("web/src/term.ts");
  const recIdx = term.indexOf("onReconnect()");
  const recBody = recIdx >= 0 ? extractBlock(term, recIdx) : "";
  if (!recBody.includes('p.lifecycle = { kind: "detached"')) {
    fail("web/src/term.ts", "onReconnect() must reset p.lifecycle to detached so detached channels cannot silently drop input");
  }
  if (!recBody.includes("captureScroll(") || !term.includes("findRestoredViewportY(")) {
    fail("web/src/term.ts", "terminal reconnect must capture and restore scroll position instead of snapping readers to the bottom");
  }
  const mux = read("web/src/mux.ts");
  if (!mux.includes('sendJson({ t: "pong" })')) {
    fail("web/src/mux.ts", "mux must reply pong to server ping frames so passive terminal reading keeps upstream traffic alive");
  }
}

// 7. Mobile resume durability: WebSocket connect timeout, abortable HTTP fallback, focus/pageshow resume, watchdog recovery, and touch-redraw failsafe.
{
  const mux = read("web/src/mux.ts");
  if (!mux.includes("CONNECT_TIMEOUT_MS") || !mux.includes("pageshow") || !mux.includes('"focus"')) {
    fail("web/src/mux.ts", "mux must guard WebSocket.CONNECTING with a timeout and handle pageshow and focus resume");
  }
  if (!mux.includes("FETCH_TIMEOUT_MS") || !mux.includes("AbortController")) {
    fail("web/src/mux.ts", "refreshState() must bound /api/state fetches with AbortController so a hung mobile fetch cannot lock out recovery");
  }
  if (mux.includes("!ws || ws.readyState !== WebSocket.OPEN) return;")) {
    fail("web/src/mux.ts", "livenessTimer must recover disconnected/null/connecting sockets instead of returning early");
  }
  const app = read("web/src/app.ts");
  if (!app.includes("touchTimer") || !app.includes("pointercancel")) {
    fail("web/src/app.ts", "touch redraw deferral must include a failsafe timer and pointercancel reset");
  }
}

// 8. Smooth compose open: do not resize xterm behind an open sheet, do not pre-warm mic on pointerdown, and do not auto-focus the textarea.
{
  const app = read("web/src/app.ts");
  const composeSrc = read("web/src/compose-sheet.ts");
  const composeIdx = composeSrc.indexOf("export function openComposeSheet(");
  const composeBody = composeIdx >= 0 ? extractBlock(composeSrc, composeIdx) : "";
  if (/\bwarmMic\s*\(/.test(composeBody)) {
    fail("web/src/compose-sheet.ts", "do not call warmMic() in openComposeSheet() (causes iOS open hitch and swallows click after permission prompt)");
  }
  if (/micBtn\.addEventListener\(\s*["']pointerdown["']/.test(composeBody)) {
    fail("web/src/compose-sheet.ts", "do not request mic on pointerdown (permission prompt swallows click and forces a second tap)");
  }
  if (/\n  ta\.focus\(/.test(composeBody)) {
    fail("web/src/compose-sheet.ts", "do not auto-focus textarea on compose open; let the keyboard button or tap open it");
  }
  const term = read("web/src/term.ts");
  const vvIdx = term.indexOf("const onVV =");
  const vvBody = vvIdx >= 0 ? extractBlock(term, vvIdx) : "";
  if (!vvBody.includes("sheetActive()") && !vvBody.includes(".scrim")) {
    fail("web/src/term.ts", "onVV() must skip terminal resize while a .scrim sheet is open");
  }
  const sheetIdx = app.indexOf("function sheet(");
  const sheetBody = sheetIdx >= 0 ? extractBlock(app, sheetIdx) : "";
  const blurIdx = sheetBody.indexOf("active.blur()");
  const removeIdx = sheetBody.indexOf("scrim.remove()");
  if (!sheetBody.includes("reduceSheetViewport(") || !sheetBody.includes("translate3d(") || sheetBody.includes("scrim.style.top =") || blurIdx < 0 || removeIdx < 0 || blurIdx > removeIdx) {
    fail("web/src/app.ts", "sheet() must pin via reduceSheetViewport() + GPU translate3d() (never scrim.style.top) and blur active input before scrim.remove()");
  }
  const renderIdx = app.indexOf("function render(");
  const renderBody = renderIdx >= 0 ? extractBlock(app, renderIdx) : "";
  if (renderBody.includes('.querySelectorAll(".scrim")') || !renderBody.includes("closeActiveSheet()")) {
    fail("web/src/app.ts", "render() must close sheets via closeActiveSheet() instead of raw .scrim removal");
  }
}

// README media: every local image exists and stays small enough to load fast on a phone.
{
  const MAX = 1_000_000;
  const refs = [...read("README.md").matchAll(/(?:src|srcset)="([^"]+)"/g)].map((m) => m[1]).filter((u) => !/^https?:/.test(u));
  if (!refs.length) fail("README.md", "no local images found; the media check is not running");
  for (const ref of new Set(refs)) {
    const f = join(root, ref);
    if (!existsSync(f)) fail("README.md", `missing image ${ref}`);
    else if (statSync(f).size > MAX) fail(ref, `is ${statSync(f).size} bytes; keep README media under ${MAX}`);
  }
}

// The unit takes PATH from the user manager (environment.d). Its own PATH hid mise tools such as agy.
if (/^Environment=PATH=/m.test(read("scripts/herdr-mobile.service"))) {
  fail("scripts/herdr-mobile.service", "remove Environment=PATH=; the user manager PATH (environment.d) must reach agent discovery");
}

// A restarted core numbers channels from the start again: Core must clear every per-session
// Map/Set when a session ends, or stale entries hit new streams (stale CLOSE frames did this).
{
  const src = read("server/core.ts");
  const KEEP = new Set(["terminals", "listeners"]); // replaced in ready() / kept for the process life
  const runBody = extractBlock(src, src.indexOf("async run()"));
  for (const [, name] of src.matchAll(/^\s+(?:private\s+)?(\w+)\s*=\s*new (?:Map|Set)\b/gm)) {
    if (!KEEP.has(name) && !runBody.includes(`this.${name}.clear()`)) {
      fail("server/core.ts", `run() must call this.${name}.clear() when a session ends (or add it to KEEP in scripts/lint.ts with a reason)`);
    }
  }
}

// 13. Settings view must mount once and never wipe main.innerHTML on WebSocket state updates (causes lost taps on iOS),
// and page headers must clear --sat (iOS safe-area-inset-top) while bottom dock stays non-floating flex footer.
{
  const settingsSrc = read("web/src/settings.ts");
  const syncIdx = settingsSrc.indexOf("const syncStatus =");
  const syncBody = syncIdx >= 0 ? extractBlock(settingsSrc, syncIdx) : "";
  if (syncBody.includes("innerHTML")) {
    fail("web/src/settings.ts", "syncStatus() must not rewrite innerHTML on live state ticks (destroys buttons mid-tap on iOS)");
  }
  const css = read("web/src/styles.css");
  if (!css.includes("--top: env(safe-area-inset-top")) {
    fail("web/src/styles.css", "styles.css must define --top from env(safe-area-inset-top, 0px) for iOS safe-area clearance");
  }
  const dockIdx = css.indexOf(".dock {");
  const dockBody = dockIdx >= 0 ? extractBlock(css, dockIdx) : "";
  if (dockBody.includes("position: fixed")) {
    fail("web/src/styles.css", ".dock must be a flex footer child rather than position: fixed floating over scrollable content");
  }
  // 14. iOS Safari auto-zooms on focus if any input/textarea font-size is below 16px.
  for (const sel of [".search input {", ".rd-in {", ".compose textarea {", ".set textarea {"]) {
    const idx = css.indexOf(sel);
    if (idx < 0) continue;
    const body = extractBlock(css, idx);
    const m = body.match(/font-size:\s*(\d+(?:\.\d+)?)px/);
    if (!m || Number(m[1]) < 16) {
      fail("web/src/styles.css", `${sel} must use font-size >= 16px to prevent iOS Safari zoom-on-focus`);
    }
  }
  // 15. Clean Reader AG-style invariants: fixed-height 1-line bottom status dock (0px shift),
  // screen-first initial load (lines=0), incremental block patching (no full bodyEl.innerHTML wipe),
  // and zero Turn-N prose folding.
  const liveHeadIdx = css.indexOf(".rd-live-head {");
  const liveHeadBody = liveHeadIdx >= 0 ? extractBlock(css, liveHeadIdx) : "";
  if (!liveHeadBody.includes("white-space: nowrap") || !css.includes(".rd-bg-pill")) {
    fail("web/src/styles.css", "Clean Reader live status bar must stay strictly 1-line (.rd-live-head nowrap + .rd-bg-pill)");
  }
  const statusDockIdx = css.indexOf(".rd-status-dock {");
  const statusDockBody = statusDockIdx >= 0 ? extractBlock(css, statusDockIdx) : "";
  if (!statusDockBody.includes("height:") || !statusDockBody.includes("max-height:")) {
    fail("web/src/styles.css", "Clean Reader .rd-status-dock must have fixed height + max-height so bottom status never shifts viewport");
  }
  const drawerIdx = css.indexOf(".rd-drawer {");
  const drawerBody = drawerIdx >= 0 ? extractBlock(css, drawerIdx) : "";
  if (!drawerBody.includes("position: absolute")) {
    fail("web/src/styles.css", "Clean Reader .rd-drawer must be position: absolute (out of flex flow) so steps/queued never resize .rd-scroll");
  }
  const readerSrc = read("web/src/reader.ts");
  if (/▸\s*Turn\s+/i.test(readerSrc)) {
    fail("web/src/reader.ts", "Clean Reader must never fold assistant prose replies behind Turn N headers");
  }
  if (/bodyEl\.innerHTML\s*=/.test(readerSrc)) {
    fail("web/src/reader.ts", "Clean Reader must patch blocks incrementally via planBlockPatch() instead of wiping bodyEl.innerHTML");
  }
  const readerHistorySrc = read("shared/reader-history.ts");
  if (!/READER_HISTORY_STEPS\s*=\s*\[\s*0\b/.test(readerHistorySrc)) {
    fail("shared/reader-history.ts", "Clean Reader initial load must start at lines=0 (screen-first) and lazy-load deeper history on scroll-up");
  }
  // 16. Clean Reader multi-line input, inline image attachments, and terminal keys tray invariants.
  if (!readerSrc.includes('<textarea class="rd-in" id="rd-in"')) {
    fail("web/src/reader.ts", "Clean Reader input #rd-in must be a multi-line <textarea>, not a single-line <input>");
  }
  if (!readerSrc.includes('id="rd-file"') || !readerSrc.includes('id="rd-keys-tray"') || !readerSrc.includes('id="rd-keys-btn"')) {
    fail("web/src/reader.ts", "Clean Reader must include inline photo picker (#rd-file) and toggleable terminal keys bar (#rd-keys-btn / #rd-keys-tray)");
  }
  const submitIdx = readerSrc.indexOf("async function submitReply()");
  const submitBody = submitIdx >= 0 ? extractBlock(readerSrc, submitIdx) : "";
  const postSendAt = submitBody.indexOf('await post("send"');
  const removeDraftAt = submitBody.indexOf("localStorage.removeItem(draftKey)");
  if (postSendAt < 0 || removeDraftAt < 0 || postSendAt > removeDraftAt) {
    fail("web/src/reader.ts", "Clean Reader submitReply() must await post('send') before clearing localStorage draft");
  }
}

if (errors.length) {
  console.error("Structural lint failed:\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}
console.log("lint ok (19 structural checks passed)");
