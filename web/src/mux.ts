// Single persistent multiplexed WebSocket for live state, server config, and terminal channels.
// All connection lifecycle transitions live in pure `mux-state.ts`.
import type { State, Me } from "./model.ts";
import { encodeMuxFrame, decodeMuxFrame } from "../../shared/mux.ts";
import type { NotificationMode, TerminalViewMode } from "../../shared/notifications.ts";
import {
  MUX_TIMINGS,
  deriveConnStatus,
  deriveSocketSummaryState,
  initialMuxSnapshot,
  stepMux,
  type MuxConnStatus,
  type MuxEffect,
  type MuxEvent,
  type MuxSnapshot,
} from "./mux-state.ts";

export type { MuxConnStatus };

export type MeInfo = Me & {
  login?: string;
  device?: string;
  core?: string | null;
  up?: boolean;
  features: { app: boolean; dictate: boolean; botRead: boolean; intake?: boolean };
  defaults?: {
    notifications?: NotificationMode;
    terminalView?: TerminalViewMode;
    inboxReportsLimit?: number;
  };
};

export type AttachParams = {
  terminal: string;
  cols: number;
  rows: number;
  history?: number;
  bg: string;
  fg: string;
};

export type ChannelCallbacks = {
  onAttached(): void;
  onData(bytes: Uint8Array): void;
  onClosed(why: unknown): void;
  onError(message: string): void;
  onReconnect(): void;
  onReset?(): void;
};

export type PasteResult = { ok: boolean; error?: string };

export type MuxChannel = {
  readonly id: number;
  send(bytes: Uint8Array): void;
  paste(data: string, enter: boolean): Promise<PasteResult>;
  resize(cols: number, rows: number): void;
  focus(on: boolean): void;
  setHistory(lines: number): void;
  reattach(cols: number, rows: number, history?: number): void;
  close(): void;
};

export type MuxDiagEvent = {
  at: number;
  ev: string;
  detail?: string;
};

export type MuxStats = {
  state: "open" | "connecting" | "closed";
  reconnects: number;
  lastRttMs: number | null;
};

type ChannelEntry = {
  id: number;
  params: AttachParams;
  cb: ChannelCallbacks;
  focused: boolean;
  reconnecting: boolean;
};

type PendingAck = {
  resolve: (res: PasteResult) => void;
  timer: number;
};

const PASTE_TIMEOUT_MS = 2500;
const CONNECT_TIMEOUT_MS = MUX_TIMINGS.connectTimeoutMs;
const FETCH_TIMEOUT_MS = MUX_TIMINGS.fetchTimeoutMs;
const LIVENESS_MS = MUX_TIMINGS.livenessMs;
const DIAG_MAX = 40;
const DIAG_KEY = "hm.diag";

let mux: MuxSnapshot = initialMuxSnapshot();
let lastStatus: MuxConnStatus | null = null;
let ws: WebSocket | null = null;
let retryTimer = 0;
let connectTimer = 0;
let fallbackTimer = 0;
let pongTimer = 0;
let livenessTimer = 0;
let refreshCtrl: AbortController | null = null;
let nextId = 1;
let nextReq = 1;
const channels = new Map<number, ChannelEntry>();
const pendingAcks = new Map<number, PendingAck>();
let handlers: {
  onMe(me: MeInfo): void;
  onState(state: State): void;
  onDisconnect(): void;
  onStatus?(status: MuxConnStatus): void;
} | null = null;

const diagEvents: MuxDiagEvent[] = (() => {
  try {
    const raw = sessionStorage.getItem(DIAG_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-DIAG_MAX) : [];
  } catch {
    return [];
  }
})();

export function recordMuxEvent(ev: string, detail?: string) {
  diagEvents.push(detail ? { at: Date.now(), ev, detail } : { at: Date.now(), ev });
  if (diagEvents.length > DIAG_MAX) diagEvents.splice(0, diagEvents.length - DIAG_MAX);
  try { sessionStorage.setItem(DIAG_KEY, JSON.stringify(diagEvents)); } catch {}
}

export function muxEvents(): readonly MuxDiagEvent[] {
  return diagEvents;
}

export function clearMuxEvents() {
  diagEvents.length = 0;
  try { sessionStorage.removeItem(DIAG_KEY); } catch {}
}

