import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { type State, type T, type Space, type Node, type Kind, AGENTS, inbox, kindOf, disconnectedState, counts, activeInSpace, spaceTerminals, isUnattachedChild, ago, placeOf, homeLink, findTerm as findTermIn, linkPattern, rowTitle, terminalsIn, leadOf, type Bot, userSpaces, userTerminals, matchFolders, type FolderList } from "./model.ts";
import { startMux, reconnectMux, muxStats, type MeInfo } from "./mux.ts";

// ---------- helpers ----------
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as E | null;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plain = (s: string | null | undefined) => (s ?? "").replace(/\*\*|__|`/g, "").replace(/^#+\s*/, "");
const app = document.getElementById("app")!;
const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
const KIND_LABEL: Record<Kind, string> = { needs: "Needs you", done: "Done", working: "Working", idle: "Idle" };
const I = {
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 13h5l1.5 2.5h5L16 13h5"/><path d="M5.2 5.6A2 2 0 0 1 7 4.5h10a2 2 0 0 1 1.8 1.1L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z"/></svg>',
  spaces: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/></svg>',
  reports: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.6-3.6"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M15 18l-6-6 6-6"/></svg>',
  open: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 14 20 4M20 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h5"/></svg>',
  kbd: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="2.5" y="6" width="19" height="12" rx="2.5"/><path d="M6 10h.01M9 10h.01M12 10h.01M15 10h.01M18 10h.01M6 13h.01M18 13h.01M9 14.5h6"/></svg>',
  pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-6"/><path d="M18.4 2.6a2 2 0 0 1 2.8 2.8L12 14.6 8 16l1.4-4z"/></svg>',
  move: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l3 3.5h-2V11h5.5V9L22 12l-3.5 3v-2H13v5.5h2L12 22l-3-3.5h2V13H5.5v2L2 12l3.5-3v2H11V5.5H9z"/></svg>',
  spin: '<svg class="spin" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3v3"/><path d="M18.4 5.6l-2.1 2.1" opacity=".9"/><path d="M21 12h-3" opacity=".8"/><path d="M18.4 18.4l-2.1-2.1" opacity=".7"/><path d="M12 21v-3" opacity=".6"/><path d="M5.6 18.4l2.1-2.1" opacity=".5"/><path d="M3 12h3" opacity=".4"/><path d="M5.6 5.6l2.1 2.1" opacity=".3"/></svg>',
  panes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M12 4v16M12 12h9"/></svg>',
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  branch: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="7" r="2"/><path d="M6 7v10M18 9c0 5-6 4-12 8"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
  bot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 4v4M9 13h.01M15 13h.01M9.5 17h5"/></svg>',
  retry: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>',
  text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h10"/></svg>',
  desktop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>',
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6a1 1 0 0 1 1-1 1.5 1.5 0 0 0 0-3H8a1.5 1.5 0 0 0 0 3 1 1 0 0 1 1 1z"/></svg>',
  unread: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><rect x="9" y="9" width="6" height="6" rx="1" fill="currentColor" stroke="none"/></svg>',
  xcircle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/></svg>',
  photo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2.5"/><circle cx="8.5" cy="10" r="1.5"/><path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L7 18"/></svg>',
};
/** Like the Herdr desktop sidebar: green with the number of agents at work, gray at 0. */
const badge = (n: number) => `<span class="wk ${n ? "on" : ""}">${n}</span>`;

async function post(action: string, body: unknown) {
  const r = await fetch(`/api/${action}`, { method: "POST", headers: { "content-type": "application/json", "x-hm": "1" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}
function toast(text: string) {
  document.querySelectorAll(".toast").forEach((e) => e.remove());
  const el = document.createElement("div");
  el.className = "toast"; el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 1800);
}

// ---------- settings ----------
type Settings = { theme: "dark" | "light" | "system"; font: number; wide: boolean; banners: boolean; inbox: "leads" | "all" };
const DEFAULTS: Settings = { theme: "dark", font: 13, wide: false, banners: true, inbox: "leads" };
function settings(): Settings { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("hm.settings") ?? "{}") }; } catch { return DEFAULTS; } }
function save(p: Partial<Settings>) { localStorage.setItem("hm.settings", JSON.stringify({ ...settings(), ...p })); applyTheme(); }
function themeName(): "dark" | "light" {
  const t = settings().theme;
  return t === "system" ? (matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark") : t;
}
function applyTheme() {
  const t = themeName();
  document.documentElement.dataset.theme = t;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", t === "dark" ? "#111113" : "#f2f2f7");
}
applyTheme();
matchMedia("(prefers-color-scheme: light)").addEventListener("change", applyTheme);

// ---------- this server: home folder for links, optional tools (hydrated from cache, updated over mux) ----------
const DEFAULT_ME: MeInfo = { home: null, links: [], features: { app: false, dictate: false, botRead: false } };
function loadCached<X>(key: string, fallback: X): X {
  try { const raw = localStorage.getItem(key); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; } catch { return fallback; }
}
let ME: MeInfo = loadCached("hm.me", DEFAULT_ME);
const meListeners = new Set<() => void>();

// ---------- live state (hydrated synchronously from localStorage for 0 ms first paint) ----------
let S: State = loadCached<State>("hm.state", { up: false, core: null, at: 0, spaces: [], terminals: [] });
const listeners = new Set<() => void>();
let prevKinds = new Map<string, Kind>();
let first = true;
let stateSaveTimer = 0;
function persistState(s: State) {
  // Never overwrite a populated cache with a disconnected or transiently empty snapshot.
  if (!s.up) return;
  clearTimeout(stateSaveTimer);
  stateSaveTimer = window.setTimeout(() => { try { localStorage.setItem("hm.state", JSON.stringify(s)); } catch {} }, 400);
}
const findTerm = (key: string) => findTermIn(S, key);
// A redraw during a touch removes the touched row, so its touchend is lost and a tap becomes a hold.
// While a finger is down, keep the state and draw when the finger lifts.
// iOS system gestures can swallow touchend/touchcancel, so clear touching on blur/hide/pointercancel and a failsafe timer.
let touching = false, pending = false, touchTimer = 0;
function redraw() { if (touching) { pending = true; return; } pending = false; for (const fn of listeners) fn(); }
const lift = () => {
  if (touchTimer) { clearTimeout(touchTimer); touchTimer = 0; }
  if (!touching) return;
  touching = false;
  if (pending) setTimeout(redraw, 0);
};
document.addEventListener("touchstart", () => {
  touching = true;
  clearTimeout(touchTimer);
  touchTimer = window.setTimeout(lift, 1500);
}, { passive: true, capture: true });
document.addEventListener("touchend", lift, { passive: true, capture: true });
document.addEventListener("touchcancel", lift, { passive: true, capture: true });
document.addEventListener("pointercancel", lift, { passive: true, capture: true });
window.addEventListener("blur", lift);
document.addEventListener("visibilitychange", () => { if (document.visibilityState !== "visible") lift(); });
document.addEventListener("click", (e) => {
  if (!(e.target as Element).closest("[data-retry]")) return;
  toast("Reconnecting…");
  reconnectMux();
});
const emptyRetry = (msg: string) => `<div class="empty">${esc(msg)}<div><button class="retry-btn" data-retry>Refresh</button></div></div>`;

function connect() {
  startMux({
    onMe(nextMe) {
      ME = { ...DEFAULT_ME, ...nextMe };
      try { localStorage.setItem("hm.me", JSON.stringify(ME)); } catch {}
      for (const fn of meListeners) fn();
    },
    onState(next) {
      notice(next);
      S = next;
      persistState(next);
      const c = counts(S, userTerminals(S));
      (navigator as any).setAppBadge?.(c.needs + c.done + unreadBots().length)?.catch?.(() => {});
      redraw();
    },
    onDisconnect() {
      S = disconnectedState(S);
      for (const fn of listeners) fn();
    },
  });
}
const unreadBots = (s = S) => (s.bots ?? []).filter((b) => b.unread);
function notice(next: State) {
  const kinds = new Map(next.terminals.map((t) => [t.a, kindOf(t)] as const));
  if (!first && settings().banners) {
    const was = new Set(unreadBots().map((b) => b.name));
    for (const b of unreadBots(next)) if (!was.has(b.name)) botBanner(b);
    for (const t of userTerminals(next)) {
      const k = kinds.get(t.a)!;
      if (t.st == null || prevKinds.get(t.a) === k || (k !== "needs" && k !== "done")) continue;
      if (route().name === "term" && findTerm(route().arg)?.a === t.a) continue;
      banner(next, t, k);
    }
  }
  prevKinds = kinds; first = false;
}
function banner(s: State, t: T, k: Kind) {
  document.querySelectorAll(".banner").forEach((e) => e.remove());
  const { project, task } = rowTitle(s, t);
  const el = document.createElement("button");
  el.className = "banner";
  el.innerHTML = `<div class="rb"><div class="l1"><b>${esc(project)}</b><span>${k === "needs" ? "needs you" : "is done"}</span></div><small>${esc(task)}</small></div>`;
  el.onclick = () => { el.remove(); go(`/t/${t.a}`); };
  document.body.append(el);
  setTimeout(() => el.remove(), 5000);
}

function botBanner(b: Bot) {
  document.querySelectorAll(".banner").forEach((e) => e.remove());
  const el = document.createElement("button");
  el.className = "banner";
  el.innerHTML = `<div class="rb"><div class="l1"><b>${esc(b.name)}</b><span>bot</span></div><small>${esc(b.summary)}</small></div>`;
  el.onclick = () => { el.remove(); go("/bots"); };
  document.body.append(el);
  setTimeout(() => el.remove(), 5000);
}

// ---------- router ----------
type Route = { name: string; arg: string; q: URLSearchParams };
function route(): Route {
  const p = location.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const q = new URLSearchParams(location.search);
  if (p[0] === "t" && p[1]) return { name: "term", arg: p.slice(1).join("/"), q };
  if (p[0] === "spaces" && p[1]) return { name: "space", arg: p[1], q };
  if (p[0] === "spaces") return { name: "spaces", arg: "", q };
  if (p[0] === "bots") return { name: "bots", arg: "", q };
  if (p[0] === "reports" && p[1] === "g") return { name: "group", arg: q.get("k") ?? "", q };
  if (p[0] === "reports") return { name: "reports", arg: "", q };
  if (p[0] === "view") return { name: "view", arg: "", q };
  if (p[0] === "settings") return { name: "settings", arg: "", q };
  return { name: "inbox", arg: "", q };
}
function go(path: string, replace = false) {
  if (replace) history.replaceState({ n: 1 }, "", path); else history.pushState({ n: 1 }, "", path);
  render();
}
function back(fallback: string) { if (history.state?.n) history.back(); else go(fallback, true); }
window.addEventListener("popstate", () => render());
document.addEventListener("click", (e) => {
  const a = (e.target as Element).closest("a[href]") as HTMLAnchorElement | null;
  if (!a || a.target || a.origin !== location.origin || a.pathname.startsWith("/f/")) return;
  e.preventDefault();
  go(a.pathname + a.search);
});

let teardown: (() => void) | null = null;
let current = "";
function render() {
  const r = route();
  const key = `${r.name}:${r.arg}`;
  if (key === current) { for (const fn of listeners) fn(); return; }
  teardown?.(); teardown = null; current = key;
  listeners.clear();
  document.querySelectorAll(".scrim").forEach((e) => e.remove());
  teardown = (VIEWS[r.name] ?? VIEWS.inbox)(r) ?? null;
}
const VIEWS: Record<string, (r: Route) => (() => void) | void> = {
  inbox: viewInbox, spaces: viewSpaces, bots: viewBots, space: viewSpace, term: viewTerm, reports: viewReports, group: viewGroup, view: viewFile, settings: viewSettings,
};

// ---------- chrome ----------
function page(tab: "inbox" | "spaces" | "bots" | "reports" | "", title: string, sub = "", leftBack = "") {
  app.innerHTML = `<div class="page" id="pg">
    <div class="bar">${leftBack ? `<button class="round left" id="bk" aria-label="Back">${I.back}</button>` : ""}
      ${tab === "inbox" || tab === "spaces" ? `<button class="round" id="plus" aria-label="New space">${I.plus}</button>` : ""}
      ${tab ? `<a class="round" href="/settings" aria-label="Settings">${I.gear}</a>` : ""}</div>
    <h1 class="big" id="bigt">${esc(title)}${sub ? `<small>${esc(sub)}</small>` : ""}</h1>
    <div id="main"></div></div>
    ${tab ? `<nav class="tabs">
      <a href="/inbox" class="${tab === "inbox" ? "on" : ""}">${I.inbox}Inbox<span id="ib"></span></a>
      <a href="/spaces" class="${tab === "spaces" ? "on" : ""}">${I.spaces}Spaces</a>
      <a href="/bots" id="bt" class="${tab === "bots" ? "on" : ""}" hidden>${I.bot}Bots<span id="bb"></span></a>
      <a href="/reports" class="${tab === "reports" ? "on" : ""}">${I.reports}Reports</a></nav>` : ""}`;
  $("#plus")?.addEventListener("click", newSpaceSheet);
  if (leftBack) $("#bk")!.onclick = () => back(leftBack);
  const badge = () => {
    const c = counts(S, userTerminals(S)), n = unreadBots().length;
    const el = $("#ib"); if (el) el.innerHTML = c.needs ? `<span class="badge">${c.needs}</span>` : "";
    const bt = $("#bt"); if (bt) bt.hidden = !S.bots?.length && tab !== "bots";
    const bb = $("#bb"); if (bb) bb.innerHTML = n ? `<span class="badge">${n}</span>` : "";
  };
  badge(); listeners.add(badge);
  return $("#main")!;
}
function sheet(html: string, onClose?: () => void, cls = "") {
  const scrim = document.createElement("div");
  scrim.className = "scrim";
  scrim.innerHTML = `<div class="sheet${cls ? ` ${cls}` : ""}"><div class="grab"></div>${html}</div>`;
  const el = scrim.querySelector(".sheet") as HTMLElement;
  // Pin the sheet to visualViewport so iOS keyboards and rubber-band scrolling never slide it off screen.
  const vv = window.visualViewport;
  const pin = () => {
    if (!vv) return;
    scrim.style.height = `${vv.height}px`;
    scrim.style.transform = vv.offsetTop ? `translateY(${vv.offsetTop}px)` : "";
  };
  pin();
  vv?.addEventListener("resize", pin);
  vv?.addEventListener("scroll", pin);
  // Block touchmove on the backdrop and non-scrollable sheet regions so iOS cannot drag the sheet off screen.
  scrim.addEventListener("touchmove", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target === scrim) { e.preventDefault(); return; }
    const scrollable = target.closest("textarea, .scroll") as HTMLElement | null;
    if (scrollable && scrollable.scrollHeight > scrollable.clientHeight) return;
    if (el.scrollHeight <= el.clientHeight) e.preventDefault();
  }, { passive: false });
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    vv?.removeEventListener("resize", pin);
    vv?.removeEventListener("scroll", pin);
    scrim.remove();
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
    onClose?.();
  };
  scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
  document.body.append(scrim);
  return { el, close };
}

// ---------- + : pick a folder and start an agent in a new space ----------
function recentSpaces(): Space[] {
  const last = (sp: Space) => Math.max(0, ...spaceTerminals(S, sp).map((t) => t.changed));
  return [...userSpaces(S)].sort((a, b) => last(b) - last(a));
}
/** Pick a folder or enter a path, then pick the agent. */
let foldersCache: FolderList | null = (() => {
  try { const raw = localStorage.getItem("hm.folders"); return raw ? JSON.parse(raw) as FolderList : null; } catch { return null; }
})();
function newSpaceSheet() {
  if (!ME.features.app) return toast("New space needs the Herdr app on the server.");
  const { el, close } = sheet(`<h2>New space</h2><label class="search">${I.search}<input id="fq" type="search" aria-label="Search folders" placeholder="Search folders or enter a path" autocomplete="off" enterkeyhint="next"></label>
    <button class="btn wide" id="fnext" data-f="~">Next in ~</button>
    <div class="label" id="folder-label">Recent folders</div><div id="fl" class="group scroll"><div class="empty">Loading…</div></div>`);
  const next = $("#fnext", el)!;
  const results = $("#fl", el)!;
  let list: FolderList | null = foldersCache;
  let lastFoldersJson = list ? JSON.stringify(list) : "";
  const draw = (q: string) => {
    const typedPath = q === "~" || q.startsWith("~/") || q.startsWith("/");
    const hits = list ? matchFolders(list, q).slice(0, 40) : [];
    const path = typedPath ? q : q ? hits[0]?.path : "~";
    next.hidden = !path;
    next.dataset.f = path ?? "";
    next.textContent = path ? `Next in ${home(path)}` : "";
    if (!list) return;
    $("#folder-label", el)!.textContent = q ? "Search results" : list.recent.length ? "Recent folders" : "Project folders";
    results.innerHTML = hits.map((f) => `<button class="act" data-f="${esc(f.path)}"><span class="grow">${esc(f.name)}<small>${esc(home(f.path))}</small></span></button>`).join("") || `<div class="empty">${q ? "No matching folders." : "No folders found."}</div>`;
  };
  const fq = $("#fq", el) as HTMLInputElement;
  if (list) draw("");
  fetch("/api/folders").then((r) => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }).then((l: FolderList) => {
    const nextJson = JSON.stringify(l);
    foldersCache = l;
    try { localStorage.setItem("hm.folders", nextJson); } catch {}
    list = l;
    if (el.isConnected && nextJson !== lastFoldersJson) {
      lastFoldersJson = nextJson;
      draw(fq.value.trim());
    }
  }).catch(() => { if (!list && el.isConnected) results.innerHTML = `<div class="empty">Could not load folders.</div>`; });
  fq.oninput = () => draw(fq.value.trim());
  fq.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); next.click(); } };
  el.addEventListener("click", (e) => {
    const f = ((e.target as HTMLElement).closest("[data-f]") as HTMLElement | null)?.dataset.f;
    if (!f) return;
    close();
    const name = f === "~" ? "home folder" : f.split("/").pop()!;
    const agentChoices = ME.agents?.length ? ME.agents : AGENTS;
    const s2 = sheet(`<h2>Start in ${esc(name)}</h2><div class="group">${agentChoices.map((a) => `<button class="act" data-agent="${a.cmd || "shell"}"><span class="grow">${a.label}<small>${esc(a.cmd || "login shell")} · ${esc(home(f))}</small></span></button>`).join("")}</div>`);
    s2.el.addEventListener("click", async (ev) => {
      const agent = ((ev.target as HTMLElement).closest("[data-agent]") as HTMLElement | null)?.dataset.agent;
      if (!agent) return;
      s2.close();
      toast("Making the space…");
      try { const r = await post("space/new", { folder: f, agent }); go(r.terminal ? `/t/${r.terminal}` : `/spaces/${r.space}`); }
      catch (err) { toast(`Could not make the space: ${(err as Error).message}`); }
    });
  });
}
function newSheet(spaceId: string) {
  const sp = S.spaces.find((s) => s.id === spaceId);
  if (!sp) return;
  const agentChoices = ME.agents?.length ? ME.agents : AGENTS;
  const { el, close } = sheet(`<h2>New in ${esc(sp.name)}</h2><div class="group">${agentChoices.map((a) => `<button class="act" data-cmd="${esc(a.cmd)}"><span class="grow">${a.label}<small>${esc(a.cmd || "login shell")} · ${esc(home(sp.folder))}</small></span></button>`).join("")}</div>`);
  el.addEventListener("click", async (e) => {
    const b = (e.target as HTMLElement).closest("[data-cmd]") as HTMLElement | null;
    if (!b) return;
    close();
    try { const r = await post("run", { space: sp.id, command: b.dataset.cmd, ...phoneSize() }); go(`/t/${r.address}`); }
    catch (err) { toast(`Could not start: ${(err as Error).message}`); }
  });
}

// ---------- inbox ----------
const leadSet = () => new Set(S.spaces.map((sp) => leadOf(S, sp)?.a).filter(Boolean) as string[]);
function rowHtml(t: T, kind: Kind, kids: T[] = [], opt: { lead?: boolean } = {}) {
  const { project, task } = rowTitle(S, t);
  const mark = kind === "needs" ? `<span class="pill">Needs you</span>` : kind === "done" ? `<span class="blue"></span>` : kind === "working" ? I.spin : "";
  return `<div class="sw" data-a="${esc(t.a)}"><div class="swbg"></div><div class="row ${kind === "idle" ? "read" : ""}">${badge([t, ...kids].reduce((active, agent) => active + (agent.active ?? 0), 0))}
    <div class="rb"><div class="l1"><b>${t.pin ? '<span class="pinmark">●</span>' : ""}${esc(project)}</b>${opt.lead ? '<i class="tag">Lead</i>' : ""}<span>${esc(task)}</span></div>
    <div class="l2">${esc(t.app ?? "shell")} · ${esc(S.core ?? "")}</div></div>
    <div class="end">${mark}<span>${ago(t.changed)}</span></div></div></div>`;
}
function viewInbox() {
  const main = page("inbox", "Inbox");
  let q = sessionStorage.getItem("q") ?? "";
  let mode = settings().inbox;
  main.innerHTML = `<label class="search ${q ? "" : "hide"}" id="sl">${I.search}<input id="q" type="search" placeholder="Jump to a terminal…" autocomplete="off" value="${esc(q)}"></label>
    <div class="seg full" id="mode"><button data-v="leads" class="${mode === "leads" ? "on" : ""}">Leads</button><button data-v="all" class="${mode === "all" ? "on" : ""}">All agents</button></div><div id="rows"></div>`;
  const rows = $("#rows", main)!;
  let drawn = "";
  $("#mode", main)!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-v]") as HTMLElement | null;
    if (!b) return;
    mode = b.dataset.v as "leads" | "all"; save({ inbox: mode });
    main.querySelectorAll("#mode button").forEach((c) => c.classList.toggle("on", c === b));
    draw();
  });
  const draw = () => {
    const items = inbox(S, q, mode);
    const leads = leadSet();
    if (!items.length) { drawn = ""; rows.innerHTML = q ? `<div class="empty">No match.</div>` : emptyRetry(S.up ? "No agents report status yet." : "Connecting to the server…"); return; }
    let html = "", sec = "";
    for (const { t, kind, kids } of items) {
      const s = t.pin ? "Pinned" : KIND_LABEL[kind];
      if (s !== sec) { html += `${sec ? "</div>" : ""}<div class="label">${s}</div><div class="group">`; sec = s; }
      html += mode === "leads" ? rowHtml(t, kind, kids) : rowHtml(t, kind, kids, { lead: leads.has(t.a) });
    }
    html += "</div>";
    if (html !== drawn) rows.innerHTML = drawn = html;
  };
  draw(); listeners.add(draw);
  $("#q", main)!.addEventListener("input", (e) => { q = (e.target as HTMLInputElement).value; sessionStorage.setItem("q", q); draw(); });
  // Search hides behind a button to save space; an empty search closes when it loses focus.
  $("#plus")!.insertAdjacentHTML("beforebegin", `<button class="round" id="sb" aria-label="Search">${I.search}</button>`);
  const sl = $("#sl", main)!, qi = $("#q", main) as HTMLInputElement;
  $("#sb")!.onclick = () => {
    if (sl.classList.contains("hide")) { sl.classList.remove("hide"); qi.focus(); return; }
    qi.value = ""; q = ""; sessionStorage.removeItem("q"); sl.classList.add("hide"); draw();
  };
  qi.addEventListener("blur", () => { if (!qi.value) sl.classList.add("hide"); });
  bindRows(rows);
}

/** Tap opens; swipe right toggles read; swipe left sends Esc; hold for actions. */
function bindRows(root: HTMLElement) {
  let sx = 0, sy = 0, dx = 0, w: HTMLElement | null = null, rowEl: HTMLElement | null = null, bgEl: HTMLElement | null = null;
  let lock: "x" | "y" | null = null, bgDir: -1 | 0 | 1 = 0, readLabel = "Unread", timer = 0, held = false;
  root.addEventListener("touchstart", (e) => {
    w = (e.target as HTMLElement).closest(".sw");
    if (!w) return;
    rowEl = w.querySelector(".row") as HTMLElement | null;
    bgEl = w.querySelector(".swbg") as HTMLElement | null;
    const t = findTerm(w.dataset.a!);
    readLabel = t && kindOf(t) === "done" ? "Read" : "Unread";
    sx = e.touches[0].clientX; sy = e.touches[0].clientY; dx = 0; lock = null; bgDir = 0; held = false;
    clearTimeout(timer);
    timer = window.setTimeout(() => { if (w && !lock) { held = true; actions(w.dataset.a!); } }, 500);
  }, { passive: true });
  root.addEventListener("touchmove", (e) => {
    if (!w || !rowEl) return;
    const x = e.touches[0].clientX - sx, y = e.touches[0].clientY - sy;
    if (!lock && (Math.abs(x) > 8 || Math.abs(y) > 8)) { lock = Math.abs(x) > Math.abs(y) ? "x" : "y"; clearTimeout(timer); if (lock === "x") w.classList.add("drag"); }
    if (lock !== "x") return;
    e.preventDefault();
    dx = Math.max(-130, Math.min(130, x));
    rowEl.style.transform = `translate3d(${dx}px,0,0)`;
    const dir: -1 | 1 = dx > 0 ? 1 : -1;
    if (bgEl && dir !== bgDir) {
      bgDir = dir;
      bgEl.style.background = dir > 0 ? "var(--done)" : "var(--red)";
      bgEl.innerHTML = dir > 0 ? `<span>${readLabel}</span><span></span>` : `<span></span><span>Esc</span>`;
    }
  }, { passive: false });
  root.addEventListener("touchcancel", () => {
    clearTimeout(timer);
    if (w) { w.classList.remove("drag"); if (rowEl) rowEl.style.transform = ""; }
    w = rowEl = bgEl = null;
  });
  root.addEventListener("touchend", async (e) => {
    clearTimeout(timer);
    if (!w) return;
    if (held) e.preventDefault(); // no click after a hold, so the click does not close the actions sheet
    const el = w, rEl = rowEl; w = rowEl = bgEl = null;
    el.classList.remove("drag");
    if (rEl) rEl.style.transform = "";
    const t = findTerm(el.dataset.a!);
    if (!t) return;
    if (lock === "x" && dx > 70) await toggleRead(t);
    else if (lock === "x" && dx < -70) post("keys", { terminal: t.a, keys: ["esc"] }).then(() => toast("Esc sent"), (e) => toast(e.message));
    else if (!lock && !held) go(`/t/${t.a}`);
  });
  root.addEventListener("click", (e) => {
    if ("ontouchstart" in window) return;
    const el = (e.target as HTMLElement).closest(".sw") as HTMLElement | null;
    if (el) go(`/t/${el.dataset.a}`);
  });
}
function mutateTerm(addr: string, fn: (t: T) => void) {
  const t = findTerm(addr);
  if (!t) return;
  fn(t);
  persistState(S);
  for (const l of listeners) l();
}
async function toggleRead(t: T) {
  const k = kindOf(t);
  if (k !== "done" && k !== "needs" && t.turn === 0) return toast("Nothing finished yet");
  const prevSeen = t.seen;
  const seen = k === "done" || k === "needs" ? t.turn : t.turn - 1;
  mutateTerm(t.a, (x) => { x.seen = seen; });
  await post("label", { terminal: t.a, labels: { "herdr.seen": String(seen) } }).catch((e) => {
    mutateTerm(t.a, (x) => { x.seen = prevSeen; });
    toast(e.message);
  });
}
function actions(addr: string) {
  const t = findTerm(addr);
  if (!t) return;
  const { project, task } = rowTitle(S, t);
  const sp = placeOf(S, t).space;
  const canManageSpace = !!sp && ME.features.app;
  const multiTermSpace = !!sp && spaceTerminals(S, sp).length > 1;
  const showGoSpace = !!sp && route().name !== "space";
  const unattached = !!sp && isUnattachedChild(S, t);
  const { el, close } = sheet(`<h2>${esc(project)} <span style="color:var(--mut);font-weight:500">${esc(task)}</span></h2><div class="group">
    <button class="act" data-x="pin">${t.pin ? "Unpin" : "Pin"}</button>
    ${unattached ? `<button class="act" data-x="attach">Attach as tab in ${esc(sp!.name)}</button>` : ""}
    ${canManageSpace ? `<button class="act" data-x="rename">Rename space</button>` : ""}
    ${showGoSpace ? `<button class="act" data-x="space">Go to ${esc(sp!.name)}</button>` : ""}</div>
    <div class="group" style="margin-top:12px"><button class="act red" data-x="interrupt">Interrupt</button>${!canManageSpace || multiTermSpace ? `<button class="act red" data-x="close">Close terminal</button>` : ""}${canManageSpace ? `<button class="act red" data-x="closespace">Close space</button>` : ""}</div>`);
  el.addEventListener("click", async (e) => {
    const x = ((e.target as HTMLElement).closest("[data-x]") as HTMLElement | null)?.dataset.x;
    if (!x) return;
    close();
    try {
      if (x === "pin") {
        const nextPin = !t.pin;
        mutateTerm(t.a, (it) => { it.pin = nextPin; });
        await post("label", { terminal: t.a, labels: { "herdr.pinned": nextPin ? "1" : "" } }).catch((err) => {
          mutateTerm(t.a, (it) => { it.pin = !nextPin; });
          throw err;
        });
      }
      if (x === "attach" && sp) { await post("attach", { terminal: t.a, space: sp.id, name: t.name || task }); toast(`Attached to ${sp.name}`); }
      if (x === "rename" && sp) renameSpaceFlow(sp.id);
      if (x === "interrupt") { await post("interrupt", { terminal: t.a }); toast("Interrupted"); }
      if (x === "space" && sp) go(`/spaces/${sp.id}`);
      if (x === "close") closeTerminalFlow(t.a);
      if (x === "closespace" && sp) closeSpaceFlow(sp.id);
    } catch (err) { toast((err as Error).message); }
  });
}
function spaceActions(id: string) {
  const sp = S.spaces.find((x) => x.id === id);
  if (!sp || !ME.features.app) return;
  const { el, close } = sheet(`<h2>${esc(sp.name)}</h2><div class="group">
    <button class="act" data-x="rename">Rename space</button></div>
    <div class="group" style="margin-top:12px"><button class="act red" data-x="closespace">Close space</button></div>`);
  el.addEventListener("click", (e) => {
    const x = ((e.target as HTMLElement).closest("[data-x]") as HTMLElement | null)?.dataset.x;
    if (!x) return;
    close();
    if (x === "rename") renameSpaceFlow(sp.id);
    if (x === "closespace") closeSpaceFlow(sp.id);
  });
}
function renameSpaceFlow(id: string) {
  const sp = S.spaces.find((x) => x.id === id);
  if (!sp) return;
  const { el, close } = sheet(`<h2>Rename space</h2>
    <label class="search"><input id="rn" type="text" aria-label="Space name" placeholder="Space name" autocomplete="off" maxlength="60" value="${esc(sp.name)}"></label>
    <div class="crow"><button class="btn ghost ctool" id="rcancel">Cancel</button><button class="btn csend" id="rsave">Save</button></div>`);
  const input = $("#rn", el) as HTMLInputElement;
  const saveBtn = $("#rsave", el) as HTMLButtonElement;
  input.focus({ preventScroll: true });
  input.select();
  const submit = async () => {
    const name = input.value.trim();
    if (!name || name === sp.name) { close(); return; }
    saveBtn.disabled = true;
    saveBtn.textContent = "Saving…";
    try {
      await post("space/rename", { id: sp.id, name });
      sp.name = name;
      persistState(S);
      for (const fn of listeners) fn();
      close();
      toast("Space renamed");
    } catch (err) {
      toast(`Could not rename: ${(err as Error).message}`);
      saveBtn.disabled = false;
      saveBtn.textContent = "Save";
    }
  };
  saveBtn.onclick = () => void submit();
  $("#rcancel", el)!.onclick = close;
  input.onkeydown = (e) => { if (e.key === "Enter") { e.preventDefault(); void submit(); } };
}
function confirmSheet(title: string, body: string, label: string): Promise<boolean> {
  return new Promise((res) => {
    const { el, close } = sheet(`<h2>${esc(title)}</h2><p class="note">${esc(body)}</p><div class="group"><button class="act red" data-ok>${esc(label)}</button></div><div class="group" style="margin-top:12px"><button class="act" data-no>Cancel</button></div>`);
    el.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-ok]")) { close(); res(true); } else if (t.closest("[data-no]")) { close(); res(false); }
    });
  });
}
/** Closing the last terminal of a space closes the space too (the Herdr app does the same). */
async function closeTerminalFlow(addr: string) {
  const t = findTerm(addr);
  if (!t) return;
  const sp = placeOf(S, t).space;
  const last = sp && spaceTerminals(S, sp).length === 1;
  const { project, task } = rowTitle(S, t);
  if (!(await confirmSheet(last ? `Close ${sp!.name}?` : `Close ${task || project}?`, last ? "This is the last terminal of the space. Its program ends and the space closes." : "Its program ends and its pane closes.", last ? "Close terminal and space" : "Close terminal"))) return;
  try {
    const r = await post("close", { terminal: t.a });
    import("./term.ts").then(({ evictTerm }) => evictTerm(t.a)).catch(() => {});
    toast(r.closed === "space" ? "Space closed" : "Terminal closed");
    if (route().name === "term") back("/inbox");
  } catch (err) { toast((err as Error).message); }
}
async function closeSpaceFlow(id: string) {
  const sp = S.spaces.find((x) => x.id === id);
  if (!sp) return;
  const n = spaceTerminals(S, sp).length;
  if (!(await confirmSheet(`Close ${sp.name}?`, `${n} terminal${n === 1 ? "" : "s"} end. You can open the space again from the Herdr app.`, "Close space"))) return;
  try { await post("space/close", { id }); toast("Space closed"); if (route().name === "space") go("/spaces", true); }
  catch (err) { toast((err as Error).message); }
}

// ---------- bots: herdr-bot spaces, apart from the other spaces (like the Herdr app) ----------
function viewBots() {
  const main = page("bots", "Bots");
  let drawn = "";
  const draw = () => {
    const bots = S.bots ?? [];
    const html = bots.length ? `<div class="group">${bots.map((b) => {
      const sp = S.spaces.find((s) => s.id === b.space);
      const c = sp ? counts(S, spaceTerminals(S, sp)) : null;
      const active = activeInSpace(S, b.space);
      const mark = c?.needs ? `<span class="pill">Needs you</span>` : b.unread ? `<span class="blue"></span>` : active ? I.spin : "";
      return `<button class="row srow ${b.unread ? "" : "read"}" data-bot="${esc(b.name)}">${badge(active)}<div class="rb"><div class="l1"><b>${esc(b.name)}</b></div>
        ${b.summary ? `<div class="recent">${esc(b.summary)}</div>` : ""}<div class="l2">${sp ? "" : "no space · "}${esc(({ notify: "Notified", quiet: "Quiet" } as Record<string, string>)[b.outcome ?? ""] ?? b.outcome ?? "Not run yet")}</div></div>
        <div class="end">${mark}<span>${ago(b.at)}</span></div></button>`;
    }).join("")}</div>` : emptyRetry(S.up ? "No bots. herdr-bot makes them." : "Connecting to the server…");
    if (html !== drawn) main.innerHTML = drawn = html;
  };
  draw(); listeners.add(draw);
  main.addEventListener("click", (e) => {
    const name = ((e.target as HTMLElement).closest("[data-bot]") as HTMLElement | null)?.dataset.bot;
    const b = S.bots?.find((x) => x.name === name);
    if (!b) return;
    if (b.unread && ME.features.botRead) {
      b.unread = false;
      persistState(S);
      post("bot/read", { name: b.name }).catch((err) => { b.unread = true; redraw(); toast(err.message); });
    }
    const sp = S.spaces.find((s) => s.id === b.space);
    const terms = sp ? spaceTerminals(S, sp) : [];
    const target = terms.find((t) => kindOf(t) === "needs")
      ?? terms.find((t) => kindOf(t) === "working")
      ?? [...terms].sort((a, b) => b.changed - a.changed)[0]
      ?? (sp && leadOf(S, sp));
    if (target) go(`/t/${target.a}`); else if (sp) go(`/spaces/${sp.id}`); else toast("This bot has no space open");
  });
}

// ---------- spaces ----------
function viewSpaces() {
  const main = page("spaces", "Spaces");
  let drawn = "";
  const draw = () => {
    const sps = recentSpaces();
    const html = sps.length ? `<div class="label">${esc(S.core ?? "")}</div><div class="group">${sps.map((sp) => {
      const c = counts(S, spaceTerminals(S, sp));
      const active = activeInSpace(S, sp.id);
      const mark = c.needs ? `<span class="pill">${c.needs}</span>` : c.done ? `<span class="blue"></span>` : active ? I.spin : "";
      return `<a class="row" data-sp="${esc(sp.id)}" href="/spaces/${esc(sp.id)}">${badge(active)}<div class="rb"><div class="l1"><b>${esc(sp.name)}</b><span>${sp.tabs.length} tab${sp.tabs.length === 1 ? "" : "s"}</span></div>
        <div class="l2">${esc(home(sp.folder))}</div></div><div class="end">${mark}<span class="chev">›</span></div></a>`;
    }).join("")}</div>` : emptyRetry(S.up ? "No spaces. Spaces come from the Herdr app." : "Connecting to the server…");
    if (html !== drawn) main.innerHTML = drawn = html;
  };
  draw(); listeners.add(draw);
  let holdTimer = 0, held = false, sx = 0, sy = 0;
  main.addEventListener("touchstart", (e) => {
    const row = (e.target as HTMLElement).closest("[data-sp]") as HTMLElement | null;
    if (!row || !ME.features.app) return;
    held = false; sx = e.touches[0].clientX; sy = e.touches[0].clientY;
    clearTimeout(holdTimer);
    holdTimer = window.setTimeout(() => { held = true; spaceActions(row.dataset.sp!); }, 500);
  }, { passive: true });
  main.addEventListener("touchmove", (e) => {
    if (!holdTimer) return;
    if (Math.abs(e.touches[0].clientX - sx) > 8 || Math.abs(e.touches[0].clientY - sy) > 8) { clearTimeout(holdTimer); holdTimer = 0; }
  }, { passive: true });
  const clearHold = () => { clearTimeout(holdTimer); holdTimer = 0; };
  main.addEventListener("touchend", (e) => { clearHold(); if (held) { e.preventDefault(); held = false; } });
  main.addEventListener("touchcancel", clearHold);
}
function paneMeta(t: T | undefined) {
  if (!t) return { msg: "", ctx: "ended" };
  const msg = (plain(t.msg) || t.peek || t.title || "").replace(/\s+/g, " ").trim();
  const wt = t.cwd.split("/.worktrees/")[1]?.split("/")[0];
  const ctx = t.branch ?? wt ?? home(t.cwd);
  return { msg, ctx };
}
function statusMark(k: Kind) {
  if (k === "needs") return `<span class="pill sm">Needs you</span>`;
  if (k === "done") return `<span class="blue"></span>`;
  if (k === "working") return I.spin.replace('class="spin"', 'class="spin sm"');
  return "";
}
function mapHtml(n: Node, me = ""): string {
  if (n.t) {
    const t = findTerm(n.t);
    const k = t?.st ? kindOf(t) : "idle";
    const { msg, ctx } = paneMeta(t);
    const active = n.t === me ? " on" : "";
    return `<a class="pane ${k}${active}" href="/t/${esc(n.t)}" style="flex:${n.w ?? 1}"><b><span class="pname">${esc(t?.app ?? "shell")}</span>${statusMark(k)}</b><span>${esc(msg || ctx)}</span></a>`;
  }
  return `<div class="split ${n.d === "column" ? "column" : ""}" style="flex:${n.w ?? 1}">${(n.c ?? []).map((c) => mapHtml(c, me)).join("")}</div>`;
}
function tabName(n: string) { return /^\d+$/.test(n) ? `Tab ${n}` : n.replace(/^Brief:\s*/, "").replace(/`/g, ""); }
function tabItemHtml(tab: Space["tabs"][number], me: string): string {
  const ids = terminalsIn(tab.root);
  if (ids.length === 1) {
    const id = ids[0]!;
    const t = findTerm(id);
    const k = t?.st ? kindOf(t) : "idle";
    const active = id === me;
    const custom = !/^\d+$/.test(tab.name) ? tabName(tab.name) : "";
    const { msg, ctx } = paneMeta(t);
    const title = custom || msg || ctx || tabName(tab.name);
    const detail = custom ? (msg && msg !== custom ? msg : ctx) : (!msg ? "" : tabName(tab.name));
    const meta = [t?.app ?? "shell", detail].filter(Boolean).join(" · ");
    const mark = statusMark(k);
    return `<a class="tmrow ${k}${active ? " on" : ""}" href="/t/${esc(id)}"${active ? ' aria-current="page"' : ""}>
      <div class="tmbody"><div class="tmtitle">${esc(title)}</div><div class="tmmeta">${esc(meta)}</div></div>
      <div class="tmend">${mark}${active ? '<span class="tmcur">Current</span>' : ""}</div>
    </a>`;
  }
  return `<div class="tmsplit"><div class="tmsplit-h">${esc(tabName(tab.name))}</div><div class="map">${mapHtml(tab.root, me)}</div></div>`;
}
function spaceRowHtml(t: T, lead: boolean) {
  const kind = t.st != null ? kindOf(t) : "idle";
  const { project, task } = rowTitle(S, t);
  const recent = (t.peek || plain(t.msg)).replace(/\s+/g, " ").trim();
  const wt = t.cwd.split("/.worktrees/")[1]?.split("/")[0];
  const branch = t.branch ?? wt ?? "";
  const hidden = isUnattachedChild(S, t);
  const mark = kind === "needs" ? `<span class="pill">Needs you</span>` : kind === "done" ? `<span class="blue"></span>` : kind === "working" ? I.spin : "";
  return `<div class="sw" data-a="${esc(t.a)}"><div class="swbg"></div><div class="row srow ${kind === "idle" && !lead ? "read" : ""}">
    <div class="rb"><div class="l1"><b>${esc(task || project)}</b>${lead ? '<i class="tag">Lead</i>' : ""}${hidden ? '<i class="tag">Child</i>' : ""}</div>
    ${recent && recent !== task ? `<div class="recent">${esc(recent)}</div>` : ""}
    <div class="l2">${branch ? `${I.branch}${esc(branch)} · ` : ""}${esc(t.app ?? "shell")}</div></div>
    <div class="end">${mark}<span>${kind === "working" ? "" : ago(t.changed)}</span></div></div></div>`;
}
function viewSpace(r: Route) {
  const sp0 = S.spaces.find((s) => s.id === r.arg);
  const main = page("", sp0?.name ?? "Space", sp0 ? home(sp0.folder) : "", "/spaces");
  $(".bar")!.insertAdjacentHTML("beforeend", `<button class="round" id="nw" aria-label="New terminal">${I.plus}</button>`);
  $("#nw")!.onclick = () => newSheet(r.arg);
  const syncTrash = () => {
    if (!ME.features.app || !$(".bar") || $("#del")) return;
    $(".bar")!.insertAdjacentHTML("beforeend", `<button class="round danger" id="del" aria-label="Close space">${I.trash}</button>`);
    $("#del")!.onclick = () => closeSpaceFlow(r.arg);
  };
  syncTrash();
  meListeners.add(syncTrash);
  // Bottom tabs: the terminals of the space, and the reports in its folder.
  let tab = r.q.get("tab") === "reports" ? "reports" : "agents";
  let reportsLoaded = false;
  app.insertAdjacentHTML("beforeend", `<nav class="tabs" id="stabs"><button data-t="agents">${I.spaces}Terminals</button><button data-t="reports">${I.reports}Reports</button></nav>`);
  const showTab = () => {
    $("#stabs")!.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.t === tab));
    $("#nw")!.style.visibility = tab === "agents" ? "" : "hidden";
    drawn = "";
    reportsLoaded = false;
    draw();
  };
  $("#stabs")!.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("[data-t]") as HTMLElement | null;
    if (!b || b.dataset.t === tab) return;
    tab = b.dataset.t!;
    history.replaceState(history.state, "", `/spaces/${encodeURIComponent(r.arg)}${tab === "reports" ? "?tab=reports" : ""}`);
    $("#pg")!.scrollTop = 0;
    showTab();
  });
  let drawn = "", drawnTitle = "";
  const draw = () => {
    const sp = S.spaces.find((s) => s.id === r.arg);
    if (!sp) { main.innerHTML = emptyRetry(S.up ? "This space is closed." : "Connecting…"); return; }
    const titleHtml = `${esc(sp.name)}<small>${esc(home(sp.folder))} · ${esc(S.core ?? "")}</small>`;
    if (titleHtml !== drawnTitle) { $("#bigt")!.innerHTML = drawnTitle = titleHtml; }
    if (tab === "reports") {
      if (drawn !== "reports") { drawn = "reports"; main.innerHTML = `<div id="sr"><div class="empty">Loading…</div></div>`; }
      if (!reportsLoaded) { reportsLoaded = true; spaceReports(sp); }
      return;
    }
    const lead = leadOf(S, sp);
    const rank = (t: T) => ["needs", "done", "working", "idle"].indexOf(t.st != null ? kindOf(t) : "idle");
    const others = spaceTerminals(S, sp).filter((t) => t.a !== lead?.a).sort((a, b) => rank(a) - rank(b) || b.changed - a.changed);
    const html = (lead ? `<div class="group leadcard">${spaceRowHtml(lead, true)}</div>` : `<div class="empty">No terminals.</div>`)
      + (others.length ? `<div class="label">${others.length} more</div><div class="group">${others.map((t) => spaceRowHtml(t, false)).join("")}</div>` : "");
    if (html === drawn) return;
    drawn = html;
    main.innerHTML = html;
  };
  draw(); listeners.add(draw);
  bindRows(main);
  showTab();
  return () => { meListeners.delete(syncTrash); };
}
async function spaceReports(sp: Space) {
  const data = await reportsData();
  const el = $("#sr");
  if (!el) return;
  const folder = sp.folder.replace(/\/$/, "");
  const roots = new Set(data.roots.filter((r) => r.path === folder || r.path.startsWith(folder + "/")).map((r) => r.id));
  const hits = data.groups.filter((g) => roots.has(rootIdOf(g)));
  const pinned = pins();
  el.innerHTML = hits.length ? `<div class="group" style="margin-top:8px">${hits.slice(0, 150).map((g) => groupRow(g, pinned)).join("")}</div>` : `<div class="empty">No reports under this folder.</div>`;
}

