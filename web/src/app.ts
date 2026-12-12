import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import { type State, type T, type Space, type Node, type Kind, AGENTS, kindOf, disconnectedState, counts, activeInSpace, spaceTerminals, isUnattachedChild, ago, placeOf, homeLink, findTerm as findTermIn, linkPattern, rowTitle, terminalsIn, leadOf, botStatusLabel, userSpaces, userTerminals, matchFolders, type FolderList } from "./model.ts";
import { startMux, reconnectMux, muxConnStatus, type MeInfo, type MuxConnStatus } from "./mux.ts";
import {
  KEYBOARD_TRANSITION_TIMEOUT_MS,
  appendDraftText,
  canSendCompose,
  createSheetViewportState,
  decideKeyboardToggle,
  isKeyboardTogglePressed,
  reduceSheetViewport,
  type ComposePhase,
  type DictationTarget,
  type MicLookState,
  type PhotoState,
  type SheetKeyboardPhase,
  type SheetViewportEvent,
  type SheetViewportFrame,
  type ViewportSample,
} from "./ui-state.ts";
import type { MicUI } from "./dictation.ts";
import {
  DEFAULT_INBOX_REPORTS_LIMIT,
  MAX_INBOX_REPORTS_LIMIT,
  appBadgeAction,
  parseNotificationMode,
  parseTerminalViewMode,
  resolveSettings,
  shouldShowBanner,
  type SettingsState,
  type TerminalViewMode,
} from "../../shared/notifications.ts";
import { resolveTerminalView } from "../../shared/terminal-view.ts";