export function muxStats(): MuxStats {
  const state = ws?.readyState === WebSocket.OPEN
    ? "open"
    : ws?.readyState === WebSocket.CONNECTING
      ? "connecting"
      : deriveSocketSummaryState(mux.phase);
  return { state, reconnects: mux.reconnects, lastRttMs: mux.lastRttMs };
}

export function muxConnStatus(): MuxConnStatus {
  return deriveConnStatus(mux);
}

function emitStatusIfChanged() {
  const next = deriveConnStatus(mux);
  if (next === lastStatus) return;
  lastStatus = next;
  handlers?.onStatus?.(next);
}

function sendJson(obj: unknown): boolean {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(obj));
    return true;
  } catch {
    return false;
  }
}

function rejectPendingAcks(error: string) {
  for (const [req, p] of pendingAcks) {
    clearTimeout(p.timer);
    pendingAcks.delete(req);
    p.resolve({ ok: false, error });
  }
}

function clearConnectTimer() {
  if (connectTimer) { clearTimeout(connectTimer); connectTimer = 0; }
}

function clearFallbackTimer() {
  if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = 0; }
}

function clearRetryTimer() {
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = 0; }
}

function clearPongTimer() {
  if (pongTimer) { clearTimeout(pongTimer); pongTimer = 0; }
}

function notifyChannelsReconnect() {
  for (const entry of channels.values()) {
    if (entry.reconnecting) continue;
    entry.reconnecting = true;
    entry.cb.onReconnect();
  }
}

function sendAttach(entry: ChannelEntry) {
  sendJson({
    t: "attach",
    id: entry.id,
    terminal: entry.params.terminal,
    cols: entry.params.cols,
    rows: entry.params.rows,
    history: entry.params.history ?? 400,
    bg: entry.params.bg,
    fg: entry.params.fg,
  });
}

function teardownSocket(reason: string, notifyDisconnect: boolean) {
  clearConnectTimer();
  clearPongTimer();
  const sock = ws;
  if (!sock) return;
  ws = null;
  recordMuxEvent("force_reconnect", reason);
  try { sock.close(); } catch {}
  rejectPendingAcks("Connection reset");
  if (notifyDisconnect) handlers?.onDisconnect();
  notifyChannelsReconnect();
}

function openSocket(reason: string, timeoutMs: number) {
  clearRetryTimer();
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let sock: WebSocket;
  try {
    sock = new WebSocket(`${proto}://${location.host}/ws/mux`);
  } catch {
    recordMuxEvent("ws.error", `${reason} ctor`);
    dispatch({ kind: "ws_close", reason: "ctor" });
    return;
  }
  sock.binaryType = "arraybuffer";
  ws = sock;
  const startedAt = Date.now();
  recordMuxEvent("ws.connect", reason);
  clearConnectTimer();
  connectTimer = window.setTimeout(() => {
    connectTimer = 0;
    if (ws === sock && sock.readyState === WebSocket.CONNECTING) {
      dispatch({ kind: "connect_timeout" });
    }
  }, timeoutMs || CONNECT_TIMEOUT_MS);

  sock.onopen = () => {
    if (ws !== sock) return;
    clearConnectTimer();
    recordMuxEvent("ws.open", `${Date.now() - startedAt}ms`);
    dispatch({ kind: "ws_open" });
    for (const entry of channels.values()) {
      sendAttach(entry);
    }
  };

  sock.onmessage = (e) => {
    if (ws !== sock) return;
    const wasProbing = mux.phase.kind === "probing";
    if (typeof e.data !== "string") {
      clearPongTimer();
      dispatch({ kind: "ws_rx", isPong: false });
      const frame = decodeMuxFrame(new Uint8Array(e.data as ArrayBuffer));
      if (frame) channels.get(frame.id)?.cb.onData(frame.payload);
      return;
    }
    let m: any;
    try { m = JSON.parse(e.data); } catch { return; }
    clearPongTimer();
    dispatch({ kind: "ws_rx", isPong: m.t === "pong" });
    if (m.t === "pong" && wasProbing && mux.lastRttMs != null) {
      recordMuxEvent("pong.ok", `${mux.lastRttMs}ms`);
      return;
    }
    if (m.t === "state" && m.data) {
      const next = m.data as State;
      dispatch({ kind: "state_rx", up: !!next.up, source: "ws" });
      handlers?.onState(next);
      return;
    }
    if (m.t === "me" && m.data) { handlers?.onMe(m.data as MeInfo); return; }
    if (m.t === "ping") {
      // Reply so upstream traffic stays active even while passively reading a terminal.
      sendJson({ t: "pong" });
      return;
    }
    if (m.t === "ack") {
      const req = Number(m.req);
      const pending = pendingAcks.get(req);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAcks.delete(req);
        pending.resolve(m.ok ? { ok: true } : { ok: false, error: String(m.error ?? "Terminal is not ready") });
      }
      return;
    }
    const ch = channels.get(Number(m.id));
    if (!ch) return;
    if (m.t === "attached") {
      ch.reconnecting = false;
      ch.cb.onAttached();
      if (!ch.focused) sendJson({ t: "focus", id: ch.id, on: false });
    } else if (m.t === "closed") ch.cb.onClosed(m.why);
    else if (m.t === "error") ch.cb.onError(String(m.message ?? "Attach failed"));
    else if (m.t === "reset") ch.cb.onReset?.();
  };

  sock.onclose = (ev) => {
    if (ws !== sock) return;
    const dur = mux.phase.kind === "open" || mux.phase.kind === "probing"
      ? `${Math.round((Date.now() - mux.phase.openedAt) / 1000)}s`
      : `${Date.now() - startedAt}ms`;
    recordMuxEvent("ws.close", `code=${ev.code}${ev.reason ? ` ${ev.reason}` : ""} after ${dur}`);
    ws = null;
    clearConnectTimer();
    clearPongTimer();
    rejectPendingAcks("Connection closed");
    dispatch({ kind: "ws_close", reason: `code=${ev.code}` });
  };
}