// ---------- terminal ----------
function phoneSize() {
  const f = settings().font;
  return { cols: Math.max(30, Math.floor((Math.min(innerWidth, 560) - 18) / (f * 0.602))), rows: Math.max(10, Math.floor((innerHeight - 190) / (f * 1.2))) };
}
const DARK = { background: "#1f2026", foreground: "#e6e6ea", cursor: "#e6e6ea", cursorAccent: "#1f2026", selectionBackground: "#3a4a75",
  black: "#2a2b33", red: "#ff7a72", green: "#7bd88f", yellow: "#f0c674", blue: "#8fb2ff", magenta: "#b4a2ff", cyan: "#7dd3e0", white: "#c9c9d1",
  brightBlack: "#6b6c78", brightRed: "#ff9a93", brightGreen: "#9be3a9", brightYellow: "#ffd98e", brightBlue: "#aac4ff", brightMagenta: "#c9bbff", brightCyan: "#9fe2ec", brightWhite: "#ffffff" };
const LIGHT = { background: "#ffffff", foreground: "#1d2127", cursor: "#1d2127", cursorAccent: "#ffffff", selectionBackground: "#cfe0ff",
  black: "#1d2127", red: "#c0262d", green: "#1a7f37", yellow: "#9a6700", blue: "#0b5cd5", magenta: "#8250df", cyan: "#0e7490", white: "#6e7781",
  brightBlack: "#57606a", brightRed: "#d1242f", brightGreen: "#1f883d", brightYellow: "#b35900", brightBlue: "#1f6feb", brightMagenta: "#a475f9", brightCyan: "#0891b2", brightWhite: "#8c959f" };

