// Single persistent multiplexed WebSocket for live state, server config, and terminal channels.
import type { State, Me } from "./model.ts";
import { encodeMuxFrame, decodeMuxFrame } from "../../shared/mux.ts";

export type MeInfo = Me & {
  login?: string;
  device?: string;
  core?: string | null;
  up?: boolean;
  features: { app: boolean; dictate: boolean; botRead: boolean; intake?: boolean };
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
const PONG_TIMEOUT_MS = 3500;
const CONNECT_TIMEOUT_MS = 5000;
const RESUME_CONNECT_GRACE_MS = 3500;
const FOCUS_FRESH_RX_MS = 4000;
const FETCH_TIMEOUT_MS = 4000;
const FALLBACK_DELAY_MS = 450;
const LIVENESS_MS = 5_000;
const STALE_MS = 30_000;
const DIAG_MAX = 40;
const DIAG_KEY = "hm.diag";

let ws: WebSocket | null = null;
let retry = 0;
let retryTimer = 0;
let connectTimer = 0;
let connectStartedAt = 0;
let openedAt = 0;
let fallbackTimer = 0;
let pongTimer = 0;
let pongMisses = 0;
let pingSentAt = 0;
let lastRttMs: number | null = null;
let reconnects = 0;
let everOpened = false;
let livenessTimer = 0;
let lastRx = 0;
let lastStateAt = 0;
let lastResumeAt = 0;
let wasHidden = false;
let disconnected = true;
let refreshCtrl: AbortController | null = null;
let nextId = 1;
let nextReq = 1;
const channels = new Map<number, ChannelEntry>();
const pendingAcks = new Map<number, PendingAck>();
let handlers: {
  onMe(me: MeInfo): void;
  onState(state: State): void;
  onDisconnect(): void;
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
  const state = ws?.readyState === WebSocket.OPEN ? "open" : ws?.readyState === WebSocket.CONNECTING ? "connecting" : "closed";
  return { state, reconnects, lastRttMs };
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
  pongMisses = 0;
  pingSentAt = 0;
}

function notifyChannelsReconnect() {
  for (const entry of channels.values()) {
    if (entry.reconnecting) continue;
    entry.reconnecting = true;
    entry.cb.onReconnect();
  }
}

function scheduleRetry() {
  clearRetryTimer();
  const delay = Math.min(4000, 200 * 2 ** retry++);
  retryTimer = window.setTimeout(() => {
    retryTimer = 0;
    connect("retry");
  }, delay);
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
  const before = lastStateAt;
  const startedAt = Date.now();
  try {
    const r = await fetch("/api/state", { cache: "no-store", signal: ctrl.signal });
    if (!r.ok) { recordMuxEvent("http.err", `${r.status}`); return false; }
    const data = await r.json() as State;
    if (data && Array.isArray(data.spaces) && (lastStateAt === before || disconnected)) {
      lastStateAt = Date.now();
      disconnected = !data.up;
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

function scheduleFallback() {
  if (fallbackTimer) return;
  const started = lastStateAt;
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = 0;
    if (lastStateAt === started || disconnected) void refreshState();
  }, FALLBACK_DELAY_MS);
}

function forceReconnect(reason = "reset") {
  clearRetryTimer();
  clearConnectTimer();
  clearPongTimer();
  recordMuxEvent("force_reconnect", reason);
  const sock = ws;
  if (sock) {
    ws = null;
    openedAt = 0;
    disconnected = true;
    try { sock.close(); } catch {}
    rejectPendingAcks("Connection reset");
    handlers?.onDisconnect();
    notifyChannelsReconnect();
  }
  retry = 0;
  connect(reason);
}

export function reconnectMux() {
  forceReconnect("manual");
  void refreshState(true);
}

function sendProbePing(fromResume: boolean) {
  pingSentAt = Date.now();
  if (!sendJson({ t: "ping" })) {
    forceReconnect("ping_send_failed");
    return;
  }
  pongTimer = window.setTimeout(() => {
    pongTimer = 0;
    pongMisses++;
    recordMuxEvent("pong.miss", `${pongMisses}`);
    // Tolerate one missed liveness ping during transient Tailscale rebinds before tearing down an open socket.
    if (!fromResume && pongMisses < 2 && ws?.readyState === WebSocket.OPEN) {
      sendProbePing(false);
      return;
    }
    forceReconnect(fromResume ? "resume_pong" : "pong");
  }, PONG_TIMEOUT_MS);
}

function probeSocket(fromResume = false, trigger = "liveness") {
  if (!ws || ws.readyState > WebSocket.OPEN) {
    recordMuxEvent("probe.reconnect", `${trigger} closed`);
    retry = 0;
    connect(trigger);
    if (fromResume) void refreshState(true);
    else scheduleFallback();
    return;
  }
  if (ws.readyState === WebSocket.CONNECTING) {
    if (fromResume && Date.now() - connectStartedAt > RESUME_CONNECT_GRACE_MS) {
      forceReconnect(`${trigger}_stale_connecting`);
      void refreshState(true);
      return;
    }
    if (!connectTimer) {
      const sock = ws;
      connectTimer = window.setTimeout(() => {
        connectTimer = 0;
        if (ws === sock && sock.readyState === WebSocket.CONNECTING) forceReconnect("connect_timeout");
      }, CONNECT_TIMEOUT_MS);
    }
    if (fromResume) void refreshState(true);
    else scheduleFallback();
    return;
  }
  if (fromResume && pongTimer) {
    clearPongTimer();
  }
  if (pongTimer) return;
  if (fromResume && (disconnected || Date.now() - lastStateAt > 2000)) void refreshState(true);
  else if (disconnected || Date.now() - lastStateAt > 2000) scheduleFallback();
  recordMuxEvent("probe.ping", trigger);
  sendProbePing(fromResume);
}

function onResume(trigger: "visible" | "focus" | "pageshow" | "online") {
  const now = Date.now();
  if (trigger === "focus" && !wasHidden && !disconnected && ws?.readyState === WebSocket.OPEN && lastRx && now - lastRx < FOCUS_FRESH_RX_MS) {
    return;
  }
  if (now - lastResumeAt < 250) return;
  lastResumeAt = now;
  const hardResume = trigger === "visible" || trigger === "online" || (trigger === "pageshow" && (wasHidden || disconnected));
  wasHidden = false;
  probeSocket(hardResume, trigger);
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

function connect(reason = "init") {
  clearRetryTimer();
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  let sock: WebSocket;
  try {
    sock = new WebSocket(`${proto}://${location.host}/ws/mux`);
  } catch {
    recordMuxEvent("ws.error", `${reason} ctor`);
    scheduleRetry();
    return;
  }
  sock.binaryType = "arraybuffer";
  ws = sock;
  connectStartedAt = Date.now();
  recordMuxEvent("ws.connect", reason);
  clearConnectTimer();
  connectTimer = window.setTimeout(() => {
    connectTimer = 0;
    if (ws === sock && sock.readyState === WebSocket.CONNECTING) forceReconnect("connect_timeout");
  }, CONNECT_TIMEOUT_MS);

  sock.onopen = () => {
    if (ws !== sock) return;
    clearConnectTimer();
    retry = 0;
    openedAt = Date.now();
    lastRx = openedAt;
    if (everOpened) reconnects++;
    everOpened = true;
    recordMuxEvent("ws.open", `${openedAt - connectStartedAt}ms`);
    scheduleFallback();
    for (const entry of channels.values()) {
      sendAttach(entry);
    }
  };

  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastRx = Date.now();
    if (pongTimer) {
      if (pingSentAt) lastRttMs = Math.max(0, lastRx - pingSentAt);
      clearPongTimer();
    }
    if (typeof e.data !== "string") {
      const frame = decodeMuxFrame(new Uint8Array(e.data as ArrayBuffer));
      if (frame) channels.get(frame.id)?.cb.onData(frame.payload);
      return;
    }
    let m: any;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "state" && m.data) {
      const next = m.data as State;
      lastStateAt = Date.now();
      disconnected = !next.up;
      clearFallbackTimer();
      handlers?.onState(next);
      return;
    }
    if (m.t === "me" && m.data) { handlers?.onMe(m.data as MeInfo); return; }
    if (m.t === "ping") {
      // Reply so upstream traffic stays active even while passively reading a terminal.
      sendJson({ t: "pong" });
      return;
    }
    if (m.t === "pong") {
      if (lastRttMs != null) recordMuxEvent("pong.ok", `${lastRttMs}ms`);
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
  };

  sock.onclose = (ev) => {
    if (ws !== sock) return;
    const dur = openedAt ? `${Math.round((Date.now() - openedAt) / 1000)}s` : `${Date.now() - connectStartedAt}ms`;
    recordMuxEvent("ws.close", `code=${ev.code}${ev.reason ? ` ${ev.reason}` : ""} after ${dur}`);
    ws = null;
    openedAt = 0;
    disconnected = true;
    clearConnectTimer();
    clearPongTimer();
    rejectPendingAcks("Connection closed");
    handlers?.onDisconnect();
    notifyChannelsReconnect();
    scheduleRetry();
  };
}

export function startMux(h: NonNullable<typeof handlers>) {
  handlers = h;
  connect("boot");
  scheduleFallback();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") onResume("visible");
    else wasHidden = true;
  });
  window.addEventListener("focus", () => {
    if (document.visibilityState === "visible") onResume("focus");
  });
  window.addEventListener("pageshow", () => {
    if (document.visibilityState === "visible") onResume("pageshow");
  });
  window.addEventListener("online", () => onResume("online"));
  if (!livenessTimer) {
    livenessTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (!ws || ws.readyState > WebSocket.OPEN) {
        if (!retryTimer) { retry = 0; connect("liveness"); }
        if (disconnected) void refreshState();
        return;
      }
      if (ws.readyState === WebSocket.CONNECTING) {
        if (Date.now() - connectStartedAt > CONNECT_TIMEOUT_MS) forceReconnect("liveness_connect_timeout");
        if (disconnected) void refreshState();
        return;
      }
      if (disconnected) {
        probeSocket(false, "liveness_disconnected");
        void refreshState();
        return;
      }
      if (lastRx && Date.now() - lastRx > STALE_MS) probeSocket(false, "liveness_stale");
    }, LIVENESS_MS);
  }
}

export function openChannel(params: AttachParams, cb: ChannelCallbacks): MuxChannel {
  const id = nextId++;
  const entry: ChannelEntry = { id, params: { ...params }, cb, focused: true, reconnecting: false };
  channels.set(id, entry);
  if (ws?.readyState === WebSocket.OPEN) sendAttach(entry);
  else if (!ws || ws.readyState > WebSocket.OPEN) connect("open_channel");

  return {
    id,
    send(bytes) {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(encodeMuxFrame(id, bytes));
    },
    paste(data, enter) {
      if (ws?.readyState !== WebSocket.OPEN) {
        probeSocket(false, "paste");
        return Promise.resolve({ ok: false, error: "Connection is reconnecting" });
      }
      const req = nextReq++;
      return new Promise<PasteResult>((resolve) => {
        const timer = window.setTimeout(() => {
          pendingAcks.delete(req);
          forceReconnect("paste_timeout");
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
      else probeSocket(false, "reattach");
    },
    close() {
      if (!channels.delete(id)) return;
      sendJson({ t: "detach", id });
    },
  };
}