// ---------- helpers ----------
const $ = <E extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector(sel) as E | null;
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const plain = (s: string | null | undefined) => (s ?? "").replace(/\*\*|__|`/g, "").replace(/^#+\s*/, "");
const app = document.getElementById("app")!;
const home = (p: string) => p.replace(/^\/home\/[^/]+/, "~");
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

// ---------- this server: home folder for links, optional tools (hydrated from cache, updated over mux) ----------
const DEFAULT_ME: MeInfo = { home: null, links: [], features: { app: false, dictate: false, botRead: false, intake: false } };
function loadCached<X>(key: string, fallback: X): X {
  try { const raw = localStorage.getItem(key); return raw ? { ...fallback, ...JSON.parse(raw) } : fallback; } catch { return fallback; }
}
let ME: MeInfo = loadCached("hm.me", DEFAULT_ME);
const meListeners = new Set<() => void>();

// ---------- settings ----------
type Settings = SettingsState;
function settings(): Settings {
  return resolveSettings(
    localStorage.getItem("hm.settings"),
    parseNotificationMode(ME.defaults?.notifications) ?? "all",
    parseTerminalViewMode(ME.defaults?.terminalView) ?? "clean",
  ).settings;
}
function inboxReportsLimit(): number {
  const raw = ME.defaults?.inboxReportsLimit;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return Math.max(0, Math.min(MAX_INBOX_REPORTS_LIMIT, Math.floor(raw)));
  }
  return DEFAULT_INBOX_REPORTS_LIMIT;
}
const clearBanners = () => document.querySelectorAll(".banner").forEach((e) => e.remove());
function applyNotifications() {
  const mode = settings().notifications;
  const c = counts(S, userTerminals(S));
  const a = appBadgeAction(mode, c.needs + c.done + unreadBots().length);
  const n = navigator as Navigator & { clearAppBadge?: () => Promise<void>; setAppBadge?: (v?: number) => Promise<void> };
  (a.kind === "set" ? n.setAppBadge?.(a.count) : n.clearAppBadge?.() ?? n.setAppBadge?.(0))?.catch(() => {});
  if (!shouldShowBanner(mode)) clearBanners();
}
function save(p: Partial<Settings>) {
  localStorage.setItem("hm.settings", JSON.stringify({ ...settings(), ...p }));
  applyTheme(); applyNotifications();
}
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
type TouchRedrawPhase =
  | { kind: "idle" }
  | { kind: "touching"; pending: boolean; touchTimer: number };
let touchPhase: TouchRedrawPhase = { kind: "idle" };
function redraw() {
  if (touchPhase.kind === "touching") {
    touchPhase = { ...touchPhase, pending: true };
    return;
  }
  for (const fn of listeners) fn();
}
const lift = () => {
  if (touchPhase.kind !== "touching") return;
  const { pending, touchTimer } = touchPhase;
  if (touchTimer) clearTimeout(touchTimer);
  touchPhase = { kind: "idle" };
  if (pending) setTimeout(redraw, 0);
};
document.addEventListener("touchstart", () => {
  const prevPending = touchPhase.kind === "touching" ? touchPhase.pending : false;
  if (touchPhase.kind === "touching" && touchPhase.touchTimer) clearTimeout(touchPhase.touchTimer);
  const touchTimer = window.setTimeout(lift, 1500);
  touchPhase = { kind: "touching", pending: prevPending, touchTimer };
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

let connStatus: MuxConnStatus = "connecting";
let disconnectGraceTimer = 0;
const DISCONNECT_GRACE_MS = 2500;

function clearDisconnectGrace() {
  if (disconnectGraceTimer) { clearTimeout(disconnectGraceTimer); disconnectGraceTimer = 0; }
}

function connect() {
  startMux({
    onMe(nextMe) {
      ME = { ...DEFAULT_ME, ...nextMe };
      try { localStorage.setItem("hm.me", JSON.stringify(ME)); } catch {}
      applyNotifications();
      for (const fn of meListeners) fn();
    },
    onState(next) {
      if (next.up) clearDisconnectGrace();
      notice(next);
      S = next;
      persistState(next);
      applyNotifications();
      redraw();
    },
    onStatus(status) {
      connStatus = status;
      if (status === "connected") clearDisconnectGrace();
      redraw();
    },
    onDisconnect() {
      connStatus = muxConnStatus();
      // Keep cached spaces/inbox visible during brief mobile wakes; degrade stale statuses only if still offline.
      if (!disconnectGraceTimer) {
        disconnectGraceTimer = window.setTimeout(() => {
          disconnectGraceTimer = 0;
          if (muxConnStatus() === "connected") return;
          S = disconnectedState(S);
          redraw();
        }, DISCONNECT_GRACE_MS);
      }
      redraw();
    },
  });
}
const unreadBots = (s = S) => (s.bots ?? []).filter((b) => b.unread);
function notice(next: State) {
  const kinds = new Map(next.terminals.map((t) => [t.a, kindOf(t)] as const));
  if (!first && shouldShowBanner(settings().notifications)) {
    const was = new Set(unreadBots().map((b) => b.name));
    for (const b of unreadBots(next)) if (!was.has(b.name)) showBanner(b.name, "bot", b.summary, "/bots");
    for (const t of userTerminals(next)) {
      const k = kinds.get(t.a)!;
      if (t.st == null || prevKinds.get(t.a) === k || (k !== "needs" && k !== "done")) continue;
      if (route().name === "term" && findTerm(route().arg)?.a === t.a) continue;
      const { project, task } = rowTitle(next, t);
      showBanner(project, k === "needs" ? "needs you" : "is done", task, `/t/${t.a}`);
    }
  }
  prevKinds = kinds; first = false;
}
function showBanner(title: string, tag: string, sub: string, to: string) {
  clearBanners();
  const el = document.createElement("button");
  el.className = "banner";
  el.innerHTML = `<div class="rb"><div class="l1"><b>${esc(title)}</b><span>${tag}</span></div><small>${esc(sub)}</small></div>`;
  el.onclick = () => { el.remove(); go(to); };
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
  closeActiveSheet();
  teardown?.(); teardown = null; current = key;
  listeners.clear();
  teardown = (VIEWS[r.name] ?? VIEWS.inbox)(r) ?? null;
}
const VIEWS: Record<string, (r: Route) => (() => void) | void> = {
  inbox: viewInbox, spaces: viewSpaces, bots: viewBots, space: viewSpace, term: viewTerm, reports: viewReports, group: viewGroup, view: viewFile, settings: viewSettings,
};

// ---------- chrome ----------
function page(tab: "inbox" | "spaces" | "bots" | "reports" | "", title: string, sub = "", leftBack = "") {
  app.innerHTML = `<div class="page" id="pg">
    <header class="topbar bar">
      ${leftBack ? `<button class="round sm left" id="bk" aria-label="Back">${I.back}</button>` : ""}
      <h1 class="top-title" id="bigt">${esc(title)}${sub ? `<small>${esc(sub)}</small>` : ""}</h1>
      <div class="bar-acts">
        ${tab === "inbox" || tab === "spaces" ? `<button class="round sm" id="plus" aria-label="New space">${I.plus}</button>` : ""}
        ${tab ? `<a class="round sm" href="/settings" aria-label="Settings">${I.gear}</a>` : ""}
      </div>
    </header>
    ${tab ? `<button class="conn-bar" id="cbar" type="button" data-retry hidden><span class="conn-dot"></span><span id="cmsg">Reconnecting…</span><span class="conn-act">Retry</span></button>` : ""}
    <div id="main"></div></div>
    ${tab ? `<nav class="dock" aria-label="Navigation">
      <div class="tabs">
        <a href="/inbox" class="${tab === "inbox" ? "on" : ""}">${I.inbox}Inbox<span id="ib"></span></a>
        <a href="/reports" class="${tab === "reports" ? "on" : ""}">${I.reports}Reports</a>
      </div>
      <button class="mic-fab" id="voice-intake" type="button" aria-label="Speak">${I.mic}</button>
    </nav>` : ""}`;
  $("#voice-intake")?.addEventListener("click", () => voiceIntakeSheet({ autoRecord: ME.features.dictate }));
  $("#plus")?.addEventListener("click", newSpaceSheet);
  if (leftBack) $("#bk")!.onclick = () => back(leftBack);
  const badge = () => {
    const c = counts(S, userTerminals(S));
    const el = $("#ib"); if (el) el.innerHTML = c.needs ? `<span class="badge">${c.needs}</span>` : "";
    const cbar = $("#cbar");
    if (cbar) {
      const hasEmptyRetry = !!$("#main .retry-btn");
      const show = connStatus !== "connected" && !hasEmptyRetry;
      cbar.hidden = !show;
      if (show) {
        const msg = $("#cmsg");
        if (msg) msg.textContent = connStatus === "connecting" ? "Connecting to server…" : "Reconnecting…";
      }
    }
  };
  badge(); listeners.add(badge);
  return $("#main")!;
}

// ---------- explicit single-active sheet manager with iOS visualViewport pinning ----------
type SheetHandle = {
  el: HTMLElement;
  close: () => void;
  bindKeyboard: (ta: HTMLTextAreaElement, btn: HTMLButtonElement, isDictationBusy: () => boolean) => void;
};
type ActiveSheet = { id: number; scrim: HTMLElement; close: () => void };
let activeSheet: ActiveSheet | null = null;
let nextSheetId = 1;
let postCloseResetTimer = 0;

function readSafeTopPx(): number {
  const raw = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop);
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
}

function closeActiveSheet() {
  activeSheet?.close();
}

function sheet(html: string, onClose?: () => void, cls = ""): SheetHandle {
  if (postCloseResetTimer) { clearTimeout(postCloseResetTimer); postCloseResetTimer = 0; }
  // Always close any previous sheet cleanly so listeners, scroll locks, and keyboards never leak or stack.
  closeActiveSheet();
  if (document.activeElement instanceof HTMLElement) {
    document.activeElement.blur();
  }

  const id = nextSheetId++;
  const scrim = document.createElement("div");
  scrim.className = "scrim";
  scrim.dataset.kbd = "closed";
  scrim.dataset.kbdPhase = "closed";
  scrim.innerHTML = `<div class="sheet${cls ? ` ${cls}` : ""}"><div class="grab"></div>${html}</div>`;
  const el = scrim.querySelector(".sheet") as HTMLElement;

  const vv = window.visualViewport;
  const phaseListeners = new Set<(phase: SheetKeyboardPhase) => void>();
  let settleTimer = 0;
  let rafId = 0;
  let pendingKind: SheetViewportEvent["kind"] | null = null;

  const sampleViewport = (): ViewportSample => {
    const focused = document.activeElement;
    const inputFocused = focused instanceof HTMLElement
      && scrim.contains(focused)
      && (focused.tagName === "TEXTAREA" || focused.tagName === "INPUT");
    return {
      layoutHeight: window.innerHeight,
      visualHeight: vv?.height ?? window.innerHeight,
      offsetTop: vv?.offsetTop ?? 0,
      inputFocused,
      width: vv?.width ?? window.innerWidth,
      windowScrollY: window.scrollY,
      safeTop: readSafeTopPx(),
    };
  };

  let vpState = createSheetViewportState(sampleViewport());
  let lastApplied: SheetViewportFrame | null = null;
  let lastPhaseKind: SheetKeyboardPhase["kind"] | null = null;

  const applyFrame = (frame: SheetViewportFrame, phase: SheetKeyboardPhase) => {
    if (frame.resetWindowScroll && (window.scrollY || window.scrollX)) {
      window.scrollTo(0, 0);
    }
    if (!lastApplied || lastApplied.height !== frame.height) {
      scrim.style.height = `${frame.height}px`;
    }
    if (!lastApplied || lastApplied.offsetY !== frame.offsetY) {
      scrim.style.transform = frame.offsetY ? `translate3d(0, ${frame.offsetY}px, 0)` : "";
    }
    if (!lastApplied || lastApplied.sheetMaxHeight !== frame.sheetMaxHeight) {
      scrim.style.setProperty("--sheet-max-h", `${frame.sheetMaxHeight}px`);
    }
    if (!lastApplied || lastApplied.keyboard !== frame.keyboard) {
      scrim.dataset.kbd = frame.keyboard;
    }
    if (lastPhaseKind !== phase.kind) {
      lastPhaseKind = phase.kind;
      scrim.dataset.kbdPhase = phase.kind;
      for (const fn of phaseListeners) fn(phase);
    }
    lastApplied = frame;
  };

  const dispatchViewport = (kind: SheetViewportEvent["kind"]) => {
    if (!scrim.isConnected) return;
    vpState = reduceSheetViewport(vpState, { kind, sample: sampleViewport(), now: Date.now() });
    applyFrame(vpState.frame, vpState.phase);
  };

  const scheduleViewport = (kind: SheetViewportEvent["kind"]) => {
    if (!scrim.isConnected) return;
    // Focus events take precedence over generic viewport ticks within the same frame.
    if (pendingKind === null || kind === "focusin" || kind === "focusout") {
      pendingKind = kind;
    }
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const next = pendingKind ?? "viewport";
      pendingKind = null;
      dispatchViewport(next);
    });
  };

  const scheduleSettle = () => {
    clearTimeout(settleTimer);
    settleTimer = window.setTimeout(() => {
      settleTimer = 0;
      dispatchViewport("settle");
    }, KEYBOARD_TRANSITION_TIMEOUT_MS);
  };

  const onVV = () => scheduleViewport("viewport");
  const onFocusIn = () => { scheduleViewport("focusin"); scheduleSettle(); };
  const onFocusOut = () => { scheduleViewport("focusout"); scheduleSettle(); };
  const onVis = () => { if (document.visibilityState === "visible") { scheduleViewport("viewport"); scheduleSettle(); } };

  vv?.addEventListener("resize", onVV);
  vv?.addEventListener("scroll", onVV);
  window.addEventListener("resize", onVV);
  window.addEventListener("scroll", onVV, { passive: true });
  document.addEventListener("visibilitychange", onVis);
  el.addEventListener("focusin", onFocusIn);
  el.addEventListener("focusout", onFocusOut);

  // Block touchmove on the backdrop and non-scrollable sheet regions so iOS cannot drag the sheet off screen.
  scrim.addEventListener("touchmove", (e) => {
    const target = e.target as HTMLElement | null;
    if (!target || target === scrim) { e.preventDefault(); return; }
    const scrollable = target.closest("textarea, .scroll") as HTMLElement | null;
    if (scrollable && scrollable.scrollHeight > scrollable.clientHeight) return;
    if (el.scrollHeight <= el.clientHeight) e.preventDefault();
  }, { passive: false });

  let phase: "open" | "closed" = "open";
  const close = () => {
    if (phase === "closed") return;
    phase = "closed";
    if (activeSheet?.id === id) activeSheet = null;
    clearTimeout(settleTimer);
    settleTimer = 0;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    phaseListeners.clear();
    vv?.removeEventListener("resize", onVV);
    vv?.removeEventListener("scroll", onVV);
    window.removeEventListener("resize", onVV);
    window.removeEventListener("scroll", onVV);
    document.removeEventListener("visibilitychange", onVis);
    el.removeEventListener("focusin", onFocusIn);
    el.removeEventListener("focusout", onFocusOut);
    // Blur any focused input inside the sheet BEFORE removing the DOM node so iOS dismisses the keyboard cleanly.
    const active = document.activeElement;
    if (active instanceof HTMLElement && scrim.contains(active)) {
      active.blur();
    }
    scrim.remove();
    if (!activeSheet) document.documentElement.classList.remove("sheet-open");
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
    onClose?.();
    postCloseResetTimer = window.setTimeout(() => {
      postCloseResetTimer = 0;
      if (!activeSheet && (window.scrollY || window.scrollX)) window.scrollTo(0, 0);
    }, 320);
  };

  const bindKeyboard = (ta: HTMLTextAreaElement, btn: HTMLButtonElement, isDictationBusy: () => boolean) => {
    const syncBtn = () => {
      const pressed = isKeyboardTogglePressed(document.activeElement === ta, vpState.phase);
      btn.classList.toggle("on", pressed);
      btn.setAttribute("aria-pressed", String(pressed));
    };
    ta.addEventListener("focus", syncBtn);
    ta.addEventListener("blur", syncBtn);
    ta.addEventListener("input", () => {
      if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
    });
    phaseListeners.add(syncBtn);
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.onclick = () => {
      const action = decideKeyboardToggle(document.activeElement === ta, vpState.phase, isDictationBusy());
      switch (action) {
        case "ignore":
          return;
        case "blur":
          ta.blur();
          dispatchViewport("focusout");
          scheduleSettle();
          syncBtn();
          return;
        case "focus":
          ta.focus({ preventScroll: true });
          ta.setSelectionRange(ta.value.length, ta.value.length);
          dispatchViewport("focusin");
          scheduleSettle();
          syncBtn();
          return;
        default: {
          const _exhaustive: never = action;
          return _exhaustive;
        }
      }
    };
    syncBtn();
  };

  activeSheet = { id, scrim, close };
  scrim.addEventListener("click", (e) => { if (e.target === scrim) close(); });
  document.documentElement.classList.add("sheet-open");
  document.body.append(scrim);
  dispatchViewport("viewport");
  return { el, close, bindKeyboard };
}

// ---------- voice-to-space intake (lazy chunk) + subtle 3s row glow ----------
let routedHighlightSpaceId: string | null = null;
let routedHighlightTimer = 0;

function highlightRoutedSpace(spaceId: string | null) {
  if (routedHighlightTimer) { clearTimeout(routedHighlightTimer); routedHighlightTimer = 0; }
  routedHighlightSpaceId = spaceId;
  redraw();
  if (spaceId) {
    routedHighlightTimer = window.setTimeout(() => {
      routedHighlightTimer = 0;
      routedHighlightSpaceId = null;
      redraw();
    }, 3000);
  }
}

function voiceIntakeSheet(opts?: { autoRecord?: boolean }) {
  void import("./intake.ts").then(({ openVoiceIntakeSheet }) => openVoiceIntakeSheet({
    sheet, post, toast, go, esc,
    icons: { mic: I.mic, spin: I.spin, kbd: I.kbd, retry: I.retry },
    canDictate: ME.features.dictate,
    canApp: ME.features.app,
    onRouted(res) {
      const targetSpaceId = res.space_id
        ?? S.spaces.find((sp) => sp.name === res.space_name)?.id
        ?? null;
      if (route().name !== "inbox") go("/inbox");
      highlightRoutedSpace(targetSpaceId);
    },
  }, opts));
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

// ---------- inbox (compact unified Spaces + Bots + recent Reports) ----------
function openBotTarget(botName: string) {
  const b = S.bots?.find((x) => x.name === botName);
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
}

function inboxSpaceRows(): string {
  const spaces = userSpaces(S);
  const ranked = spaces
    .map((sp) => {
      const terms = spaceTerminals(S, sp);
      const lead = leadOf(S, sp);
      const c = counts(S, terms);
      const active = activeInSpace(S, sp.id);
      const changed = Math.max(lead?.changed ?? 0, ...terms.map((t) => t.changed));
      const rank = c.needs > 0 ? 0 : c.done > 0 ? 1 : active > 0 ? 2 : 3;
      const pin = lead?.pin ? 1 : 0;
      return { sp, lead, c, active, changed, rank, pin };
    })
    .sort((a, b) => b.pin - a.pin || a.rank - b.rank || b.changed - a.changed);
  if (!ranked.length) return "";
  return `<div class="label">Spaces</div><div class="group">${ranked.map(({ sp, lead, c, active, changed }) => {
    const hasUnread = c.needs > 0 || c.done > 0;
    const peek = (lead?.peek || plain(lead?.msg)).replace(/\s+/g, " ").trim();
    const glow = routedHighlightSpaceId === sp.id ? " routed-glow" : "";
    return `<div class="sw" data-a="${esc(lead?.a ?? "")}" data-sp="${esc(sp.id)}"><div class="swbg"></div>
      <div class="row compact${!hasUnread && active === 0 ? " read" : ""}${glow}">${badge(active)}
        <div class="rb"><div class="l1"><b>${lead?.pin ? '<span class="pinmark">●</span>' : ""}${esc(sp.name)}</b></div>
        ${peek ? `<div class="l2 peek">${esc(peek)}</div>` : ""}</div>
        <div class="end">${hasUnread ? '<span class="blue"></span>' : ""}<span>${ago(changed)}</span></div>
      </div></div>`;
  }).join("")}</div>`;
}

function inboxBotRows(): string {
  const bots = S.bots ?? [];
  if (!bots.length) return "";
  return `<div class="label">Bots</div><div class="group">${bots.map((b) => {
    const active = activeInSpace(S, b.space);
    const summary = b.unread && b.summary ? b.summary.trim() : "";
    return `<button class="row compact${b.unread ? "" : " read"}" data-bot="${esc(b.name)}">${badge(active)}
      <div class="rb"><div class="l1"><b>${esc(b.name)}</b></div>
      ${summary ? `<div class="l2 peek">${esc(summary)}</div>` : ""}</div>
      <div class="end">${b.unread ? '<span class="blue"></span>' : ""}<span>${ago(b.at)}</span></div></button>`;
  }).join("")}</div>`;
}

function viewInbox() {
  const main = page("inbox", "Inbox");
  main.innerHTML = `<div id="rows"></div><div id="inbox-reports"></div>`;
  const rows = $("#rows", main)!;
  const reportsHost = $("#inbox-reports", main)!;
  let drawn = "";
  let drawnReports = "";
  let cachedGroups: import("./reports-view.ts").GroupRow[] | null = null;
  let disposed = false;

  const drawReports = () => {
    const limit = inboxReportsLimit();
    if (!cachedGroups || limit <= 0) {
      if (drawnReports) { reportsHost.innerHTML = drawnReports = ""; }
      return;
    }
    const recent = [...cachedGroups].sort((a, b) => b.m - a.m).slice(0, limit);
    const html = recent.length
      ? `<div class="label">Reports</div><div class="group">${recent.map((g) => {
          const root = g.k.slice(0, g.k.indexOf(":"));
          const title = g.main?.t && g.main.t !== g.n ? g.main.t : g.n;
          const href = g.main
            ? `/view?r=${encodeURIComponent(root)}&p=${encodeURIComponent(g.main.p)}${g.main.t ? `&t=${encodeURIComponent(g.main.t)}` : ""}`
            : `/reports/g?k=${encodeURIComponent(g.k)}`;
          return `<a class="row compact rpt-row" href="${href}"><div class="rb"><div class="l1"><b>${esc(title)}</b></div></div><div class="end"><span>${ago(g.m)}</span></div></a>`;
        }).join("")}</div>`
      : "";
    if (html !== drawnReports) reportsHost.innerHTML = drawnReports = html;
  };

  const draw = () => {
    const spacesHtml = inboxSpaceRows();
    const botsHtml = inboxBotRows();
    const html = (spacesHtml || botsHtml)
      ? `${spacesHtml}${botsHtml}`
      : emptyRetry(S.up ? "No spaces yet." : "Connecting to the server…");
    if (html !== drawn) rows.innerHTML = drawn = html;
    drawReports();
  };

  draw();
  listeners.add(draw);
  meListeners.add(drawReports);
  void import("./reports-view.ts").then(({ reportsData }) => reportsData()).then((d) => {
    if (disposed) return;
    cachedGroups = d.groups;
    drawReports();
  }).catch(() => {});

  rows.addEventListener("click", (e) => {
    const bot = ((e.target as HTMLElement).closest("[data-bot]") as HTMLElement | null)?.dataset.bot;
    if (bot) openBotTarget(bot);
  });
  bindRows(rows);
  return () => { disposed = true; meListeners.delete(drawReports); };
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
    const addr = el.dataset.a;
    const spId = el.dataset.sp;
    const t = addr ? findTerm(addr) : undefined;
    if (!t) {
      if (!lock && !held && spId) go(`/spaces/${encodeURIComponent(spId)}`);
      return;
    }
    if (lock === "x" && dx > 70) await toggleRead(t);
    else if (lock === "x" && dx < -70) post("keys", { terminal: t.a, keys: ["esc"] }).then(() => toast("Esc sent"), (e) => toast(e.message));
    else if (!lock && !held) go(`/t/${t.a}`);
  });
  root.addEventListener("click", (e) => {
    if ("ontouchstart" in window) return;
    const el = (e.target as HTMLElement).closest(".sw") as HTMLElement | null;
    if (!el) return;
    if (el.dataset.a) go(`/t/${el.dataset.a}`);
    else if (el.dataset.sp) go(`/spaces/${encodeURIComponent(el.dataset.sp)}`);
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
  requestAnimationFrame(() => {
    if (!input.isConnected) return;
    input.focus({ preventScroll: true });
    input.select();
  });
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
        ${b.summary ? `<div class="recent">${esc(b.summary)}</div>` : ""}<div class="l2">${sp ? "" : "no space · "}${esc(botStatusLabel(b))}</div></div>
        <div class="end">${mark}<span>${ago(b.at)}</span></div></button>`;
    }).join("")}</div>` : emptyRetry(S.up ? "No bots. herdr-bot makes them." : "Connecting to the server…");
    if (html !== drawn) main.innerHTML = drawn = html;
  };
  draw(); listeners.add(draw);
  main.addEventListener("click", (e) => {
    const name = ((e.target as HTMLElement).closest("[data-bot]") as HTMLElement | null)?.dataset.bot;
    if (name) openBotTarget(name);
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
  $(".bar-acts")!.insertAdjacentHTML("beforeend", `<button class="round sm" id="nw" aria-label="New terminal">${I.plus}</button>`);
  $("#nw")!.onclick = () => newSheet(r.arg);
  const syncTrash = () => {
    if (!ME.features.app || !$(".bar-acts") || $("#del")) return;
    $(".bar-acts")!.insertAdjacentHTML("beforeend", `<button class="round sm danger" id="del" aria-label="Close space">${I.trash}</button>`);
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
  const el = $("#sr");
  if (!el) return;
  const { renderSpaceReports } = await import("./reports-view.ts");
  await renderSpaceReports(sp, el, esc);
}

// ---------- terminal ----------
function phoneSize() {
  const f = settings().font;
  return { cols: Math.max(30, Math.floor((Math.min(innerWidth, 560) - 18) / (f * 0.602))), rows: Math.max(10, Math.floor((innerHeight - 190) / (f * 1.2))) };
}

function viewTerm(r: Route) {
  const key = r.arg;
  const st = settings();
  app.innerHTML = `<div class="term">
    <div class="thead" id="th"><button class="ib" id="bk" aria-label="Inbox">${I.back}</button>
      <div class="ttl"><b id="tt">${esc(key)}</b><small id="ts"></small><div class="dots" id="dots"></div></div>
      <button class="vmode" id="vmode" type="button" hidden></button>
      <button class="ib" id="tm" aria-label="Panes">${I.panes}<span class="cnt" id="pc"></span></button></div>
    <div class="tbody ${st.wide ? "wide" : ""}" id="tb"><div class="tnote" id="note">Connecting…</div></div>
    <div class="kb" id="kb" hidden>
      <div class="keys"><div class="kpages" id="kp">
        <div class="kpage"><button data-k="esc">esc</button><button data-m="ctrl">ctrl</button><button data-m="alt">alt</button><button data-k="tab">tab</button><button data-k="stab">⇧tab</button><button id="pad" aria-label="Arrows">${I.move}</button><button data-k="ctrl+c">^C</button></div>
        <div class="kpage"><button data-k="up">↑</button><button data-k="down">↓</button><button data-k="left">←</button><button data-k="right">→</button><button data-k="enter">⏎</button><button data-k="/">/</button><button data-k="txt" aria-label="Text">${I.text}</button></div>
      </div><div class="kdots" id="kd"><i class="on"></i><i></i></div></div>
      <button class="rbtn" id="kbd" aria-label="Keyboard">${I.kbd}</button>
      <button class="rbtn" id="cmp" aria-label="Write">${I.pen}</button>
    </div></div>`;
  $("#bk")!.onclick = () => go("/inbox");
  const tbEl = $("#tb")!;
  const kbEl = $("#kb")!;
  const vmodeBtn = $("#vmode") as HTMLButtonElement;
  let term: import("./term.ts").Term | null = null;
  let reader: import("./reader.ts").ReaderHandle | null = null;
  let sessionOverride: TerminalViewMode | null = null;
  let activeViewKey = "";
  let mountGen = 0;
  let closed = false;
  let lastSeen = -1;

  const panesOf = (t: T) => {
    const { tab } = placeOf(S, t);
    const full = tab && S.spaces.flatMap((s) => s.tabs).find((x) => x.id === tab.id);
    return full ? terminalsIn(full.root) : [t.a];
  };

  const openQuickCompose = () => {
    const addr = findTerm(key)?.a ?? key;
    term?.closeKeyboard();
    const unlockScroll = term?.lockScroll();
    compose(addr, async (text) => {
      if (term) {
        const res = await term.paste(text, true);
        if (res.ok) return;
      }
      await post("send", { terminal: addr, text });
      reader?.notifyStateChange();
    }, "", unlockScroll);
  };

  const syncMode = () => {
    if (closed) return;
    const t = findTerm(key);
    const curSettings = settings();
    const resolved = resolveTerminalView(t?.app ?? null, curSettings.terminalView, sessionOverride);

    if (resolved.kind === "clean") {
      vmodeBtn.hidden = false;
      vmodeBtn.textContent = "TTY";
      vmodeBtn.setAttribute("aria-label", "Switch to Raw TTY");
    } else if (resolved.reason === "non_agent") {
      vmodeBtn.hidden = true;
    } else {
      vmodeBtn.hidden = false;
      vmodeBtn.textContent = "Clean";
      vmodeBtn.setAttribute("aria-label", "Switch to Clean Reader");
    }

    const nextKey = resolved.kind === "clean" ? `clean:${resolved.adapter}` : "tty";
    if (nextKey === activeViewKey) {
      reader?.notifyStateChange();
      return;
    }
    activeViewKey = nextKey;
    const gen = ++mountGen;
    reader?.dispose();
    reader = null;
    term?.dispose();
    term = null;

    if (resolved.kind === "clean") {
      kbEl.hidden = true;
      tbEl.classList.remove("wide");
      tbEl.innerHTML = `<div class="tnote" id="note">Loading…</div>`;
      void import("./reader.ts").then(({ openReader }) => {
        if (closed || gen !== mountGen) return;
        const cur = findTerm(key);
        reader = openReader(tbEl, cur?.a ?? key, {
          adapter: resolved.adapter,
          links: linkPattern(ME),
          esc,
          post,
          toast,
          openLink,
          onCompose: openQuickCompose,
          canDictate: ME.features.dictate,
          icons: { mic: I.mic },
        });
      });
      return;
    }

    kbEl.hidden = false;
    tbEl.classList.toggle("wide", curSettings.wide);
    tbEl.innerHTML = `<div class="tnote" id="note">Connecting…</div>`;
    void import("./term.ts").then(({ openTerm }) => {
      if (closed || gen !== mountGen) return;
      const cur = findTerm(key);
      term = openTerm(tbEl, cur?.a ?? key, {
        links: linkPattern(ME),
        wide: curSettings.wide, cols: cur?.cols ?? 100, rows: cur?.rows ?? 40, fontSize: curSettings.font, theme: themeName(),
        onKeyboard: (open) => $("#kbd")?.classList.toggle("on", open), onNote: (s) => { const n = $("#note"); if (n) { n.textContent = s; n.style.display = s ? "" : "none"; } }, onLink: openLink,
      });
    });
  };

  vmodeBtn.onclick = () => {
    sessionOverride = activeViewKey.startsWith("clean:") ? "tty" : "clean";
    syncMode();
  };

  const header = () => {
    const t = findTerm(key);
    if (!t) { $("#ts")!.textContent = S.up ? "ended" : "connecting…"; return; }
    const { project, task } = rowTitle(S, t);
    $("#tt")!.textContent = task || project;
    $("#ts")!.textContent = [t.app ?? "shell", task ? project : S.core].filter(Boolean).join(" · ");
    const panes = panesOf(t);
    $("#dots")!.innerHTML = panes.length > 1 ? panes.map((a) => `<i class="${a === t.a ? "on" : ""}"></i>`).join("") : "";
    const sp = placeOf(S, t).space;
    const n = sp ? spaceTerminals(S, sp).length : 1;
    $("#pc")!.textContent = n > 1 ? String(n) : "";
    if (document.visibilityState === "visible" && t.st != null && t.turn > (t.seen ?? -1) && lastSeen !== t.turn) {
      lastSeen = t.turn;
      post("label", { terminal: t.a, labels: { "herdr.seen": String(t.turn) } }).catch(() => {});
    }
    syncMode();
  };
  header(); listeners.add(header);
  if (!activeViewKey) syncMode();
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

  // key bar: its buttons never take focus, so the keyboard stays open while you press esc, tab or arrows
  kbEl.addEventListener("mousedown", (e) => { if ((e.target as Element).closest("button")) e.preventDefault(); });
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
  $("#cmp")!.onclick = openQuickCompose;
  return () => { closed = true; closeActiveSheet(); reader?.dispose(); term?.dispose(); document.removeEventListener("visibilitychange", onVis); };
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
  state: PhotoState;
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

let dictationMod: typeof import("./dictation.ts") | null = null;
const loadDictation = () => dictationMod ? Promise.resolve(dictationMod) : import("./dictation.ts").then((m) => (dictationMod = m));

function compose(addr: string, deliver: (text: string) => Promise<void>, initial = "", onDone?: () => void) {
  const dk = `draft:${addr}`;
  const target: DictationTarget = { kind: "compose", addr, draftKey: dk };
  const dictHost = { toast, saveLastMsg };
  const files: PhotoItem[] = [];
  let nextPhotoId = 1;
  let micState: MicLookState = "idle";
  let composePhase: ComposePhase = { kind: "editing" };
  let ui: MicUI | null = null;
  const draft = [localStorage.getItem(dk) ?? "", initial].filter(Boolean).join(" ");
  const { el, close, bindKeyboard } = sheet(`<div class="compose">
    <textarea id="ta" rows="3" placeholder="Message" enterkeyhint="send">${esc(draft)}</textarea>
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
    if (ui) dictationMod?.detachMic(ui);
    for (const f of files) URL.revokeObjectURL(f.url);
    onDone?.();
  }, "compose-sheet");
  const ta = $("#ta", el) as HTMLTextAreaElement;
  if (initial) localStorage.setItem(dk, draft);
  const ckbd = $("#ckbd", el) as HTMLButtonElement;
  bindKeyboard(ta, ckbd, () => micState === "rec" || micState === "busy");
  const send = $("#send", el) as HTMLButtonElement;
  const cmic = $("#cmic", el);
  const thumbs = $("#th", el)!;
  const recov = $("#recov", el)!;

  const syncSend = () => {
    const phase = dictationMod?.currentDictationPhase() ?? { kind: "idle" as const };
    send.disabled = !canSendCompose(composePhase, phase, target, ta.value, files.length)
      || micState === "rec"
      || micState === "busy";
    switch (composePhase.kind) {
      case "editing": send.textContent = "Send"; break;
      case "uploading": send.textContent = "Uploading…"; break;
      case "sending": send.textContent = "Sending…"; break;
      default: { const _exhaustive: never = composePhase; return _exhaustive; }
    }
  };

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
    thumbs.innerHTML = files.map((f) => {
      const cls = f.state.kind === "uploading" ? "up" : f.state.kind === "error" ? "err" : "";
      return `<div class="thumb ${cls}" data-pid="${f.id}">
        <img src="${f.url}" alt="">${f.state.kind === "uploading" ? `<span class="tspin">${I.spin}</span>` : ""}
        <button class="x" type="button" data-rm="${f.id}" aria-label="Remove">×</button></div>`;
    }).join("");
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
    ta.value = appendDraftText(ta.value, text);
    localStorage.setItem(dk, ta.value);
    ta.scrollTop = ta.scrollHeight;
    syncSend();
    drawRecover();
  };

  recov.addEventListener("click", async (e) => {
    const act = ((e.target as HTMLElement).closest("[data-recov]") as HTMLElement | null)?.dataset.recov;
    if (!act) return;
    if (act === "retry" && ui) { void loadDictation().then((d) => d.retryMicAudio(ui!, onText, dictHost)); return; }
    if (act === "discard" && ui) { await loadDictation().then((d) => d.discardMicAudio(ui!, dictHost)); return; }
    if (act === "repaste") {
      const last = loadLastMsg();
      if (!last) return;
      ta.value = appendDraftText(ta.value, last);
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
      target,
      onState(next) {
        micState = next;
        syncSend();
        drawRecover();
      },
    };
    void loadDictation().then((d) => { if (ui && ui.btn.isConnected) d.attachMic(ui, onText, dictHost); });
    cmic.onclick = () => {
      if (dictationMod && Date.now() - dictationMod.lastTranscribeEnd() < 400) return;
      ta.blur();
      void loadDictation().then((d) => { if (ui && ui.btn.isConnected) void d.startMic(ui, onText, dictHost); });
    };
    ui.stopBtn.onclick = () => { dictationMod?.stopRecordingNow(); };
    ui.cancelBtn.onclick = () => { if (ui) dictationMod?.cancelMic(ui); };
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
        state: {
          kind: "uploading",
          promise: import("./shrink.ts").then(({ shrink }) => shrink(f)).then((data) => post("put", { terminal: addr, name, data })).then((r) => {
            item.state = { kind: "ready", path: r.path as string };
            drawThumbs();
            return r.path as string;
          }, (err) => {
            item.state = { kind: "error", message: (err as Error).message || "Upload failed" };
            drawThumbs();
            throw err;
          }),
        },
      };
      files.push(item);
    }
    drawThumbs();
  };

  send.onclick = async () => {
    if (composePhase.kind !== "editing" || send.disabled) return;
    const hasPending = files.some((f) => f.state.kind === "uploading");
    composePhase = hasPending ? { kind: "uploading" } : { kind: "sending" };
    syncSend();
    try {
      const paths = files.length
        ? await Promise.all(files.map((f) => {
            switch (f.state.kind) {
              case "ready": return Promise.resolve(f.state.path);
              case "uploading": return f.state.promise;
              case "error": return Promise.reject(new Error(f.state.message));
              default: { const _exhaustive: never = f.state; return _exhaustive; }
            }
          }))
        : [];
      composePhase = { kind: "sending" };
      syncSend();
      const full = [ta.value.trim(), ...paths].filter(Boolean).join(" ");
      if (full) {
        saveLastMsg(full);
        await deliver(full);
      }
      localStorage.removeItem(dk);
      close();
    } catch (err) {
      toast(`Could not send: ${(err as Error).message}`);
      composePhase = { kind: "editing" };
      syncSend();
    }
  };
}