function viewTerm(r: Route) {
  const key = r.arg;
  const st = settings();
  app.innerHTML = `<div class="term">
    <div class="thead" id="th"><button class="ib" id="bk" aria-label="Inbox">${I.inbox}</button>
      <div class="ttl"><b id="tt">${esc(key)}</b><small id="ts"></small><div class="dots" id="dots"></div></div>
      <button class="ib" id="tm" aria-label="Panes">${I.panes}<span class="cnt" id="pc"></span></button></div>
    <div class="tbody ${st.wide ? "wide" : ""}" id="tb"><div class="tnote" id="note">Connecting…</div></div>
    <div class="kb">
      <div class="keys"><div class="kpages" id="kp">
        <div class="kpage"><button data-k="esc">esc</button><button data-m="ctrl">ctrl</button><button data-m="alt">alt</button><button data-k="tab">tab</button><button data-k="stab">⇧tab</button><button id="pad" aria-label="Arrows">${I.move}</button><button data-k="ctrl+c">^C</button></div>
        <div class="kpage"><button data-k="up">↑</button><button data-k="down">↓</button><button data-k="left">←</button><button data-k="right">→</button><button data-k="enter">⏎</button><button data-k="/">/</button><button data-k="txt" aria-label="Text">${I.text}</button></div>
      </div><div class="kdots" id="kd"><i class="on"></i><i></i></div></div>
      <button class="rbtn" id="kbd" aria-label="Keyboard">${I.kbd}</button>
      <button class="rbtn" id="cmp" aria-label="Write">${I.pen}</button>
    </div></div>`;
  // Go to the main screen, not one step back: the system back gesture still does that.
  $("#bk")!.onclick = () => go("/inbox");
  let term: import("./term.ts").Term | null = null;
  let closed = false;
  let lastSeen = -1;

  const panesOf = (t: T) => {
    const { tab } = placeOf(S, t);
    const full = tab && S.spaces.flatMap((s) => s.tabs).find((x) => x.id === tab.id);
    return full ? terminalsIn(full.root) : [t.a];
  };
  const header = () => {
    const t = findTerm(key);
    if (!t) { $("#ts")!.textContent = S.up ? "ended" : "connecting…"; return; }
    const { project, task } = rowTitle(S, t);
    $("#tt")!.textContent = task || project;
    $("#ts")!.textContent = [task ? project : t.app, S.core].filter(Boolean).join(" · ");
    const panes = panesOf(t);
    $("#dots")!.innerHTML = panes.length > 1 ? panes.map((a) => `<i class="${a === t.a ? "on" : ""}"></i>`).join("") : "";
    const sp = placeOf(S, t).space;
    const n = sp ? spaceTerminals(S, sp).length : 1;
    $("#pc")!.textContent = n > 1 ? String(n) : "";
    if (document.visibilityState === "visible" && t.st != null && t.turn > (t.seen ?? -1) && lastSeen !== t.turn) {
      lastSeen = t.turn;
      post("label", { terminal: t.a, labels: { "herdr.seen": String(t.turn) } }).catch(() => {});
    }
  };
  header(); listeners.add(header);
  const onVis = () => { header(); term?.focusStream(document.visibilityState === "visible"); };
  document.addEventListener("visibilitychange", onVis);

  // swipe the header for the next pane in this tab
  let hx = 0;
  const th = $("#th")!;
  th.addEventListener("touchstart", (e) => { hx = e.touches[0].clientX; }, { passive: true });
  th.addEventListener("touchend", (e) => {
    const dx = e.changedTouches[0].clientX - hx;
    const t = findTerm(key);
    if (!t || Math.abs(dx) < 60) return;
    const panes = panesOf(t), i = panes.indexOf(t.a);
    const next = panes[(i + (dx < 0 ? 1 : -1) + panes.length) % panes.length];
    if (next && next !== t.a) go(`/t/${next}`, true);
  });
  $("#tm")!.onclick = () => {
    const t = findTerm(key);
    const sp = t && placeOf(S, t).space;
    const wide = settings().wide;
    const head = sp
      ? `<div class="tmhead"><div><h2>${esc(sp.name)}</h2>${sp.tabs.length > 1 ? `<span class="tmsub">${sp.tabs.length} tabs</span>` : ""}</div><button class="tmopen" data-x="space">Open space<span aria-hidden="true">›</span></button></div>`
      : `<div class="tmhead"><h2>${esc(key)}</h2></div>`;
    const tabs = sp ? `<div class="group tmlist">${sp.tabs.map((tab) => tabItemHtml(tab, t!.a)).join("")}</div>` : "";
    const quick = `<div class="tmgrid">
      <button class="tmtile${wide ? " on" : ""}" data-x="wide" aria-pressed="${wide}">${I.desktop}<span>Desktop size</span></button>
      ${t ? `<button class="tmtile${t.pin ? " pin" : ""}" data-x="pin" aria-pressed="${!!t.pin}">${I.pin}<span>${t.pin ? "Pinned" : "Pin"}</span></button>
      <button class="tmtile" data-x="unread">${I.unread}<span>Mark unread</span></button>` : ""}
    </div>`;
    const danger = `<div class="group tmdanger">
      <button class="act red" data-x="interrupt"><span class="actic">${I.stop}</span><span class="grow">Interrupt</span></button>
      ${t ? `<button class="act red" data-x="close"><span class="actic">${I.xcircle}</span><span class="grow">Close terminal</span></button>` : ""}
    </div>`;
    const { el, close } = sheet(`${head}${tabs}${quick}${danger}`);
    el.addEventListener("click", async (e) => {
      if ((e.target as HTMLElement).closest("a")) { close(); return; }
      const x = ((e.target as HTMLElement).closest("[data-x]") as HTMLElement | null)?.dataset.x;
      if (!x) return;
      close();
      try {
        if (x === "wide") { save({ wide: !settings().wide }); current = ""; render(); }
        if (x === "pin" && t) await post("label", { terminal: t.a, labels: { "herdr.pinned": t.pin ? "" : "1" } });
        if (x === "unread" && t && t.turn > 0) { lastSeen = t.turn; await post("label", { terminal: t.a, labels: { "herdr.seen": String(t.turn - 1) } }); toast("Marked unread"); }
        if (x === "space" && sp) go(`/spaces/${sp.id}`);
        if (x === "interrupt") { await post("interrupt", { terminal: t?.a ?? key }); toast("Interrupted"); }
        if (x === "close" && t) closeTerminalFlow(t.a);
      } catch (err) { toast((err as Error).message); }
    });
  };

  import("./term.ts").then(({ openTerm }) => {
    if (closed) return;
    const t = findTerm(key);
    term = openTerm($("#tb")!, t?.a ?? key, {
      links: linkPattern(ME),
      wide: st.wide, cols: t?.cols ?? 100, rows: t?.rows ?? 40, fontSize: st.font, theme: themeName() === "dark" ? DARK : LIGHT,
      onKeyboard: (open) => $("#kbd")?.classList.toggle("on", open), onNote: (s) => { const n = $("#note"); if (n) { n.textContent = s; n.style.display = s ? "" : "none"; } }, onLink: openLink,
    });
  });

  // key bar: its buttons never take focus, so the keyboard stays open while you press esc, tab or arrows
  $(".kb")!.addEventListener("mousedown", (e) => { if ((e.target as Element).closest("button")) e.preventDefault(); });
  const kp = $("#kp")!;
  kp.addEventListener("scroll", () => { const i = Math.round(kp.scrollLeft / kp.clientWidth); $("#kd")!.innerHTML = `<i class="${i === 0 ? "on" : ""}"></i><i class="${i === 1 ? "on" : ""}"></i>`; }, { passive: true });
  kp.addEventListener("click", (e) => {
    const b = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
    if (!b || !term || b.id === "pad") return;
    if (b.dataset.m) {
      const on = !b.classList.contains("on");
      b.classList.toggle("on", on);
      term.setMod(b.dataset.m as "ctrl" | "alt", on, () => b.classList.remove("on"));
      return;
    }
    if (b.dataset.k === "txt") return void textView(findTerm(key)?.a ?? key);
    term.key(b.dataset.k!);
  });
  // ✥: drag to press arrows
  const pad = $("#pad")!;
  let px = 0, py = 0;
  pad.addEventListener("touchstart", (e) => { px = e.touches[0].clientX; py = e.touches[0].clientY; }, { passive: true });
  pad.addEventListener("touchmove", (e) => {
    e.preventDefault();
    const x = e.touches[0].clientX, y = e.touches[0].clientY, step = 22;
    while (x - px > step) { term?.key("right"); px += step; }
    while (px - x > step) { term?.key("left"); px -= step; }
    while (y - py > step) { term?.key("down"); py += step; }
    while (py - y > step) { term?.key("up"); py -= step; }
  }, { passive: false });
  $("#kbd")!.onclick = () => { const on = term?.toggleKeyboard() ?? false; $("#kbd")!.classList.toggle("on", on); };
  $("#cmp")!.onclick = () => {
    const addr = findTerm(key)?.a ?? key;
    const unlockScroll = term?.lockScroll();
    compose(addr, async (text) => {
      const res = term ? await term.paste(text, true) : { ok: false, error: "Terminal is loading" };
      if (res.ok) return;
      await post("send", { terminal: addr, text });
    }, "", unlockScroll);
  };
  return () => { closed = true; stopMic(); term?.dispose(); document.removeEventListener("visibilitychange", onVis); };
}