/** Fast HTTP fallback when /ws/mux is slow to handshake or resume on mobile. */
export async function refreshState(force = false): Promise<boolean> {
  if (!handlers) return false;
  if (refreshCtrl) {
    if (!force) return false;
    refreshCtrl.abort();
    refreshCtrl = null;
  }
  const ctrl = new AbortController();
  refreshCtrl = ctrl;
  const abortTimer = window.setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  const before = mux.lastStateAt;
  const startedAt = Date.now();
  try {
    const r = await fetch(`/api/state?_=${startedAt}`, { cache: "no-store", signal: ctrl.signal });
    if (!r.ok) { recordMuxEvent("http.err", `${r.status}`); return false; }
    const data = await r.json() as State;
    if (data && Array.isArray(data.spaces) && (mux.lastStateAt === before || !mux.coreUp)) {
      dispatch({ kind: "state_rx", up: !!data.up, source: "http" });
      handlers.onState(data);
    }
    recordMuxEvent("http.ok", `${Date.now() - startedAt}ms`);
    return true;
  } catch {
    recordMuxEvent("http.err", `${Date.now() - startedAt}ms`);
    return false;
  } finally {
    clearTimeout(abortTimer);
    if (refreshCtrl === ctrl) refreshCtrl = null;
  }
}

function runEffect(effect: MuxEffect) {
  switch (effect.kind) {
    case "open_socket":
      openSocket(effect.reason, effect.timeoutMs);
      return;
    case "replace_socket":
      teardownSocket(effect.reason, effect.notifyDisconnect);
      openSocket(effect.reason, effect.timeoutMs);
      return;
    case "send_ping": {
      clearPongTimer();
      recordMuxEvent("probe.ping", effect.trigger);
      if (!sendJson({ t: "ping" })) {
        dispatch({ kind: "pong_timeout" });
        return;
      }
      pongTimer = window.setTimeout(() => {
        pongTimer = 0;
        recordMuxEvent("pong.miss", effect.hard ? "hard" : "soft");
        dispatch({ kind: "pong_timeout" });
      }, effect.timeoutMs);
      return;
    }
    case "schedule_retry": {
      clearRetryTimer();
      retryTimer = window.setTimeout(() => {
        retryTimer = 0;
        dispatch({ kind: "retry_timer" });
      }, effect.delayMs);
      return;
    }
    case "fetch_state":
      void refreshState(effect.force);
      return;
    case "schedule_fallback": {
      if (fallbackTimer) return;
      const started = mux.lastStateAt;
      fallbackTimer = window.setTimeout(() => {
        fallbackTimer = 0;
        if (mux.lastStateAt === started || !mux.coreUp) void refreshState(false);
      }, effect.delayMs);
      return;
    }
    case "clear_fallback":
      clearFallbackTimer();
      return;
    case "notify_channels_reconnect":
      notifyChannelsReconnect();
      return;
    case "notify_disconnect":
      handlers?.onDisconnect();
      return;
    default: {
      const _exhaustive: never = effect;
      return _exhaustive;
    }
  }
}

