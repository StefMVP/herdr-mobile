// Lazy-loaded Level 2 AG-Style Combined Clean Reader:
// Open chronological prose with inline entity tinting, semantic dot-coded tool bursts with middle-rollup,
// DiffShield expandable edits, <hc> cards, collapsible tall prompts, 1-line [N] live status + steps,
// quiet queued lines, floating jump-to-bottom pill, and deep scrollback.
import {
  parseTranscript,
  splitActionVerb,
  tokenizeProseEntities,
  type ActionItem,
  type AgentAdapterId,
  type LiveProgress,
  type ParsedTranscript,
  type QueuedEntry,
  type TranscriptBlock,
} from "../../shared/transcript.ts";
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

const COPY_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const DOWN_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

function renderProse(text: string, esc: (s: unknown) => string): string {
  return tokenizeProseEntities(text)
    .map((tok) => {
      switch (tok.kind) {
        case "plain":
          return esc(tok.text);
        case "link":
          return `<a data-link="${esc(tok.href)}">${esc(tok.text)}</a>`;
        case "entity":
          return `<span class="rd-ent">${esc(tok.text)}</span>`;
        case "warn":
          return `<span class="rd-ent warn">${esc(tok.text)}</span>`;
        default: {
          const _exhaustive: never = tok;
          return _exhaustive;
        }
      }
    })
    .join("");
}

function renderCodeLines(lines: readonly string[], esc: (s: unknown) => string): string {
  return lines
    .map((line) => {
      if (/^\s*(?:\d+\s+)?\+/.test(line)) return `<span class="add">${esc(line)}</span>`;
      if (/^\s*(?:\d+\s+)?-/.test(line)) return `<span class="del">${esc(line)}</span>`;
      return esc(line);
    })
    .join("\n");
}

function baseName(p: string): string {
  const parts = p.replace(/\/+$/, "").split("/");
  return parts[parts.length - 1] || p;
}

function renderActionLabel(label: string, verbClass: string, esc: (s: unknown) => string): string {
  const { verb, rest } = splitActionVerb(label);
  if (!verb) return `<span class="rd-atxt">${esc(label)}</span>`;
  return `<span class="rd-atxt"><span class="rd-averb ${verbClass}">${esc(verb)}</span>${esc(rest)}</span>`;
}

function renderActionItem(
  it: ActionItem,
  key: string,
  expandedKeys: ReadonlySet<string>,
  esc: (s: unknown) => string,
): string {
  switch (it.kind) {
    case "thought":
      return `<div class="rd-act thought"><span class="rd-adot dim">${it.glyph}</span><span class="rd-atxt">${esc(it.label)}</span></div>`;

    case "rollup": {
      const expandable = it.hiddenItems.length > 0;
      const open = expandable && expandedKeys.has(key);
      const cls = `rd-rollup${it.hasFail ? " has-fail" : ""}`;
      if (!expandable) return `<div class="${cls}">${esc(it.label)}</div>`;
      const btn = `<button type="button" class="${cls} rd-toggle" data-toggle="${esc(key)}" aria-expanded="${open}">${esc(open ? `▾ Hide ${it.hiddenItems.length} actions` : it.label)}</button>`;
      if (!open) return btn;
      const inner = it.hiddenItems
        .map((sub, subIdx) => renderActionItem(sub, `${key}:${subIdx}`, expandedKeys, esc))
        .join("");
      return `${btn}<div class="rd-sub-burst">${inner}</div>`;
    }

    case "edit": {
      const hasDiff = it.diffLines.length > 0;
      const open = hasDiff && expandedKeys.has(key);
      const meta = it.meta ? `<span class="rd-ameta diff">${esc(it.meta)}</span>` : "";
      const dotCls = it.tone === "red" ? "red" : "green";
      const row = `<span class="rd-adot ${dotCls}">●</span>${renderActionLabel(it.label, "verb", esc)}${meta}`;
      if (!hasDiff) return `<div class="rd-act edit">${row}</div>`;
      const head = `<button type="button" class="rd-act edit rd-toggle" data-toggle="${esc(key)}" aria-expanded="${open}">${row}</button>`;
      return open
        ? `${head}<pre class="rd-code rd-diff-box">${renderCodeLines(it.diffLines, esc)}</pre>`
        : head;
    }

    case "explore": {
      const meta = it.meta ? `<span class="rd-ameta${it.tone === "red" ? " bad" : ""}">${esc(it.meta)}</span>` : "";
      const dotCls = it.tone === "red" ? "red" : "green";
      return `<div class="rd-act explore"><span class="rd-adot ${dotCls}">●</span>${renderActionLabel(it.label, "verb", esc)}${meta}</div>`;
    }

    case "cmd": {
      const hasDetail = Boolean(it.detail);
      const open = hasDetail && expandedKeys.has(key);
      const meta = it.meta ? `<span class="rd-ameta${it.tone === "red" ? " bad" : ""}">${esc(it.meta)}</span>` : "";
      // AG semantics: completed cmd gets green dot + amber verb; failed cmd gets red dot + amber verb
      const dotCls = it.tone === "red" ? "red" : "green";
      const row = `<span class="rd-adot ${dotCls}">●</span>${renderActionLabel(it.label, "verb", esc)}${meta}`;
      if (!hasDetail) return `<div class="rd-act cmd">${row}</div>`;
      const head = `<button type="button" class="rd-act cmd rd-toggle" data-toggle="${esc(key)}" aria-expanded="${open}">${row}</button>`;
      return open
        ? `${head}<pre class="rd-detail">${esc(it.detail ?? "")}</pre>`
        : head;
    }

    case "signal": {
      const meta = it.meta ? `<span class="rd-ameta${it.tone === "red" ? " bad" : ""}">${esc(it.meta)}</span>` : "";
      const verbCls = it.tone === "red" ? "bad" : "sig";
      return `<div class="rd-act signal"><span class="rd-adot ${it.tone}">●</span>${renderActionLabel(it.label, verbCls, esc)}${meta}</div>`;
    }

    case "running":
      return `<div class="rd-act running"><span class="rd-adot running">○</span>${renderActionLabel(it.label, "verb", esc)}</div>`;

    default: {
      const _exhaustive: never = it;
      return _exhaustive;
    }
  }
}