function openLink(text: string) {
  const h = homeLink(text, ME);
  if (h) return go(`/view?r=h&p=${encodeURIComponent(h)}`);
  if (/^https?:\/\//.test(text)) window.open(text, "_blank", "noopener");
}
async function textView(addr: string) {
  const wrap = $("#tb");
  if (!wrap) return;
  const old = $(".textview", wrap);
  if (old) return old.remove();
  const div = document.createElement("div");
  div.className = "textview"; div.textContent = "Loading…";
  wrap.append(div);
  const r = await fetch(`/api/read?t=${encodeURIComponent(addr)}&lines=1500`).then((x) => x.json()).catch(() => null);
  const text: string = (r?.text ?? r?.screen ?? JSON.stringify(r ?? {}, null, 1)).replace(/\s+$/, "");
  div.innerHTML = esc(text).replace(linkPattern(ME), (m) => `<a data-link="${m}">${m}</a>`);
  div.onclick = (e) => { const a = (e.target as HTMLElement).closest("[data-link]") as HTMLElement | null; if (a) openLink(a.dataset.link!.replace(/&amp;/g, "&")); };
  div.scrollTop = div.scrollHeight;
}

type PhotoItem = {
  id: number;
  name: string;
  url: string;
  status: "uploading" | "ready" | "error";
  path?: string;
  promise: Promise<string>;
};

const LAST_MSG_KEY = "hm.lastMsg";
function loadLastMsg(): string {
  try {
    const raw = localStorage.getItem(LAST_MSG_KEY);
    if (!raw) return "";
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "text" in parsed && typeof parsed.text === "string") return parsed.text;
  } catch {}
  return "";
}
function saveLastMsg(text: string) {
  const trimmed = text.trim();
  if (!trimmed) return;
  try { localStorage.setItem(LAST_MSG_KEY, JSON.stringify({ text: trimmed, at: Date.now() })); } catch {}
}

