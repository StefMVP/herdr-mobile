// Live terminal: xterm.js over the multiplexed WebSocket, with a warm LRU pool
// for instant switching and native-feeling touch inertia scrolling.
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { openChannel, recordMuxEvent, type MuxChannel, type PasteResult } from "./mux.ts";
import { formatPastePayload } from "../../shared/mux.ts";
import { accumulateWheelLines, captureScroll, drainScrollBatch, findRestoredViewportY, inertiaStep, mouseWheelCell, reattachHistoryLines, type ScrollSnapshot } from "../../shared/scroll.ts";
import { computeSheetViewport } from "./ui-state.ts";

const KEYS: Record<string, string> = {
  esc: "\x1b", tab: "\t", stab: "\x1b[Z", enter: "\r", up: "\x1b[A", down: "\x1b[B", right: "\x1b[C", left: "\x1b[D", "ctrl+c": "\x03", "/": "/",
};

export type Term = {
  key(name: string): void;
  paste(text: string, enter: boolean): Promise<PasteResult>;
  setMod(mod: "ctrl" | "alt", on: boolean, used: () => void): void;
  toggleKeyboard(): boolean;
  closeKeyboard(): void;
  focusStream(on: boolean): void;
  lockScroll(): () => void;
  dispose(): void;
};

const DARK_THEME: ITheme = {
  background: "#1f2026", foreground: "#e6e6ea", cursor: "#e6e6ea", cursorAccent: "#1f2026", selectionBackground: "#3a4a75",
  black: "#2a2b33", red: "#ff7a72", green: "#7bd88f", yellow: "#f0c674", blue: "#8fb2ff", magenta: "#b4a2ff", cyan: "#7dd3e0", white: "#c9c9d1",
  brightBlack: "#6b6c78", brightRed: "#ff9a93", brightGreen: "#9be3a9", brightYellow: "#ffd98e", brightBlue: "#aac4ff", brightMagenta: "#c9bbff", brightCyan: "#9fe2ec", brightWhite: "#ffffff",
};
const LIGHT_THEME: ITheme = {
  background: "#ffffff", foreground: "#1d2127", cursor: "#1d2127", cursorAccent: "#ffffff", selectionBackground: "#cfe0ff",
  black: "#1d2127", red: "#c0262d", green: "#1a7f37", yellow: "#9a6700", blue: "#0b5cd5", magenta: "#8250df", cyan: "#0e7490", white: "#6e7781",
  brightBlack: "#57606a", brightRed: "#d1242f", brightGreen: "#1f883d", brightYellow: "#b35900", brightBlue: "#1f6feb", brightMagenta: "#a475f9", brightCyan: "#0891b2", brightWhite: "#8c959f",
};

export function resolveTermTheme(theme: "dark" | "light" | ITheme): ITheme {
  return theme === "dark" ? DARK_THEME : theme === "light" ? LIGHT_THEME : theme;
}

type Opts = {
  links: RegExp;
  wide: boolean;
  cols: number;
  rows: number;
  fontSize: number;
  theme: "dark" | "light" | ITheme;
  onNote(s: string): void;
  onLink(url: string): void;
  onKeyboard?(open: boolean): void;
};

export type TermLifecycle =
  | { kind: "detached"; fresh: boolean }
  | { kind: "attached"; fresh: boolean }
  | { kind: "destroyed" };

type Pooled = {
  key: string;
  addr: string;
  host: HTMLElement;
  term: Terminal;
  fit: FitAddon;
  input: HTMLTextAreaElement | null;
  channel: MuxChannel;
  lifecycle: TermLifecycle;
  savedScroll: ScrollSnapshot | null;
  restoreScroll: ScrollSnapshot | null;
  restoreUntil: number;
  reattachTimer: number;
  reattachTry: number;
  lastNote: string;
  cellH: number;
  wide: boolean;
  cols: number;
  rows: number;
  sentCols: number;
  sentRows: number;
  links: RegExp;
  mods: { ctrl: null | (() => void); alt: null | (() => void) };
  onNote: (s: string) => void;
  onLink: (url: string) => void;
  onKeyboard?: (open: boolean) => void;
  raw: (s: string) => void;
  measureCell: () => void;
  resizeToFit: () => { cols: number; rows: number };
  sendResize: (cols: number, rows: number) => void;
  destroy: () => void;
};

