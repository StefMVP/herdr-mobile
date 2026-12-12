// Lazy-loaded Level 2 Clean Reader: semantic agent transcript, <hc> cards, bullet lists, and deep scrollback.
import { parseTranscript, type AgentAdapterId, type TranscriptBlock } from "../../shared/transcript.ts";
import {
  canLoadEarlierHistory,
  createHistoryDepthState,
  requestEarlierHistory,
  settleHistoryLoad,
  type HistoryDepthState,
} from "../../shared/reader-history.ts";

export type ReaderOpts = {
  adapter: AgentAdapterId;
  links: RegExp;
  esc: (s: unknown) => string;
  post: (action: string, body: unknown) => Promise<unknown>;
  toast: (text: string) => void;
  openLink: (url: string) => void;
  onCompose: () => void;
  canDictate: boolean;
  icons: { mic: string };
};

export type ReaderHandle = {
  notifyStateChange(): void;
  dispose(): void;
};

type FetchPhase =
  | { kind: "idle" }
  | { kind: "fetching"; queued: boolean }
  | { kind: "disposed" };

function linkify(text: string, esc: (s: unknown) => string, links: RegExp): string {
  return esc(text).replace(links, (m) => `<a data-link="${m}">${m}</a>`);
}

function renderCodeLines(lines: string[], esc: (s: unknown) => string): string {
  return lines
    .map((line) => {
      if (/^\s*(?:\d+\s+)?\+/.test(line)) return `<span class="add">${esc(line)}</span>`;
      if (/^\s*(?:\d+\s+)?-/.test(line)) return `<span class="del">${esc(line)}</span>`;
      return esc(line);
    })
    .join("\n");
}

function baseName(p: string): string {
  const parts = p.split("/");
  return parts[parts.length - 1] || p;
}