function dispatch(event: MuxEvent) {
  const { state, effects } = stepMux(mux, event, Date.now());
  mux = state;
  for (const eff of effects) runEffect(eff);
  emitStatusIfChanged();
}

export function reconnectMux() {
  dispatch({ kind: "manual_reconnect" });
}

export function startMux(h: NonNullable<typeof handlers>) {
  handlers = h;
  dispatch({ kind: "boot" });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") dispatch({ kind: "resume", trigger: "visible" });
    else dispatch({ kind: "visibility_hidden" });
  });
  window.addEventListener("focus", () => {
    if (document.visibilityState === "visible") dispatch({ kind: "resume", trigger: "focus" });
  });
  window.addEventListener("pageshow", (ev) => {
    if (document.visibilityState !== "visible") return;
    dispatch({ kind: "resume", trigger: ev.persisted ? "pageshow_persisted" : "pageshow" });
  });
  window.addEventListener("online", () => dispatch({ kind: "resume", trigger: "online" }));
  if (!livenessTimer) {
    livenessTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      // Reconcile if the browser dropped the socket without firing onclose.
      if ((mux.phase.kind === "open" || mux.phase.kind === "probing") && (!ws || ws.readyState > WebSocket.OPEN)) {
        ws = null;
        dispatch({ kind: "ws_close", reason: "liveness_closed" });
        return;
      }
      dispatch({ kind: "liveness_tick" });
    }, LIVENESS_MS);
  }
}

export function openChannel(params: AttachParams, cb: ChannelCallbacks): MuxChannel {
  const id = nextId++;
  const entry: ChannelEntry = { id, params: { ...params }, cb, focused: true, reconnecting: false };
  channels.set(id, entry);
  if (ws?.readyState === WebSocket.OPEN) sendAttach(entry);
  else dispatch({ kind: "ensure_connected", reason: "open_channel" });

  return {
    id,
    send(bytes) {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(encodeMuxFrame(id, bytes));
    },
    paste(data, enter) {
      if (ws?.readyState !== WebSocket.OPEN) {
        dispatch({ kind: "ensure_connected", reason: "paste" });
        return Promise.resolve({ ok: false, error: "Connection is reconnecting" });
      }
      const req = nextReq++;
      return new Promise<PasteResult>((resolve) => {
        const timer = window.setTimeout(() => {
          pendingAcks.delete(req);
          dispatch({ kind: "paste_timeout" });
          resolve({ ok: false, error: "Terminal did not respond" });
        }, PASTE_TIMEOUT_MS);
        pendingAcks.set(req, { resolve, timer });
        if (!sendJson({ t: "paste", id, req, data, enter })) {
          clearTimeout(timer);
          pendingAcks.delete(req);
          resolve({ ok: false, error: "Connection is not open" });
        }
      });
    },
    resize(cols, rows) {
      entry.params.cols = cols;
      entry.params.rows = rows;
      sendJson({ t: "resize", id, cols, rows });
    },
    focus(on) {
      entry.focused = on;
      sendJson({ t: "focus", id, on });
    },
    setHistory(lines) {
      entry.params.history = lines;
    },
    reattach(cols, rows, history) {
      entry.params.cols = cols;
      entry.params.rows = rows;
      if (history != null) entry.params.history = history;
      if (ws?.readyState === WebSocket.OPEN) sendAttach(entry);
      else dispatch({ kind: "ensure_connected", reason: "reattach" });
    },
    close() {
      if (!channels.delete(id)) return;
      sendJson({ t: "detach", id });
    },
  };
}
