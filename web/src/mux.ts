// Single persistent multiplexed WebSocket for live state, server config, and terminal channels.
import type { State, Me } from "./model.ts";
import { encodeMuxFrame, decodeMuxFrame } from "../../shared/mux.ts";

export type MeInfo = Me & {
  login?: string;
  device?: string;
  core?: string | null;
  up?: boolean;
  features: { app: boolean; dictate: boolean; botRead: boolean };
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
  reattach(cols: number, rows: number): void;
  close(): void;
};

type ChannelEntry = {
  id: number;
  params: AttachParams;
  cb: ChannelCallbacks;
  focused: boolean;
};

type PendingAck = {
  resolve: (res: PasteResult) => void;
  timer: number;
};

const PASTE_TIMEOUT_MS = 2500;
const PONG_TIMEOUT_MS = 2500;
const CONNECT_TIMEOUT_MS = 4500;
const FALLBACK_DELAY_MS = 450;
const STALE_MS = 45_000;

let ws: WebSocket | null = null;
let retry = 0;
let retryTimer = 0;
let connectTimer = 0;
let fallbackTimer = 0;
let pongTimer = 0;
let livenessTimer = 0;
let lastRx = 0;
let lastStateAt = 0;
let refreshing = false;
let nextId = 1;
let nextReq = 1;
const channels = new Map<number, ChannelEntry>();
const pendingAcks = new Map<number, PendingAck>();
let handlers: {
  onMe(me: MeInfo): void;
  onState(state: State): void;
  onDisconnect(): void;
} | null = null;

function sendJson(obj: unknown): boolean {
  if (ws?.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify(obj));
  return true;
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

/** Fast HTTP fallback when /ws/mux is slow to handshake or resume on mobile. */
export async function refreshState(): Promise<boolean> {
  if (refreshing || !handlers) return false;
  refreshing = true;
  const before = lastStateAt;
  try {
    const r = await fetch("/api/state", { cache: "no-store" });
    if (!r.ok) return false;
    const data = await r.json() as State;
    if (data && Array.isArray(data.spaces) && lastStateAt === before) {
      lastStateAt = Date.now();
      handlers.onState(data);
    }
    return true;
  } catch {
    return false;
  } finally {
    refreshing = false;
  }
}

function scheduleFallback() {
  if (fallbackTimer) return;
  const started = lastStateAt;
  fallbackTimer = window.setTimeout(() => {
    fallbackTimer = 0;
    if (lastStateAt === started) void refreshState();
  }, FALLBACK_DELAY_MS);
}

function forceReconnect() {
  clearConnectTimer();
  clearTimeout(pongTimer);
  pongTimer = 0;
  const sock = ws;
  if (sock) {
    ws = null;
    try { sock.close(); } catch {}
    rejectPendingAcks("Connection reset");
    handlers?.onDisconnect();
    for (const entry of channels.values()) entry.cb.onReconnect();
  }
  retry = 0;
  connect();
}

export function reconnectMux() {
  forceReconnect();
  void refreshState();
}

function probeSocket() {
  if (!ws || ws.readyState > WebSocket.OPEN) {
    retry = 0;
    connect();
    scheduleFallback();
    return;
  }
  if (ws.readyState === WebSocket.CONNECTING) {
    if (!connectTimer) {
      const sock = ws;
      connectTimer = window.setTimeout(() => {
        connectTimer = 0;
        if (ws === sock && sock.readyState === WebSocket.CONNECTING) forceReconnect();
      }, CONNECT_TIMEOUT_MS);
    }
    scheduleFallback();
    return;
  }
  if (pongTimer) return;
  if (Date.now() - lastStateAt > 2000) scheduleFallback();
  if (!sendJson({ t: "ping" })) return;
  pongTimer = window.setTimeout(() => {
    pongTimer = 0;
    forceReconnect();
  }, PONG_TIMEOUT_MS);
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

function connect() {
  clearTimeout(retryTimer);
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const proto = location.protocol === "https:" ? "wss" : "ws";
  const sock = new WebSocket(`${proto}://${location.host}/ws/mux`);
  sock.binaryType = "arraybuffer";
  ws = sock;
  clearConnectTimer();
  connectTimer = window.setTimeout(() => {
    connectTimer = 0;
    if (ws === sock && sock.readyState === WebSocket.CONNECTING) forceReconnect();
  }, CONNECT_TIMEOUT_MS);

  sock.onopen = () => {
    if (ws !== sock) return;
    clearConnectTimer();
    retry = 0;
    lastRx = Date.now();
    scheduleFallback();
    for (const entry of channels.values()) {
      entry.cb.onReconnect();
      sendAttach(entry);
    }
  };

  sock.onmessage = (e) => {
    if (ws !== sock) return;
    lastRx = Date.now();
    if (pongTimer) { clearTimeout(pongTimer); pongTimer = 0; }
    if (typeof e.data !== "string") {
      const frame = decodeMuxFrame(new Uint8Array(e.data as ArrayBuffer));
      if (frame) channels.get(frame.id)?.cb.onData(frame.payload);
      return;
    }
    let m: any;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "state" && m.data) {
      lastStateAt = Date.now();
      clearFallbackTimer();
      handlers?.onState(m.data as State);
      return;
    }
    if (m.t === "me" && m.data) { handlers?.onMe(m.data as MeInfo); return; }
    if (m.t === "ping" || m.t === "pong") return;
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
      ch.cb.onAttached();
      if (!ch.focused) sendJson({ t: "focus", id: ch.id, on: false });
    } else if (m.t === "closed") ch.cb.onClosed(m.why);
    else if (m.t === "error") ch.cb.onError(String(m.message ?? "Attach failed"));
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    ws = null;
    clearConnectTimer();
    clearTimeout(pongTimer);
    pongTimer = 0;
    rejectPendingAcks("Connection closed");
    handlers?.onDisconnect();
    for (const entry of channels.values()) entry.cb.onReconnect();
    const delay = Math.min(4000, 200 * 2 ** retry++);
    retryTimer = window.setTimeout(connect, delay);
  };
}