function renderBlock(block: TranscriptBlock, esc: (s: unknown) => string, links: RegExp): string {
  switch (block.kind) {
    case "prompt":
      return `<div class="rd-prompt">${linkify(block.text, esc, links)}</div>`;
    case "hc": {
      const fromLabel = block.fromId ? `${block.fromName} · ${block.fromId}` : block.fromName;
      const pills = block.paths.length
        ? `<div class="rd-hc-links">${block.paths.map((p) => `<button type="button" class="rd-hc-link" data-link="${esc(p)}">${esc(baseName(p))}</button>`).join("")}</div>`
        : "";
      return `<div class="rd-hc ${block.tone}"><div class="rd-hc-head"><span class="rd-hc-from">${esc(fromLabel)}</span></div><div class="rd-hc-body">${linkify(block.body, esc, links)}</div>${pills}</div>`;
    }
    case "list":
      return `<ul class="rd-list">${block.items.map((it) => `<li class="d${it.depth}${it.ordered ? " ord" : ""}">${linkify(it.text, esc, links)}</li>`).join("")}</ul>`;
    case "tool": {
      const body = block.detail ? `<pre class="rd-detail">${esc(block.detail)}</pre>` : "";
      if (!body) return `<div class="rd-tool flat ${block.tone}">${esc(block.summary)}</div>`;
      return `<details class="rd-tool ${block.tone}"><summary>${esc(block.summary)}</summary>${body}</details>`;
    }
    case "code":
      return `<pre class="rd-code">${renderCodeLines(block.lines, esc)}</pre>`;
    case "text":
      return `<p class="rd-text">${linkify(block.text, esc, links)}</p>`;
    case "status":
      return `<div class="rd-status${block.working ? " work" : ""}">${esc(block.text)}</div>`;
    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

export function openReader(host: HTMLElement, addr: string, opts: ReaderOpts): ReaderHandle {
  const { adapter, links, esc, post, toast, openLink, onCompose, canDictate, icons } = opts;

  host.innerHTML = `<div class="reader">
    <div class="rd-scroll" id="rd-scroll" role="log" aria-live="polite">
      <div class="rd-more-wrap" id="rd-more-wrap" hidden><button type="button" class="rd-more" id="rd-more">Load earlier</button></div>
      <div class="rd-body" id="rd-body"><div class="rd-empty">Loading…</div></div>
    </div>
    <div class="rd-live" id="rd-live" hidden><span class="rd-dot"></span><span id="rd-live-text"></span></div>
    <div class="rd-bar">
      <button class="rd-esc" id="rd-esc" type="button">Esc</button>
      <input class="rd-in" id="rd-in" type="text" placeholder="Reply…" enterkeyhint="send" autocomplete="off">
      <button class="rd-send" id="rd-send" type="button" hidden>Send</button>
      ${canDictate ? `<button class="rd-mic" id="rd-mic" type="button" aria-label="Speak">${icons.mic}</button>` : ""}
    </div>
  </div>`;

  const scrollEl = host.querySelector("#rd-scroll") as HTMLElement;
  const moreWrap = host.querySelector("#rd-more-wrap") as HTMLElement;
  const moreBtn = host.querySelector("#rd-more") as HTMLButtonElement;
  const bodyEl = host.querySelector("#rd-body") as HTMLElement;
  const liveEl = host.querySelector("#rd-live") as HTMLElement;
  const liveTextEl = host.querySelector("#rd-live-text") as HTMLElement;
  const escBtn = host.querySelector("#rd-esc") as HTMLButtonElement;
  const inputEl = host.querySelector("#rd-in") as HTMLInputElement;
  const sendBtn = host.querySelector("#rd-send") as HTMLButtonElement;
  const micBtn = host.querySelector("#rd-mic") as HTMLButtonElement | null;

  const state: { phase: FetchPhase; history: HistoryDepthState } = {
    phase: { kind: "idle" },
    history: createHistoryDepthState(),
  };
  const currentPhase = (): FetchPhase => state.phase;
  let debounceTimer = 0;
  let lastHtml = "";
  let lastLive = "";
  let lastRawLen = 0;
  let firstPaint = true;

  const syncMoreBtn = () => {
    const h = state.history;
    if (h.kind === "loading_older") {
      moreWrap.hidden = false;
      moreBtn.disabled = true;
      moreBtn.textContent = "Loading earlier…";
      return;
    }
    const canLoad = canLoadEarlierHistory(h) && lastRawLen > 0;
    moreWrap.hidden = !canLoad;
    moreBtn.disabled = false;
    moreBtn.textContent = `Load earlier (${h.lines} lines loaded)`;
  };

  const syncSendBtn = () => {
    const hasText = inputEl.value.trim().length > 0;
    sendBtn.hidden = !hasText;
    if (micBtn) micBtn.hidden = hasText;
  };

  async function refresh() {
    const cur = currentPhase();
    if (cur.kind === "disposed") return;
    if (document.visibilityState === "hidden") return;
    if (cur.kind === "fetching") {
      state.phase = { kind: "fetching", queued: true };
      return;
    }
    state.phase = { kind: "fetching", queued: false };
    const requestedLines = state.history.lines;
    const wasLoadingOlder = state.history.kind === "loading_older";
    try {
      const r = await fetch(`/api/read?t=${encodeURIComponent(addr)}&lines=${requestedLines}`, { cache: "no-store" });
      if (currentPhase().kind === "disposed") return;
      if (!r.ok) return;
      const j = (await r.json()) as { text?: string; screen?: string };
      if (currentPhase().kind === "disposed") return;
      const raw = typeof j.text === "string" ? j.text : typeof j.screen === "string" ? j.screen : "";
      lastRawLen = raw.length;
      if (wasLoadingOlder) {
        state.history = settleHistoryLoad(state.history, raw.length);
      }
      const parsed = parseTranscript(adapter, raw);
      const html = parsed.blocks.length
        ? parsed.blocks.map((b) => renderBlock(b, esc, links)).join("")
        : `<div class="rd-empty">Waiting for output…</div>`;
      if (html !== lastHtml) {
        const prevHeight = scrollEl.scrollHeight;
        const prevTop = scrollEl.scrollTop;
        const pinned = !wasLoadingOlder && (firstPaint || scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 48);
        bodyEl.innerHTML = html;
        lastHtml = html;
        firstPaint = false;
        if (wasLoadingOlder) {
          const delta = scrollEl.scrollHeight - prevHeight;
          scrollEl.scrollTop = Math.max(0, prevTop + delta);
        } else if (pinned) {
          scrollEl.scrollTop = scrollEl.scrollHeight;
        }
      }
      syncMoreBtn();
      const nextLive = parsed.liveStatus ?? "";
      if (nextLive !== lastLive) {
        lastLive = nextLive;
        liveEl.hidden = !nextLive;
        liveTextEl.textContent = nextLive;
      }
    } catch {
      if (wasLoadingOlder) {
        state.history = settleHistoryLoad(state.history, lastRawLen);
        syncMoreBtn();
      }
    } finally {
      const end = currentPhase();
      if (end.kind !== "disposed") {
        const shouldRetry = end.kind === "fetching" && end.queued;
        state.phase = { kind: "idle" };
        if (shouldRetry) scheduleRefresh(120);
      }
    }
  }

  function scheduleRefresh(delayMs = 180) {
    if (state.phase.kind === "disposed" || document.visibilityState === "hidden") return;
    if (debounceTimer) return;
    debounceTimer = window.setTimeout(() => {
      debounceTimer = 0;
      void refresh();
    }, delayMs);
  }

  async function submitReply() {
    const text = inputEl.value.trim();
    if (!text) return;
    inputEl.disabled = true;
    sendBtn.disabled = true;
    try {
      await post("send", { terminal: addr, text });
      inputEl.value = "";
      syncSendBtn();
      scheduleRefresh(80);
    } catch (err) {
      toast((err as Error).message);
    } finally {
      inputEl.disabled = false;
      sendBtn.disabled = false;
    }
  }

  moreBtn.onclick = () => {
    if (!canLoadEarlierHistory(state.history)) return;
    state.history = requestEarlierHistory(state.history, lastRawLen);
    syncMoreBtn();
    void refresh();
  };

  scrollEl.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("[data-link]") as HTMLElement | null;
    if (a) openLink(a.dataset.link!.replace(/&amp;/g, "&"));
  });

  escBtn.onclick = () => {
    void post("keys", { terminal: addr, keys: ["esc"] }).then(
      () => { toast("Esc sent"); scheduleRefresh(120); },
      (err) => toast((err as Error).message),
    );
  };

  inputEl.addEventListener("input", syncSendBtn);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submitReply();
    }
  });
  sendBtn.onclick = () => { void submitReply(); };
  if (micBtn) micBtn.onclick = () => onCompose();

  const onVis = () => {
    if (document.visibilityState === "visible") scheduleRefresh(60);
  };
  document.addEventListener("visibilitychange", onVis);

  syncSendBtn();
  syncMoreBtn();
  void refresh();

  return {
    notifyStateChange() {
      scheduleRefresh(180);
    },
    dispose() {
      state.phase = { kind: "disposed" };
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = 0; }
      document.removeEventListener("visibilitychange", onVis);
      host.innerHTML = "";
    },
  };
}