function compose(addr: string, deliver: (text: string) => Promise<void>, initial = "", onDone?: () => void) {
  const dk = `draft:${addr}`;
  const files: PhotoItem[] = [];
  let nextPhotoId = 1;
  let micState: MicState = "idle";
  let sending = false;
  const draft = [localStorage.getItem(dk) ?? "", initial].filter(Boolean).join(" ");
  const { el, close } = sheet(`<div class="compose">
    <textarea id="ta" placeholder="Message" enterkeyhint="send">${esc(draft)}</textarea>
    <div class="thumbs" id="th"></div>
    <div class="recover" id="recov" hidden></div>
    <div class="cfoot">
      <div class="crow">
        <label class="btn ghost cicon" aria-label="Add photo">${I.photo}<input id="file" type="file" accept="image/*" multiple hidden></label>
        <button class="btn ghost cicon" id="ckbd" type="button" aria-label="Toggle keyboard" aria-pressed="false">${I.kbd}</button>
        ${ME.features.dictate ? `<button class="micbar" id="cmic" type="button" aria-label="Dictate">${I.mic}<span>Dictate</span></button>` : ""}
        <button class="btn csend" id="send" type="button">Send</button>
      </div>
      <div class="microw" id="ms">
        <button class="btn ghost mcancel" id="mcancel" type="button">Cancel</button>
        <button class="btn mstop" id="mstop" type="button" aria-label="Stop dictation">
          <span class="mrec"><span class="micdot"></span><span class="mictime" id="mtime">0:00</span><span class="lv" id="mlv">${"<i></i>".repeat(7)}</span><span class="mstat">Stop</span></span>
          <span class="mbusy">${I.spin}<span>Transcribing…</span></span>
        </button>
      </div>
    </div></div>`, () => {
    stopMic();
    for (const f of files) URL.revokeObjectURL(f.url);
    onDone?.();
  }, "compose-sheet");
  const ta = $("#ta", el) as HTMLTextAreaElement;
  if (initial) localStorage.setItem(dk, draft);
  // Keep the keyboard closed by default for dictation; close any active terminal keyboard.
  if (document.activeElement instanceof HTMLElement && document.activeElement !== ta) {
    document.activeElement.blur();
  }
  const ckbd = $("#ckbd", el) as HTMLButtonElement;
  const syncKbd = (on: boolean) => {
    ckbd.classList.toggle("on", on);
    ckbd.setAttribute("aria-pressed", String(on));
  };
  ta.addEventListener("focus", () => syncKbd(true));
  ta.addEventListener("blur", () => syncKbd(false));
  ckbd.addEventListener("mousedown", (e) => e.preventDefault());
  ckbd.onclick = () => {
    if (document.activeElement === ta) {
      ta.blur();
    } else {
      ta.focus({ preventScroll: true });
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  };
  const send = $("#send", el) as HTMLButtonElement;
  const cmic = $("#cmic", el);
  const thumbs = $("#th", el)!;
  const recov = $("#recov", el)!;

  const syncSend = () => {
    const busy = sending || micState === "rec" || micState === "busy";
    const hasContent = ta.value.trim().length > 0 || files.length > 0;
    send.disabled = busy || !hasContent;
  };

  let ui: MicUI | null = null;
  const drawRecover = () => {
    const activeMic = micState === "rec" || micState === "busy";
    recov.classList.toggle("dim", activeMic);
    if (activeMic) return;
    if (micState === "retry" && ui) {
      recov.hidden = false;
      recov.innerHTML = `<button class="rchip warn" type="button" data-recov="retry">${I.retry}<span>Retry audio</span></button><button class="rchip" type="button" data-recov="discard">Discard</button>`;
      return;
    }
    const last = loadLastMsg();
    const cur = ta.value.trim();
    if (last && (!cur || !cur.includes(last))) {
      recov.hidden = false;
      recov.innerHTML = `<button class="rchip repaste" type="button" data-recov="repaste">${I.retry}<span class="rlabel">Repaste</span><span class="rprev">${esc(last)}</span></button>`;
      return;
    }
    recov.hidden = true;
    recov.innerHTML = "";
  };

  ta.oninput = () => {
    localStorage.setItem(dk, ta.value);
    syncSend();
    drawRecover();
  };

  const drawThumbs = () => {
    thumbs.innerHTML = files.map((f) => `<div class="thumb ${f.status === "uploading" ? "up" : f.status === "error" ? "err" : ""}" data-pid="${f.id}">
      <img src="${f.url}" alt="">${f.status === "uploading" ? `<span class="tspin">${I.spin}</span>` : ""}
      <button class="x" type="button" data-rm="${f.id}" aria-label="Remove">×</button></div>`).join("");
    syncSend();
  };
  thumbs.addEventListener("click", (e) => {
    const rm = ((e.target as HTMLElement).closest("[data-rm]") as HTMLElement | null)?.dataset.rm;
    if (!rm) return;
    const idx = files.findIndex((f) => f.id === Number(rm));
    if (idx < 0) return;
    URL.revokeObjectURL(files[idx].url);
    files.splice(idx, 1);
    drawThumbs();
  });

  const onText = (text: string) => {
    saveLastMsg(text);
    ta.value = [ta.value.trim(), text].filter(Boolean).join(" ");
    localStorage.setItem(dk, ta.value);
    ta.scrollTop = ta.scrollHeight;
    syncSend();
    drawRecover();
  };

  recov.addEventListener("click", async (e) => {
    const act = ((e.target as HTMLElement).closest("[data-recov]") as HTMLElement | null)?.dataset.recov;
    if (!act) return;
    if (act === "retry" && ui) { transcribe(ui, onText); return; }
    if (act === "discard" && ui) { await clearAudio(); micLook(ui, "idle"); toast("Recording discarded"); return; }
    if (act === "repaste") {
      const last = loadLastMsg();
      if (!last) return;
      ta.value = [ta.value.trim(), last].filter(Boolean).join(" ");
      localStorage.setItem(dk, ta.value);
      ta.scrollTop = ta.scrollHeight;
      syncSend();
      drawRecover();
    }
  });

  if (cmic) {
    ui = {
      sheet: el,
      btn: cmic,
      barsHost: $("#mlv", el)!,
      timeEl: $("#mtime", el)!,
      stopBtn: $("#mstop", el) as HTMLButtonElement,
      cancelBtn: $("#mcancel", el) as HTMLButtonElement,
      onState(next) {
        micState = next;
        syncSend();
        drawRecover();
      },
    };
    cmic.onclick = () => {
      if (Date.now() - lastTranscribeEnd < 400) return;
      ta.blur();
      mic(ui!, onText);
    };
    ui.stopBtn.onclick = () => { if (rec && rec.mr.state === "recording") rec.mr.stop(); };
    ui.cancelBtn.onclick = () => { cancelMic(ui!); };
    pendingAudio().then((b) => { if (b && cmic.isConnected && !rec) micLook(ui!, "retry"); });
  }
  syncSend();
  drawRecover();

  // Eagerly shrink + upload all picked photos in parallel while the user types or dictates.
  ($("#file", el) as HTMLInputElement).onchange = (e) => {
    const input = e.target as HTMLInputElement;
    const picked = Array.from(input.files ?? []);
    input.value = "";
    if (!picked.length) return;
    for (const f of picked) {
      const name = f.name.replace(/\.(heic|heif)$/i, ".jpg") || "photo.jpg";
      const item: PhotoItem = {
        id: nextPhotoId++,
        name,
        url: URL.createObjectURL(f),
        status: "uploading",
        promise: shrink(f).then((data) => post("put", { terminal: addr, name, data })).then((r) => {
          item.path = r.path;
          item.status = "ready";
          drawThumbs();
          return r.path as string;
        }, (err) => {
          item.status = "error";
          drawThumbs();
          throw err;
        }),
      };
      files.push(item);
    }
    drawThumbs();
  };

  send.onclick = async () => {
    if (sending || send.disabled) return;
    const hasPending = files.some((f) => f.status === "uploading");
    sending = true;
    send.disabled = true;
    send.textContent = hasPending ? "Uploading…" : "Sending…";
    try {
      const paths = files.length ? await Promise.all(files.map((f) => f.path ? Promise.resolve(f.path) : f.promise)) : [];
      const full = [ta.value.trim(), ...paths].filter(Boolean).join(" ");
      if (full) {
        saveLastMsg(full);
        await deliver(full);
      }
      localStorage.removeItem(dk);
      close();
    } catch (err) {
      toast(`Could not send: ${(err as Error).message}`);
      sending = false;
      send.textContent = "Send";
      syncSend();
    }
  };
}

// ---------- dictation: record on the phone, transcribe on the server with the model selected in Hex ----------
type MicUI = {
  sheet: HTMLElement;
  btn: HTMLElement;
  barsHost: HTMLElement;
  timeEl: HTMLElement;
  stopBtn: HTMLButtonElement;
  cancelBtn: HTMLButtonElement;
  onState?: (state: MicState) => void;
};
let rec: { mr: MediaRecorder; stream: MediaStream; ui: MicUI; meter: () => void; tick: number; discarded: boolean } | null = null;
let lastTranscribeEnd = 0;
type MicState = "idle" | "rec" | "busy" | "retry";
function micLook(ui: MicUI, state: MicState) {
  const { sheet: sh, btn, stopBtn, cancelBtn } = ui;
  sh.classList.toggle("listening", state === "rec" || state === "busy");
  sh.classList.toggle("busy", state === "busy");
  btn.classList.toggle("busy", state === "busy");
  btn.dataset.state = state === "rec" ? "recording" : state;
  btn.setAttribute("aria-label", { idle: "Dictate", rec: "Stop dictation", busy: "Transcribing", retry: "Dictate" }[state]);
  stopBtn.disabled = state === "busy";
  stopBtn.setAttribute("aria-label", state === "busy" ? "Transcribing" : "Stop dictation");
  cancelBtn.hidden = state === "busy";
  ui.onState?.(state);
}
const audioDb = () => new Promise<IDBDatabase>((res, rej) => {
  const r = indexedDB.open("hm-dictation", 1);
  r.onupgradeneeded = () => r.result.createObjectStore("audio");
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
async function audioTx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  try {
    const db = await audioDb();
    try {
      return await new Promise<T>((res, rej) => {
        const tx = db.transaction("audio", mode);
        const request = fn(tx.objectStore("audio"));
        tx.oncomplete = () => res(request.result);
        tx.onabort = () => rej(tx.error);
      });
    } finally { db.close(); }
  } catch { return undefined; }
}
const HAS_AUDIO_KEY = "hm.hasAudio";
const keepAudio = (b: Blob) => { try { localStorage.setItem(HAS_AUDIO_KEY, "1"); } catch {} return audioTx("readwrite", (s) => s.put(b, "pending")); };
const pendingAudio = () => localStorage.getItem(HAS_AUDIO_KEY) === "1" ? audioTx<Blob>("readonly", (s) => s.get("pending")) : Promise.resolve(undefined);
const clearAudio = () => { try { localStorage.removeItem(HAS_AUDIO_KEY); } catch {} return audioTx("readwrite", (s) => s.delete("pending")); };
/** Sends the kept recording; tries twice. On failure the recording stays and the button offers a retry. */
async function transcribe(ui: MicUI, onText: (text: string) => void, fresh?: Blob) {
  micLook(ui, "busy");
  const blob = fresh ?? await pendingAudio();
  if (!blob) return micLook(ui, "idle");
  let last = "";
  for (let i = 0; i < 2; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1200));
    if (!ui.btn.isConnected) return;
    try {
      const r = await fetch("/api/dictate", { method: "POST", headers: { "x-hm": "1", "content-type": blob.type || "audio/mp4" }, body: blob });
      const j: unknown = await r.json().catch(() => null);
      if (!r.ok) {
        last = j && typeof j === "object" && "error" in j && typeof j.error === "string" ? j.error : `HTTP ${r.status}`;
        if (r.status < 500 && r.status !== 408 && r.status !== 429) break;
      } else if (j && typeof j === "object" && "text" in j && typeof j.text === "string") {
        if (!ui.btn.isConnected) return;
        if (j.text) onText(j.text); else toast("No speech heard");
        void clearAudio();
        lastTranscribeEnd = Date.now();
        return micLook(ui, "idle");
      } else {
        last = "Transcription returned no result";
      }
    } catch (err) { last = (err as Error).message; }
  }
  if (!ui.btn.isConnected) return;
  lastTranscribeEnd = Date.now();
  micLook(ui, "retry");
  toast(`Transcription failed: ${last}. Tap Retry audio to try again.`);
}
/** Moves the level bars with the voice. Returns a stop function. */
function meter(ctx: AudioContext, stream: MediaStream, host: HTMLElement) {
  const an = ctx.createAnalyser();
  an.fftSize = 256; an.smoothingTimeConstant = 0.55;
  ctx.createMediaStreamSource(stream).connect(an);
  const buf = new Uint8Array(an.frequencyBinCount);
  const bars = Array.from(host.querySelectorAll<HTMLElement>("i"));
  const mid = (bars.length - 1) / 2;
  const shape = bars.map((_, i) => 1 - Math.abs(i - mid) / (mid + 1.5));
  let raf = 0;
  const tick = () => {
    an.getByteTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += ((v - 128) / 128) ** 2;
    const level = Math.min(1, Math.sqrt(sum / buf.length) * 5.5);
    bars.forEach((b, i) => { b.style.transform = `scaleY(${Math.max(0.14, level * shape[i] * (0.78 + Math.random() * 0.44))})`; });
    raf = requestAnimationFrame(tick);
  };
  tick();
  return () => { cancelAnimationFrame(raf); bars.forEach((b) => { b.style.transform = "scaleY(.15)"; }); ctx.close().catch(() => {}); };
}
// Keep the acquired mic stream warm within a compose session so follow-up dictations start at once.
let warm: MediaStream | null = null;
const live = (st: MediaStream | null) => !!st && st.getAudioTracks().some((t) => t.readyState === "live");
function coolMic() { warm?.getTracks().forEach((t) => t.stop()); warm = null; }
function cancelMic(ui: MicUI) {
  if (micStarting) { micCancel = true; micLook(ui, "idle"); return; }
  if (rec) {
    rec.discarded = true;
    clearInterval(rec.tick);
    rec.mr.onstop = null;
    if (rec.mr.state === "recording") rec.mr.stop();
    rec.meter();
    rec = null;
  }
  micLook(ui, "idle");
}
function stopMic() {
  if (micStarting) micCancel = true;
  if (rec) {
    clearInterval(rec.tick);
    rec.mr.onstop = null;
    if (rec.mr.state === "recording") rec.mr.stop();
    rec.meter();
    micLook(rec.ui, "idle");
    rec = null;
  }
  coolMic();
}
let micStarting = false, micCancel = false;
async function mic(ui: MicUI, onText: (text: string) => void) {
  if (rec) { if (rec.mr.state === "recording") rec.mr.stop(); return; }
  if (micStarting || ui.btn.classList.contains("busy")) return;
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") return toast("This browser cannot record audio");
  const ctx = new AudioContext();
  ctx.resume().catch(() => {});
  let stream: MediaStream;
  micStarting = true; micCancel = false;
  if (live(warm)) stream = warm!;
  else {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
    catch { micStarting = false; ctx.close().catch(() => {}); micLook(ui, "idle"); return toast("Microphone access was refused"); }
    warm = stream;
  }
  micStarting = false;
  if (micCancel || !ui.btn.isConnected) { if (!ui.btn.isConnected) coolMic(); ctx.close().catch(() => {}); micLook(ui, "idle"); return; }
  ctx.resume().catch(() => {});
  ui.timeEl.textContent = "0:00";
  micLook(ui, "rec");
  const mr = new MediaRecorder(stream, { audioBitsPerSecond: 24_000 });
  const chunks: Blob[] = [];
  const startedAt = Date.now();
  const tick = window.setInterval(() => {
    const s = Math.floor((Date.now() - startedAt) / 1000);
    ui.timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }, 250);
  mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  mr.onstop = async () => {
    const wasDiscarded = rec?.discarded;
    clearInterval(tick);
    rec?.meter();
    rec = null;
    if (wasDiscarded) return;
    const blob = new Blob(chunks, { type: mr.mimeType || "audio/mp4" });
    // Save to IndexedDB in parallel with the upload so persistence adds 0 ms to transcription latency.
    void keepAudio(blob);
    await transcribe(ui, onText, blob);
  };
  mr.start(250);
  rec = { mr, stream, ui, meter: meter(ctx, stream, ui.barsHost), tick, discarded: false };
}
async function shrink(f: File): Promise<string> {
  const b64 = (b: Blob) => new Promise<string>((res) => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(b); });
  try {
    const bmp = await createImageBitmap(f);
    const k = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    if (k === 1 && f.size < 900_000 && /png|jpe?g/.test(f.type)) { bmp.close(); return b64(f); }
    const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
    let blob: Blob;
    if (typeof OffscreenCanvas !== "undefined") {
      const c = new OffscreenCanvas(w, h);
      c.getContext("2d")!.drawImage(bmp, 0, 0, w, h);
      blob = await c.convertToBlob({ type: "image/jpeg", quality: 0.8 });
    } else {
      const c = document.createElement("canvas");
      c.width = w; c.height = h;
      c.getContext("2d")!.drawImage(bmp, 0, 0, w, h);
      blob = await new Promise<Blob>((res) => c.toBlob((b) => res(b!), "image/jpeg", 0.8));
    }
    bmp.close();
    return b64(blob);
  } catch { return b64(f); }
}