export function startMux(h: NonNullable<typeof handlers>) {
  handlers = h;
  connect();
  scheduleFallback();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") probeSocket();
  });
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) probeSocket();
  });
  window.addEventListener("online", () => probeSocket());
  if (!livenessTimer) {
    livenessTimer = window.setInterval(() => {
      if (document.visibilityState !== "visible" || !ws || ws.readyState !== WebSocket.OPEN) return;
      if (lastRx && Date.now() - lastRx > STALE_MS) probeSocket();
    }, 15_000);
  }
}

export function openChannel(params: AttachParams, cb: ChannelCallbacks): MuxChannel {
  const id = nextId++;
  const entry: ChannelEntry = { id, params: { ...params }, cb, focused: true };
  channels.set(id, entry);
  if (ws?.readyState === WebSocket.OPEN) sendAttach(entry);
  else if (!ws || ws.readyState > WebSocket.OPEN) connect();

  return {
    id,
    send(bytes) {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(encodeMuxFrame(id, bytes));
    },
    paste(data, enter) {
      if (ws?.readyState !== WebSocket.OPEN) {
        probeSocket();
        return Promise.resolve({ ok: false, error: "Connection is reconnecting" });
      }
      const req = nextReq++;
      return new Promise<PasteResult>((resolve) => {
        const timer = window.setTimeout(() => {
          pendingAcks.delete(req);
          forceReconnect();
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
    reattach(cols, rows) {
      entry.params.cols = cols;
      entry.params.rows = rows;
      if (ws?.readyState === WebSocket.OPEN) sendAttach(entry);
      else probeSocket();
    },
    close() {
      if (!channels.delete(id)) return;
      sendJson({ t: "detach", id });
    },
  };
}