// ---------- reports (lazy chunk) ----------
const reportsDeps = () => ({ app, esc, toast, back, themeName, icons: { search: I.search, spin: I.spin, back: I.back, open: I.open } });
function viewReports(r: Route) {
  const main = page("reports", "Reports");
  const scroller = $("#pg")!;
  let disposed = false;
  void import("./reports-view.ts").then(({ mountReportsView }) => { if (!disposed) mountReportsView(main, scroller, r.q, reportsDeps()); });
  return () => { disposed = true; };
}
function viewGroup(r: Route) {
  const main = page("", "Report", "", "/reports");
  let disposed = false;
  void import("./reports-view.ts").then(({ mountGroupView }) => { if (!disposed) mountGroupView(main, r.arg, reportsDeps()); });
  return () => { disposed = true; };
}
function viewFile(r: Route) {
  let disposed = false;
  void import("./reports-view.ts").then(({ mountFileView }) => { if (!disposed) mountFileView(r.q, reportsDeps()); });
  return () => { disposed = true; };
}

// ---------- settings (lazy chunk) ----------
function viewSettings() {
  const main = page("", "Settings", "", "/inbox");
  let disposed = false;
  let cleanup: (() => void) | null = null;
  void import("./settings.ts").then(({ mountSettingsView }) => {
    if (disposed) return;
    cleanup = mountSettingsView({
      main, getState: () => S, getMe: () => ME, settings, save, listeners, meListeners, esc, toast, sheet,
      cachedReportsCount: () => "…",
      loadReportsCount: async (fresh = false) => {
        const { reportsData } = await import("./reports-view.ts");
        const d = await reportsData(fresh);
        return `${d.roots.length} folders · ${d.groups.length} reports`;
      },
    });
  });
  return () => { disposed = true; cleanup?.(); };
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