function blockCopyText(block: TranscriptBlock): string | null {
  if (block.kind === "text") return block.text;
  if (block.kind === "list") return block.items.map((it) => `${it.ordered ? it.marker : "-"} ${it.text}`).join("\n");
  return null;
}

function renderBlock(
  block: TranscriptBlock,
  idx: number,
  blocks: readonly TranscriptBlock[],
  expandedKeys: ReadonlySet<string>,
  copyBuffers: Map<number, string>,
  esc: (s: unknown) => string,
): string {
  switch (block.kind) {
    case "prompt": {
      const key = `p:${idx}`;
      const open = !block.collapsible || expandedKeys.has(key);
      if (!block.collapsible) {
        return `<div class="rd-prompt"><span class="rd-pchev">&gt;</span> ${renderProse(block.text.replace(/\n+/g, " "), esc)}</div>`;
      }
      if (!open) {
        return `<button type="button" class="rd-prompt rd-toggle" data-toggle="${esc(key)}" aria-expanded="false"><span class="rd-pchev">&gt;</span> ${esc(block.preview)} <span class="rd-pmore">▸ +${block.extraLines} lines</span></button>`;
      }
      return `<button type="button" class="rd-prompt open rd-toggle" data-toggle="${esc(key)}" aria-expanded="true"><span class="rd-pchev">&gt;</span> ${esc(block.text)} <span class="rd-pmore">▾ collapse</span></button>`;
    }

    case "hc": {
      const who = block.fromId ? `${block.fromId} ${block.fromName}` : block.fromName;
      const warn = block.badge === "REJECT" || block.badge === "blocked";
      const good = block.badge === "done";
      const cls = `rd-hc${warn ? " warn" : good ? " good" : ""}`;
      const badgeHtml = block.badge
        ? `<span class="rd-hc-badge ${warn ? "warn" : good ? "good" : "dim"}">${esc(block.badge)}</span>`
        : "";
      const pills = block.paths.length
        ? block.paths
            .slice(0, 3)
            .map((p) => `<button type="button" class="rd-hc-link" data-link="${esc(p)}">${esc(baseName(p))}</button>`)
            .join("")
        : "";
      return `<div class="${cls}"><div class="rd-hc-head"><span class="rd-hc-from">${esc(who)}</span>${badgeHtml}${pills}</div><div class="rd-hc-body">${renderProse(block.body, esc)}</div></div>`;
    }

    case "burst": {
      const rows = block.items
        .map((it, itemIdx) => renderActionItem(it, `${block.id}:${itemIdx}`, expandedKeys, esc))
        .join("");
      return `<div class="rd-burst">${rows}</div>`;
    }

    case "approval":
      return `<div class="rd-approve"><div class="rd-approve-txt">${esc(block.prompt)}</div><div class="rd-approve-acts"><button type="button" class="rd-ap-btn allow" data-approve="${esc(block.allowKey)}">Allow</button><button type="button" class="rd-ap-btn deny" data-approve="esc">Esc</button></div></div>`;

    case "list": {
      const html = `<ul class="rd-list">${block.items
        .map((it) => `<li class="d${it.depth}${it.ordered ? " ord" : ""}">${it.ordered ? `<span class="rd-lnum">${esc(it.marker)}</span> ` : ""}${renderProse(it.text, esc)}</li>`)
        .join("")}</ul>`;
      return appendCopyButtonIfReplyEnd(html, idx, blocks, copyBuffers);
    }

    case "table": {
      const rows = block.rows
        .map((r, rIdx) => `<tr class="${rIdx === 0 ? "th" : ""}">${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`)
        .join("");
      return `<div class="rd-table-wrap"><table class="rd-table">${rows}</table></div>`;
    }

    case "code":
      return `<pre class="rd-code">${renderCodeLines(block.lines, esc)}</pre>`;

    case "text": {
      const html = `<p class="rd-text">${renderProse(block.text, esc)}</p>`;
      return appendCopyButtonIfReplyEnd(html, idx, blocks, copyBuffers);
    }

    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

function appendCopyButtonIfReplyEnd(
  html: string,
  idx: number,
  blocks: readonly TranscriptBlock[],
  copyBuffers: Map<number, string>,
): string {
  const next = blocks[idx + 1];
  if (next && (next.kind === "text" || next.kind === "list" || next.kind === "table" || next.kind === "code")) {
    return html;
  }
  const collected: string[] = [];
  for (let j = idx; j >= 0; j--) {
    const b = blocks[j]!;
    const txt = blockCopyText(b);
    if (txt) collected.unshift(txt);
    else if (b.kind === "code") collected.unshift(b.lines.join("\n"));
    else break;
  }
  const full = collected.join("\n\n").trim();
  if (full.length < 24) return html;
  copyBuffers.set(idx, full);
  return `${html}<div class="rd-reply-foot"><button type="button" class="rd-copy" data-copy="${idx}" aria-label="Copy reply">${COPY_ICON}<span>Copy</span></button></div>`;
}

function renderLiveHtml(live: LiveProgress | null, esc: (s: unknown) => string): string {
  if (!live) return "";
  const badge =
    live.bgCount > 0
      ? `<span class="rd-bg-pill" aria-label="${live.bgCount} background task${live.bgCount === 1 ? "" : "s"}">${live.bgCount}</span>`
      : "";
  const parts = [live.label];
  if (live.elapsed) parts.push(live.elapsed);
  if (live.tokens) parts.push(live.tokens);
  const stepsHtml = live.steps.length
    ? `<div class="rd-steps">${live.steps
        .map((s) => `<div class="rd-step ${s.kind}">${s.kind === "ok" ? "✓" : s.kind === "now" ? "●" : "○"} ${esc(s.text)}</div>`)
        .join("")}</div>`
    : "";
  return `<div class="rd-live-head"><span class="rd-spin" aria-hidden="true"></span>${badge}<span class="rd-live-text">${esc(parts.join(" · "))}</span></div>${stepsHtml}`;
}

function renderQueuedHtml(queued: readonly QueuedEntry[], esc: (s: unknown) => string): string {
  if (!queued.length) return "";
  return queued
    .slice(0, 3)
    .map(
      (q) =>
        `<div class="rd-qrow"><span class="rd-qi">▸</span><span class="rd-qt">${esc(q.text)}</span>${q.shortcut ? `<button type="button" class="rd-qsend" data-send-now="${esc(q.shortcut)}">Send now</button>` : ""}</div>`,
    )
    .join("");
}

export function openReader(host: HTMLElement, addr: string, opts: ReaderOpts): ReaderHandle {
  const { adapter, esc, post, toast, openLink, onCompose, canDictate, icons } = opts;

  host.innerHTML = `<div class="reader">
    <div class="rd-scroll" id="rd-scroll" role="log" aria-live="polite">
      <div class="rd-more-wrap" id="rd-more-wrap" hidden><button type="button" class="rd-more" id="rd-more">Load earlier</button></div>
      <div class="rd-body" id="rd-body"><div class="rd-empty">Loading…</div></div>
    </div>
    <button type="button" class="rd-jump" id="rd-jump" aria-label="Jump to bottom" hidden>${DOWN_ICON}</button>
    <div class="rd-live" id="rd-live" hidden></div>
    <div class="rd-queued" id="rd-queued" hidden></div>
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
  const jumpBtn = host.querySelector("#rd-jump") as HTMLButtonElement;
  const liveEl = host.querySelector("#rd-live") as HTMLElement;
  const queuedEl = host.querySelector("#rd-queued") as HTMLElement;
  const escBtn = host.querySelector("#rd-esc") as HTMLButtonElement;
  const inputEl = host.querySelector("#rd-in") as HTMLInputElement;
  const sendBtn = host.querySelector("#rd-send") as HTMLButtonElement;
  const micBtn = host.querySelector("#rd-mic") as HTMLButtonElement | null;

  const state: { phase: FetchPhase; history: HistoryDepthState } = {
    phase: { kind: "idle" },
    history: createHistoryDepthState(),
  };
  const currentPhase = (): FetchPhase => state.phase;
  const expandedKeys = new Set<string>();
  const copyBuffers = new Map<number, string>();
  let lastParsed: ParsedTranscript | null = null;
  let debounceTimer = 0;
  let lastHtml = "";
  let lastLiveHtml = "";
  let lastQueuedHtml = "";
  let lastRawLen = 0;
  let firstPaint = true;

  const syncJumpBtn = () => {
    const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    jumpBtn.hidden = dist < 96;
  };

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

  const paintParsed = (parsed: ParsedTranscript, wasLoadingOlder: boolean, preserveScroll: boolean) => {
    copyBuffers.clear();
    const html = parsed.blocks.length
      ? parsed.blocks.map((b, i) => renderBlock(b, i, parsed.blocks, expandedKeys, copyBuffers, esc)).join("")
      : `<div class="rd-empty">Waiting for output…</div>`;
    if (html !== lastHtml) {
      const prevHeight = scrollEl.scrollHeight;
      const prevTop = scrollEl.scrollTop;
      const pinned = !wasLoadingOlder && !preserveScroll && (firstPaint || scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < 56);
      bodyEl.innerHTML = html;
      lastHtml = html;
      firstPaint = false;
      if (wasLoadingOlder) {
        const delta = scrollEl.scrollHeight - prevHeight;
        scrollEl.scrollTop = Math.max(0, prevTop + delta);
      } else if (preserveScroll) {
        scrollEl.scrollTop = prevTop;
      } else if (pinned) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
      }
      syncJumpBtn();
    }

    const nextLiveHtml = renderLiveHtml(parsed.liveProgress, esc);
    if (nextLiveHtml !== lastLiveHtml) {
      lastLiveHtml = nextLiveHtml;
      liveEl.hidden = !nextLiveHtml;
      liveEl.innerHTML = nextLiveHtml;
    }

    const nextQueuedHtml = renderQueuedHtml(parsed.queued, esc);
    if (nextQueuedHtml !== lastQueuedHtml) {
      lastQueuedHtml = nextQueuedHtml;
      queuedEl.hidden = !nextQueuedHtml;
      queuedEl.innerHTML = nextQueuedHtml;
    }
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
      lastParsed = parsed;
      paintParsed(parsed, wasLoadingOlder, false);
      syncMoreBtn();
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

  jumpBtn.onclick = () => {
    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
  };

  scrollEl.addEventListener("scroll", syncJumpBtn, { passive: true });

  scrollEl.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    const linkEl = target.closest("[data-link]") as HTMLElement | null;
    if (linkEl) {
      openLink(linkEl.dataset.link!.replace(/&amp;/g, "&"));
      return;
    }
    const toggleEl = target.closest("[data-toggle]") as HTMLElement | null;
    if (toggleEl && lastParsed) {
      const k = toggleEl.dataset.toggle!;
      if (expandedKeys.has(k)) expandedKeys.delete(k);
      else expandedKeys.add(k);
      paintParsed(lastParsed, false, true);
      return;
    }
    const copyEl = target.closest("[data-copy]") as HTMLElement | null;
    if (copyEl) {
      const txt = copyBuffers.get(Number(copyEl.dataset.copy));
      if (txt) {
        void navigator.clipboard?.writeText(txt).then(
          () => toast("Copied"),
          () => toast("Copy failed"),
        );
      }
      return;
    }
    const approveEl = target.closest("[data-approve]") as HTMLElement | null;
    if (approveEl) {
      const key = approveEl.dataset.approve!;
      const keys = key === "esc" ? ["esc"] : [key, "enter"];
      void post("keys", { terminal: addr, keys }).then(
        () => { toast(key === "esc" ? "Esc sent" : "Approved"); scheduleRefresh(120); },
        (err) => toast((err as Error).message),
      );
    }
  });

  queuedEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("[data-send-now]") as HTMLElement | null;
    if (!btn) return;
    const shortcut = btn.dataset.sendNow!;
    void post("keys", { terminal: addr, keys: [shortcut] }).then(
      () => { toast("Sent now"); scheduleRefresh(120); },
      (err) => toast((err as Error).message),
    );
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