// ---------- reports ----------
type GroupRow = { k: string; n: string; r: string; m: number; main: { p: string; k: string; t?: string } | null; d: number; i: number };
type ReportsData = { scannedAt: number; roots: { id: string; label: string; path: string }[]; groups: GroupRow[] };
let rcache: { at: number; etag: string; data: ReportsData } | null = (() => {
  try {
    const raw = localStorage.getItem("hm.reports");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { etag?: string; data?: ReportsData };
    return parsed?.data ? { at: 0, etag: parsed.etag ?? "", data: parsed.data } : null;
  } catch { return null; }
})();
async function reportsData(fresh = false): Promise<ReportsData> {
  if (!fresh && rcache && Date.now() - rcache.at < 30_000) return rcache.data;
  const headers: Record<string, string> = {};
  if (!fresh && rcache?.etag) headers["if-none-match"] = rcache.etag;
  const r = await fetch(`/api/reports${fresh ? "?fresh=1" : ""}`, { headers });
  if (r.status === 304 && rcache) { rcache.at = Date.now(); return rcache.data; }
  const data = await r.json();
  const etag = r.headers.get("etag") ?? "";
  rcache = { at: Date.now(), etag, data };
  try { localStorage.setItem("hm.reports", JSON.stringify({ etag, data })); } catch {}
  return data;
}
const pins = () => new Set<string>(JSON.parse(localStorage.getItem("report.pins") ?? "[]"));
const rootIdOf = (g: { k: string }) => g.k.slice(0, g.k.indexOf(":"));
const viewHref = (root: string, p: string, t?: string) => `/view?r=${encodeURIComponent(root)}&p=${encodeURIComponent(p)}${t ? `&t=${encodeURIComponent(t)}` : ""}`;
function groupRow(g: GroupRow, pinned: Set<string>) {
  const kind = g.main?.k ?? "img";
  const title = g.main?.t && g.main.t !== g.n ? g.main.t : "";
  const href = g.main ? viewHref(rootIdOf(g), g.main.p, g.main.t) : `/reports/g?k=${encodeURIComponent(g.k)}`;
  const n = g.d + g.i;
  return `<div class="row"><span class="kind ${kind}">${kind.toUpperCase()}</span>
    <a class="rb" href="${href}"><div class="l1"><b>${pinned.has(g.k) ? '<span class="pinmark">●</span>' : ""}${esc(title || g.n)}</b></div>
    <div class="l2">${title ? `${esc(g.n)} · ` : ""}${esc(g.r)} · ${ago(g.m)}</div></a>
    ${n > 1 ? `<a class="more" href="/reports/g?k=${encodeURIComponent(g.k)}">${n} ›</a>` : ""}</div>`;
}
function viewReports(r: Route) {
  const main = page("reports", "Reports");
  let q = r.q.get("q") ?? "", since = r.q.get("since") ?? "all";
  const SINCE: Record<string, [string, number]> = { "2h": ["2 hours", 2 * 3600e3], "24h": ["24 hours", 86400e3], all: ["All", Infinity] };
  main.innerHTML = `<label class="search">${I.search}<input id="q" type="search" placeholder="Search reports" autocomplete="off" value="${esc(q)}"></label>
    <div class="seg full" id="since">${Object.entries(SINCE).map(([k, [l]]) => `<button data-v="${k}" class="${k === since ? "on" : ""}">${l}</button>`).join("")}</div>
    <div id="list"><div class="empty">Loading…</div></div>`;
  const list = $("#list", main)!;
  let data: ReportsData | null = rcache?.data ?? null;
  const sync = () => history.replaceState(history.state, "", `/reports${q || since !== "all" ? "?" : ""}${new URLSearchParams({ ...(q ? { q } : {}), ...(since !== "all" ? { since } : {}) })}`);
  const draw = () => {
    if (!data) return;
    const ql = q.toLowerCase(), pinned = pins(), after = Date.now() - (SINCE[since] ?? SINCE.all)[1];
    const rows = data.groups.filter((g) => g.m >= after && (!ql || `${g.n} ${g.main?.t ?? ""} ${g.main?.p ?? ""} ${g.r}`.toLowerCase().includes(ql)))
      .sort((a, b) => Number(pinned.has(b.k)) - Number(pinned.has(a.k)) || b.m - a.m);
    const shown = rows.slice(0, 150);
    list.innerHTML = (shown.length ? `<div class="group" style="margin-top:12px">${shown.map((g) => groupRow(g, pinned)).join("")}</div>${rows.length > 150 ? `<div class="empty">Newest 150 shown. Search to narrow.</div>` : ""}` : `<div class="empty">No reports match.</div>`);
  };
  if (data) draw();
  reportsData().then((d) => { data = d; draw(); });
  pullToRefresh($("#pg")!, async () => { data = await reportsData(true); draw(); });
  $("#q", main)!.addEventListener("input", (e) => { q = (e.target as HTMLInputElement).value; sync(); draw(); });
  $("#since", main)!.addEventListener("click", (e) => { const b = (e.target as HTMLElement).closest("[data-v]") as HTMLElement | null; if (!b) return; since = b.dataset.v!; main.querySelectorAll("#since button").forEach((c) => c.classList.toggle("on", c === b)); sync(); draw(); });
}
/** Pull down at the top of a page to refresh. */
function pullToRefresh(scroller: HTMLElement, refresh: () => Promise<void>) {
  const ind = document.createElement("div");
  ind.className = "ptr"; ind.innerHTML = I.spin;
  scroller.prepend(ind);
  let y0 = -1, dy = 0, busy = false;
  scroller.addEventListener("touchstart", (e) => { y0 = scroller.scrollTop <= 0 && !busy ? e.touches[0].clientY : -1; dy = 0; }, { passive: true });
  scroller.addEventListener("touchmove", (e) => {
    if (y0 < 0) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    ind.style.height = `${Math.min(70, dy * 0.5)}px`;
    ind.classList.toggle("ready", dy > 120);
  }, { passive: true });
  scroller.addEventListener("touchend", async () => {
    if (y0 < 0) return;
    y0 = -1;
    if (dy <= 120) { ind.style.height = "0"; return; }
    busy = true; ind.style.height = "44px"; ind.classList.add("busy");
    try { await refresh(); toast("Reports updated"); } catch { toast("Could not refresh"); }
    busy = false; ind.style.height = "0"; ind.classList.remove("busy", "ready");
  });
}
function viewGroup(r: Route) {
  const key = r.arg;
  const main = page("", "Report", "", "/reports");
  $(".bar")!.insertAdjacentHTML("beforeend", `<button class="round" id="pin" aria-label="Pin" style="font-size:20px"></button>`);
  const pb = $("#pin")!;
  const show = () => (pb.textContent = pins().has(key) ? "★" : "☆");
  show();
  pb.onclick = () => { const p = pins(); p.has(key) ? p.delete(key) : p.add(key); localStorage.setItem("report.pins", JSON.stringify([...p])); show(); };
  main.innerHTML = `<div class="empty">Loading…</div>`;
  fetch(`/api/reports/group?k=${encodeURIComponent(key)}`).then((x) => x.json()).then((g) => {
    if (g.error) { main.innerHTML = `<div class="empty">Not found.</div>`; return; }
    const root = rootIdOf(g);
    $("#bigt")!.innerHTML = `${esc(g.n)}<small>${esc(g.r)} · ${ago(g.m)}</small>`;
    const docs = g.docs.map((d: any) => `<a class="row" href="${viewHref(root, d.p, d.t)}"><span class="kind ${d.k}">${d.k.toUpperCase()}</span><div class="rb"><div class="l1"><b>${esc(d.t ?? d.p.split("/").pop())}</b></div><div class="l2">${esc(d.p)} · ${size(d.s)} · ${ago(d.m)}</div></div></a>`).join("");
    const imgs = g.images.map((i: any) => `<a href="${viewHref(root, i.p)}"><img loading="lazy" decoding="async" src="/f/${root}/${i.p.split("/").map(encodeURIComponent).join("/")}" alt=""></a>`).join("");
    main.innerHTML = (docs ? `<div class="label">${g.docs.length} documents</div><div class="group">${docs}</div>` : "") + (imgs ? `<div class="label">${g.i} images${g.i > g.images.length ? `, newest ${g.images.length}` : ""}</div><div class="grid">${imgs}</div>` : "");
  });
}
const size = (n: number) => n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n > 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`;
function viewFile(r: Route) {
  const root = r.q.get("r") ?? "", p = r.q.get("p") ?? "";
  const ext = (p.split(".").pop() ?? "").toLowerCase();
  const src = `/f/${encodeURIComponent(root)}/${p.split("/").map(encodeURIComponent).join("/")}${ext === "md" ? `?theme=${themeName()}` : ""}`;
  const name = p.split("/").pop() ?? p;
  if (ext === "pdf") { location.href = src; return; }
  app.innerHTML = `<div class="view"><div class="thead"><button class="ib" id="bk" aria-label="Back">${I.back}</button>
    <div class="ttl"><b>${esc(r.q.get("t") || name)}</b><small>${esc(p.split("/").slice(0, -1).join("/") || name)}</small></div>
    <a class="ib" href="${src}" target="_blank" rel="noopener" aria-label="Open alone">${I.open}</a></div><div class="vb" id="vb"><div class="progress"></div></div></div>`;
  $("#bk")!.onclick = () => back("/reports");
  const vb = $("#vb")!;
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "avif"].includes(ext)) {
    vb.insertAdjacentHTML("beforeend", `<div class="imgview"><img src="${src}" alt=""></div>`);
    $("img", vb)!.addEventListener("load", () => $(".progress", vb)?.remove());
  } else {
    const f = document.createElement("iframe");
    f.src = src;
    f.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads");
    f.onload = () => $(".progress", vb)?.remove();
    vb.append(f);
  }
}

// ---------- settings ----------
function viewSettings() {
  const main = page("", "Settings", "", "/inbox");
  let reportsCount = rcache ? `${rcache.data.roots.length} folders · ${rcache.data.groups.length} reports` : "…";
  const draw = () => {
    const s = settings();
    const seg = (key: string, opts: [string, string][], val: string) => `<div class="seg" data-set="${key}">${opts.map(([v, l]) => `<button data-v="${v}" class="${v === val ? "on" : ""}">${l}</button>`).join("")}</div>`;
    main.innerHTML = `
      <div class="label">Appearance</div><div class="group">
        <div class="set"><span class="grow">Theme</span>${seg("theme", [["dark", "Dark"], ["light", "Light"], ["system", "Auto"]], s.theme)}</div></div>
      <div class="label">Terminal</div><div class="group">
        <div class="set"><span class="grow">Text size</span><div class="step"><button data-font="-1">−</button><span class="val" style="width:34px;text-align:center">${s.font}</span><button data-font="1">+</button></div></div>
        <div class="set"><span class="grow">Width<small>Fit sets the terminal to the phone width. Desktop keeps the desktop size and scrolls sideways.</small></span>${seg("wide", [["0", "Fit"], ["1", "Desktop"]], s.wide ? "1" : "0")}</div></div>
      <div class="label">Alerts</div><div class="group">
        <div class="set"><span class="grow">Banner when an agent needs you or is done</span><button class="toggle ${s.banners ? "on" : ""}" data-toggle="banners" aria-label="Banners"></button></div></div>
      <div class="label">Inbox</div><div class="group">
        <div class="set"><span class="grow">Show<small>Leads shows one row for each space. All shows every agent.</small></span>${seg("inbox", [["leads", "Leads"], ["all", "All"]], s.inbox)}</div></div>
      <div class="label">Reports</div><div class="group">
        <div class="set"><span class="grow">Report folders</span><span class="val" id="rc">${esc(reportsCount)}</span></div>
        <button class="act" id="rescan" style="color:var(--accent)">Rescan now</button></div>
      <div class="label">Connection</div><div class="group">
        <div class="set"><span class="grow">Machine</span><span class="val">${esc(S.core ?? ME.core ?? "—")} · ${S.up ? "connected" : "offline"}</span></div>
        <div class="set"><span class="grow">Socket</span><span class="val">${esc(socketSummary())}</span></div>
        <div class="set"><span class="grow">This device</span><span class="val">${esc(ME.device ?? "")}</span></div>
        <div class="set"><span class="grow">Access</span><span class="val">Your Tailscale devices only</span></div>
        <div class="set"><span class="grow">Dictation</span><span class="val">${ME.features.dictate ? "Hex on the server" : "Off (needs hex and ffmpeg)"}</span></div>
        <button class="act" id="diag" style="color:var(--accent)">Connection log</button></div>`;
  };
  draw();
  listeners.add(draw);
  meListeners.add(draw);
  reportsData().then((d) => { reportsCount = `${d.roots.length} folders · ${d.groups.length} reports`; const el = $("#rc"); if (el) el.textContent = reportsCount; }).catch(() => {});
  main.addEventListener("click", async (e) => {
    const t = e.target as HTMLElement;
    const sb = t.closest(".seg button") as HTMLElement | null;
    if (sb) {
      const k = (sb.parentElement as HTMLElement).dataset.set!;
      save(k === "wide" ? { wide: sb.dataset.v === "1" } : ({ [k]: sb.dataset.v } as Partial<Settings>));
      return draw();
    }
    const f = t.closest("[data-font]") as HTMLElement | null;
    if (f) { save({ font: Math.max(10, Math.min(18, settings().font + Number(f.dataset.font))) }); return draw(); }
    if (t.closest("[data-toggle]")) { save({ banners: !settings().banners }); return draw(); }
    if (t.closest("#rescan")) { toast("Scanning…"); const d = await reportsData(true); reportsCount = `${d.roots.length} folders · ${d.groups.length} reports`; toast("Done"); draw(); }
    if (t.closest("#diag")) { void import("./diag.ts").then(({ openDiagSheet }) => openDiagSheet(sheet, toast, socketSummary())); }
  });
  return () => { meListeners.delete(draw); };
}

function socketSummary() {
  const st = muxStats();
  const parts: string[] = [st.state];
  if (st.lastRttMs != null) parts.push(`${st.lastRttMs} ms`);
  if (st.reconnects) parts.push(`${st.reconnects} reconnect${st.reconnects === 1 ? "" : "s"}`);
  return parts.join(" · ");
}

// ---------- boot ----------
if ("serviceWorker" in navigator) {
  // A new build takes over from the old one: reload once so the page and its code match.
  const had = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (had && !reloaded) { reloaded = true; location.reload(); } });
  navigator.serviceWorker.register("/sw.js").then((r) => r.update()).catch(() => {});
}
connect();
render();
(window.requestIdleCallback ?? ((f: () => void) => setTimeout(f, 300)))(() => { import("./term.ts"); });