const POOL_MAX = 4;
const pool = new Map<string, Pooled>();
const enc = new TextEncoder();

export function evictTerm(addr: string) {
  for (const [k, p] of pool) {
    if (p.addr === addr) {
      pool.delete(k);
      p.destroy();
    }
  }
}

export function clearTermPool() {
  for (const p of pool.values()) p.destroy();
  pool.clear();
}

function createPooled(poolKey: string, addr: string, wrap: HTMLElement, o: Opts): Pooled {
  const host = document.createElement("div");
  host.className = "thost";
  wrap.prepend(host);

  const resolvedTheme = resolveTermTheme(o.theme);
  const term = new Terminal({
    fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, "JetBrains Mono", monospace',
    fontSize: o.fontSize, lineHeight: 1.18, scrollback: 5000, cursorBlink: false, allowProposedApi: true, theme: resolvedTheme,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(host);
  const input = host.querySelector("textarea") as HTMLTextAreaElement | null;
  input?.setAttribute("inputmode", "none");
  let rect = { left: 0, top: 0, width: 1, height: 1 };

  const p: Pooled = {
    key: poolKey,
    addr,
    host,
    term,
    fit,
    input,
    channel: null as unknown as MuxChannel,
    lifecycle: { kind: "detached", fresh: true },
    savedScroll: null,
    restoreScroll: null,
    restoreUntil: 0,
    reattachTimer: 0,
    reattachTry: 0,
    lastNote: "Connecting…",
    cellH: Math.max(12, o.fontSize * 1.18),
    wide: o.wide,
    cols: o.cols,
    rows: o.rows,
    sentCols: 0,
    sentRows: 0,
    links: o.links,
    mods: { ctrl: null, alt: null },
    onNote: o.onNote,
    onLink: o.onLink,
    onKeyboard: o.onKeyboard,
    raw: (s: string) => p.channel.send(enc.encode(s)),
    measureCell: () => {
      const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
      const h = screen?.clientHeight || host.clientHeight;
      if (h > 0 && term.rows > 0) p.cellH = h / term.rows;
      const r = (screen ?? host).getBoundingClientRect();
      if (r.width > 0 && r.height > 0) rect = { left: r.left, top: r.top, width: r.width, height: r.height };
    },
    resizeToFit: () => {
      const resizePreservingScroll = (cols: number, rows: number) => {
        if (term.cols === cols && term.rows === rows) return;
        const buf = term.buffer.active;
        const isNormal = buf.type === "normal";
        const wasAtBottom = buf.viewportY >= buf.baseY;
        const savedY = buf.viewportY;
        term.resize(cols, rows);
        if (isNormal) {
          if (wasAtBottom) term.scrollToBottom();
          else term.scrollToLine(Math.min(savedY, term.buffer.active.baseY));
        }
      };
      if (p.wide) {
        resizePreservingScroll(p.cols, p.rows);
        p.measureCell();
        return { cols: p.cols, rows: p.rows };
      }
      const d = fit.proposeDimensions();
      const cols = Math.max(30, d?.cols ?? 60), rows = Math.max(8, d?.rows ?? 30);
      resizePreservingScroll(cols, rows);
      p.measureCell();
      return { cols, rows };
    },
    sendResize: (cols: number, rows: number) => {
      if (p.lifecycle.kind !== "attached" || (cols === p.sentCols && rows === p.sentRows)) return;
      p.sentCols = cols;
      p.sentRows = rows;
      p.channel.resize(cols, rows);
    },
    destroy: () => {
      p.lifecycle = { kind: "destroyed" };
      clearTimeout(p.reattachTimer);
      stopInertia();
      stopScrollBatch();
      p.channel.close();
      term.dispose();
      host.remove();
    },
  };

  const send = (d: string) => {
    if (p.mods.ctrl && d.length === 1) {
      const c = d.toLowerCase().charCodeAt(0);
      if (c >= 97 && c <= 122) d = String.fromCharCode(c - 96);
      p.mods.ctrl(); p.mods.ctrl = null;
    }
    if (p.mods.alt) { d = "\x1b" + d; p.mods.alt(); p.mods.alt = null; }
    p.raw(d);
  };
  term.onData(send);
  term.onBinary((d) => p.channel.send(Uint8Array.from(d, (c) => c.charCodeAt(0))));
  term.registerLinkProvider({
    provideLinks(y, cb) {
      const line = term.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
      const re = new RegExp(p.links.source, "g");
      const out: any[] = [];
      for (let m; (m = re.exec(line)); ) {
        const text = m[0].replace(/[.,;:)\]]+$/, "");
        out.push({ text, range: { start: { x: m.index + 1, y }, end: { x: m.index + text.length, y } }, activate: () => p.onLink(text) });
      }
      cb(out);
    },
  });

  // Zero-reflow touch + wheel scroll with frame-coalesced SGR batching and momentum inertia.
  let ty = 0, tx = 0, acc = 0, lock: "" | "v" | "h" = "";
  let vy = 0, lastT = 0, lastX = 0, lastY = 0, inertiaRaf = 0;
  let scrollRaf = 0, pendingLines = 0, pendingX = 0, pendingY = 0, wheelCarryPx = 0;

  const stopInertia = () => { if (inertiaRaf) { cancelAnimationFrame(inertiaRaf); inertiaRaf = 0; } };
  const stopScrollBatch = () => {
    if (scrollRaf) { cancelAnimationFrame(scrollRaf); scrollRaf = 0; }
    pendingLines = 0;
  };
  const updateRect = () => {
    const target = (host.querySelector(".xterm-screen") as HTMLElement | null) ?? host;
    const r = target.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) rect = { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const sendRemoteScroll = (n: number, x: number, y: number) => {
    if (term.modes.mouseTrackingMode !== "none") {
      const { col, row } = mouseWheelCell(x, y, rect, term.cols, term.rows);
      p.raw(`\x1b[<${n < 0 ? 64 : 65};${col};${row}M`.repeat(Math.abs(n)));
    } else if (term.buffer.active.type === "alternate") {
      p.raw((n < 0 ? KEYS.up : KEYS.down).repeat(Math.abs(n)));
    }
  };
  const flushScroll = () => {
    scrollRaf = 0;
    if (p.lifecycle.kind === "destroyed" || pendingLines === 0) return;
    const { batch, remaining } = drainScrollBatch(pendingLines);
    pendingLines = remaining;
    if (batch) sendRemoteScroll(batch, pendingX, pendingY);
    if (pendingLines !== 0) scrollRaf = requestAnimationFrame(flushScroll);
  };
  const scroll = (n: number, x: number, y: number) => {
    if (term.modes.mouseTrackingMode !== "none" || term.buffer.active.type === "alternate") {
      // Coalesce high-frequency touchmove/trackpad events to 1 batched SGR/arrow write per animation frame.
      pendingLines += n;
      pendingX = x;
      pendingY = y;
      if (!scrollRaf) scrollRaf = requestAnimationFrame(flushScroll);
      return;
    }
    term.scrollLines(n);
  };

  host.addEventListener("wheel", (e) => {
    if (term.modes.mouseTrackingMode === "none") return;
    e.preventDefault();
    e.stopPropagation();
    stopInertia();
    if (rect.width <= 1) updateRect();
    const { lines, nextCarryPx } = accumulateWheelLines(wheelCarryPx, e.deltaY, e.deltaMode, p.cellH, term.rows);
    wheelCarryPx = nextCarryPx;
    if (lines) scroll(lines, e.clientX, e.clientY);
  }, { passive: false, capture: true });

  host.addEventListener("touchstart", (e) => {
    stopInertia();
    stopScrollBatch();
    p.restoreScroll = null;
    p.restoreUntil = 0;
    const t0 = e.touches[0];
    if (!t0) return;
    ty = t0.clientY; tx = t0.clientX;
    lastX = tx; lastY = ty; lastT = performance.now();
    acc = 0; vy = 0; lock = "";
    updateRect();
  }, { passive: true });

  host.addEventListener("touchmove", (e) => {
    if (e.touches.length !== 1) return;
    const y = e.touches[0].clientY, x = e.touches[0].clientX;
    if (!lock) {
      if (Math.abs(y - ty) < 8 && Math.abs(x - tx) < 8) return;
      lock = Math.abs(y - ty) >= Math.abs(x - tx) ? "v" : "h";
    }
    if (lock !== "v") return;
    e.preventDefault();
    const now = performance.now();
    const dy = ty - y;
    const dt = Math.max(1, now - lastT);
    // Exponential moving average for smooth flick velocity (px/ms).
    vy = Math.max(-4, Math.min(4, vy * 0.4 + (dy / dt) * 0.6));
    lastT = now; lastX = x; lastY = y;
    acc += dy;
    ty = y;
    const n = Math.trunc(acc / p.cellH);
    if (n) { acc -= n * p.cellH; scroll(n, x, y); }
  }, { passive: false });

  host.addEventListener("touchend", () => {
    if (lock !== "v" || Math.abs(vy) < 0.18 || performance.now() - lastT > 80) return;
    let prev = 0;
    let carry = acc;
    const step = (now: number) => {
      if (prev === 0) {
        prev = now;
        inertiaRaf = requestAnimationFrame(step);
        return;
      }
      const res = inertiaStep(vy, carry, now - prev, p.cellH);
      prev = now;
      carry = res.nextCarry;
      vy = res.nextVy;
      if (res.lines) scroll(res.lines, lastX, lastY);
      if (!res.done) inertiaRaf = requestAnimationFrame(step);
      else inertiaRaf = 0;
    };
    inertiaRaf = requestAnimationFrame(step);
  }, { passive: true });

  const scheduleReattach = () => {
    if (p.lifecycle.kind !== "detached" || p.reattachTimer) return;
    const delay = Math.min(4000, 500 * 2 ** p.reattachTry++);
    p.reattachTimer = window.setTimeout(() => {
      p.reattachTimer = 0;
      if (p.lifecycle.kind !== "detached") return;
      const { cols: c, rows: r } = p.resizeToFit();
      p.sentCols = c;
      p.sentRows = r;
      p.channel.reattach(c, r, reattachHistoryLines(p.savedScroll, r));
    }, delay);
  };

  const applySavedScroll = () => {
    const snap = p.restoreScroll;
    if (!snap || p.lifecycle.kind === "destroyed") return;
    const res = findRestoredViewportY(term.buffer.active, snap);
    if (res) {
      term.scrollToLine(res.y);
      if (performance.now() >= p.restoreUntil) {
        recordMuxEvent("scroll.restore", `fromBottom=${snap.linesFromBottom} y=${res.y} match=${res.matched ? 1 : 0}`);
        p.restoreScroll = null;
      }
    }
  };

  const { cols, rows } = p.resizeToFit();
  p.sentCols = cols;
  p.sentRows = rows;
  const bg = String(resolvedTheme.background ?? "#1f2026");
  const fg = String(resolvedTheme.foreground ?? "#e6e6ea");
  p.channel = openChannel({ terminal: addr, cols, rows, history: 1500, bg, fg }, {
    onAttached() {
      if (p.lifecycle.kind === "destroyed") return;
      p.lifecycle = { kind: "attached", fresh: p.lifecycle.fresh };
      p.reattachTry = 0;
      clearTimeout(p.reattachTimer);
      p.reattachTimer = 0;
      p.lastNote = "";
      p.onNote("");
    },
    onReset() {
      if (p.lifecycle.kind === "destroyed") return;
      p.lifecycle = { ...p.lifecycle, fresh: true };
    },
    onData(bytes) {
      if (p.lifecycle.kind === "destroyed") return;
      if (p.lifecycle.fresh) {
        const snap = p.savedScroll;
        p.savedScroll = null;
        term.reset();
        p.lifecycle = { ...p.lifecycle, fresh: false };
        if (snap) {
          p.restoreScroll = snap;
          p.restoreUntil = performance.now() + 260;
        }
      }
      if (p.restoreScroll) {
        const activeSnap = p.restoreScroll;
        if (performance.now() <= p.restoreUntil) {
          term.write(bytes, () => applySavedScroll());
          return;
        }
        recordMuxEvent("scroll.restore", `fromBottom=${activeSnap.linesFromBottom} done`);
        p.restoreScroll = null;
      }
      term.write(bytes);
    },
    onClosed(why: any) {
      if (p.lifecycle.kind === "destroyed") return;
      const exited = why?.reason === "exited";
      let nextFresh = p.lifecycle.fresh;
      if (!exited && !p.savedScroll) {
        p.savedScroll = captureScroll(term.buffer.active, term.rows);
        nextFresh = true;
      }
      p.lifecycle = { kind: "detached", fresh: nextFresh };
      p.lastNote = exited ? "The program exited." : "Reconnecting…";
      p.onNote(p.lastNote);
      if (!exited) scheduleReattach();
    },
    onError(message) {
      if (p.lifecycle.kind === "destroyed") return;
      p.lifecycle = { kind: "detached", fresh: p.lifecycle.fresh };
      p.lastNote = message;
      p.onNote(message);
      const permanent = /not found|unknown terminal|exited|finished|closed/i.test(message);
      if (!permanent) {
        scheduleReattach();
      } else if (!p.host.isConnected) {
        // Evict finished background pooled terminals so they stop spamming attach on reconnect.
        pool.delete(p.key);
        p.destroy();
      }
    },
    onReconnect() {
      if (p.lifecycle.kind === "destroyed") return;
      p.lifecycle = { kind: "detached", fresh: true };
      if (!p.savedScroll) {
        p.savedScroll = p.restoreScroll ?? captureScroll(term.buffer.active, term.rows);
      }
      p.channel?.setHistory(reattachHistoryLines(p.savedScroll, term.rows));
      p.reattachTry = 0;
      clearTimeout(p.reattachTimer);
      p.reattachTimer = 0;
      p.lastNote = "Reconnecting…";
      p.onNote(p.lastNote);
    },
  });

  // Evict oldest pooled terminal if over limit.
  while (pool.size >= POOL_MAX) {
    const oldest = pool.keys().next().value!;
    const evicted = pool.get(oldest)!;
    pool.delete(oldest);
    evicted.destroy();
  }
  pool.set(poolKey, p);
  return p;
}

export function openTerm(wrap: HTMLElement, addr: string, o: Opts): Term {
  const bg = String(resolveTermTheme(o.theme).background ?? "");
  const poolKey = `${addr}:${o.wide ? 1 : 0}:${o.fontSize}:${bg}`;
  let p = pool.get(poolKey);
  if (p) {
    // Refresh LRU order and re-attach DOM instantly (0 ms).
    pool.delete(poolKey);
    pool.set(poolKey, p);
    p.onNote = o.onNote;
    p.onLink = o.onLink;
    p.onKeyboard = o.onKeyboard;
    p.links = o.links;
    wrap.prepend(p.host);
    p.onNote(p.lastNote);
    const { cols, rows } = p.resizeToFit();
    if (p.lifecycle.kind === "attached") {
      p.sendResize(cols, rows);
      p.channel.focus(true);
    } else {
      p.sentCols = cols;
      p.sentRows = rows;
      p.channel.reattach(cols, rows);
    }
  } else {
    p = createPooled(poolKey, addr, wrap, o);
  }

  type ViewportLock = "unlocked" | "locked" | "settling";
  let kbOpen = false;
  let timer = 0;
  let viewportLock: ViewportLock = "unlocked";
  let restoreTimer = 0;
  let userTouched = false;
  const sheetActive = () => viewportLock !== "unlocked" || !!document.querySelector(".scrim");
  const onUserTouch = () => { userTouched = true; clearTimeout(restoreTimer); };
  p!.host.addEventListener("touchstart", onUserTouch, { passive: true });
  const onResize = () => {
    if (sheetActive()) return;
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (p!.wide || sheetActive()) return;
      const { cols, rows } = p!.resizeToFit();
      p!.sendResize(cols, rows);
    }, 80);
  };

  const ro = new ResizeObserver(onResize);
  ro.observe(wrap);
  const vv = window.visualViewport;
  const syncTermViewport = () => {
    const termEl = wrap.closest(".term") as HTMLElement | null;
    if (!termEl) return;
    if (!vv) {
      termEl.style.height = "";
      termEl.style.transform = "";
      return;
    }
    const vp = computeSheetViewport({
      layoutHeight: window.innerHeight,
      visualHeight: vv.height,
      offsetTop: vv.offsetTop,
      inputFocused: kbOpen || document.activeElement === p!.input,
      windowScrollY: window.scrollY,
    });
    if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
    if (vp.keyboard === "open") {
      termEl.style.height = `${vp.height}px`;
      termEl.style.transform = vp.top ? `translate3d(0, ${vp.top}px, 0)` : "";
    } else {
      termEl.style.height = "";
      termEl.style.transform = "";
    }
  };
  const onVV = () => {
    if (sheetActive()) return;
    syncTermViewport();
    onResize();
  };
  vv?.addEventListener("resize", onVV);
  vv?.addEventListener("scroll", onVV);

  const closeKeyboard = () => {
    const input = p!.input;
    if (!kbOpen && document.activeElement !== input) return;
    kbOpen = false;
    input?.setAttribute("inputmode", "none");
    input?.blur();
    p!.onKeyboard?.(false);
  };

  return {
    key(name) { p!.raw(KEYS[name] ?? name); },
    async paste(text, enter) {
      if (p!.lifecycle.kind !== "attached") {
        const { cols, rows } = p!.resizeToFit();
        p!.channel.reattach(cols, rows);
        return { ok: false, error: "Terminal is reconnecting" };
      }
      const payload = formatPastePayload(text, p!.term.modes.bracketedPasteMode);
      return p!.channel.paste(payload, enter);
    },
    setMod(mod, on, used) { p!.mods[mod] = on ? used : null; },
    toggleKeyboard() {
      const input = p!.input;
      if (!input) return false;
      if (kbOpen) { closeKeyboard(); return false; }
      kbOpen = true;
      input.blur();
      input.setAttribute("inputmode", "text");
      input.focus({ preventScroll: true });
      p!.term.focus();
      input.addEventListener("blur", () => { kbOpen = false; input.setAttribute("inputmode", "none"); p!.onKeyboard?.(false); }, { once: true });
      return true;
    },
    closeKeyboard,
    focusStream(on) { p!.channel.focus(on); },
    lockScroll() {
      clearTimeout(restoreTimer);
      viewportLock = "locked";
      const buf = p!.term.buffer.active;
      const isNormal = buf.type === "normal";
      const wasAtBottom = buf.viewportY >= buf.baseY;
      const savedY = buf.viewportY;
      const vp = p!.host.querySelector(".xterm-viewport") as HTMLElement | null;
      const savedTop = vp?.scrollTop ?? 0;
      const restore = () => {
        if (userTouched) return;
        if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
        if (!isNormal) return;
        const cur = p!.term.buffer.active;
        if (wasAtBottom && cur.viewportY < cur.baseY) p!.term.scrollToBottom();
        else if (!wasAtBottom && cur.viewportY !== savedY) p!.term.scrollToLine(Math.min(savedY, cur.baseY));
        if (vp && savedTop > 0 && vp.scrollTop === 0) vp.scrollTop = savedTop;
      };
      userTouched = false;
      requestAnimationFrame(restore);
      const openTimer = window.setTimeout(restore, 120);
      return () => {
        clearTimeout(openTimer);
        if (viewportLock !== "locked") return;
        viewportLock = "settling";
        restore();
        requestAnimationFrame(restore);
        restoreTimer = window.setTimeout(() => {
          restoreTimer = 0;
          if (viewportLock !== "settling") return;
          viewportLock = "unlocked";
          if (!document.querySelector(".scrim")) {
            syncTermViewport();
            onResize();
          }
          restore();
        }, 360);
      };
    },
    dispose() {
      // Keep the terminal warm in the pool instead of destroying it.
      clearTimeout(timer);
      clearTimeout(restoreTimer);
      p!.host.removeEventListener("touchstart", onUserTouch);
      ro.disconnect();
      vv?.removeEventListener("resize", onVV);
      vv?.removeEventListener("scroll", onVV);
      p!.mods.ctrl = null;
      p!.mods.alt = null;
      p!.onNote = () => {};
      p!.channel.focus(false);
      p!.host.remove();
    },
  };
}
