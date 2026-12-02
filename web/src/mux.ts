// Single persistent multiplexed WebSocket for live state, server config, and terminal channels.
import type { State, Me } from "./model.ts";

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

export type MuxChannel = {
  readonly id: number;
  send(bytes: Uint8Array): void;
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

let ws: WebSocket | null = null;
let retry = 0;
let retryTimer = 0;
let nextId = 1;
const channels = new Map<number, ChannelEntry>();
let handlers: {
  onMe(me: MeInfo): void;
  onState(state: State): void;
  onDisconnect(): void;
} | null = null;

function sendJson(obj: unknown) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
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

  sock.onopen = () => {
    retry = 0;
    for (const entry of channels.values()) {
      entry.cb.onReconnect();
      sendAttach(entry);
    }
  };

  sock.onmessage = (e) => {
    if (typeof e.data !== "string") {
      const buf = new Uint8Array(e.data as ArrayBuffer);
      if (buf.byteLength < 5) return;
      const id = new DataView(buf.buffer, buf.byteOffset, 4).getUint32(0, true);
      channels.get(id)?.cb.onData(buf.subarray(4));
      return;
    }
    let m: any;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.t === "state" && m.data) { handlers?.onState(m.data as State); return; }
    if (m.t === "me" && m.data) { handlers?.onMe(m.data as MeInfo); return; }
    if (m.t === "ping") return;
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
    handlers?.onDisconnect();
    for (const entry of channels.values()) entry.cb.onReconnect();
    const delay = Math.min(4000, 200 * 2 ** retry++);
    retryTimer = window.setTimeout(connect, delay);
  };
}

export function startMux(h: NonNullable<typeof handlers>) {
  handlers = h;
  connect();
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (!ws || ws.readyState > WebSocket.OPEN)) {
      retry = 0;
      connect();
    }
  });
  window.addEventListener("online", () => { retry = 0; connect(); });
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
      const out = new Uint8Array(4 + bytes.length);
      new DataView(out.buffer).setUint32(0, id, true);
      out.set(bytes, 4);
      ws.send(out);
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
    },
    close() {
      if (!channels.delete(id)) return;
      sendJson({ t: "detach", id });
    },
  };
}
