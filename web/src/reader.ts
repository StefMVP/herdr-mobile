// Lazy-loaded Level 2 AG-Style Combined Clean Reader:
// Fast screen-first open (lines=0, 0.2ms server), automatic lazy scroll-up history with 0px anchor drift,
// incremental DOM block patching (zero full-tree wipes), history-preserving tail merge,
// and an Antigravity-style fixed single-line bottom status strip (0px height shift).
import {
  splitActionVerb,
  tokenizeProseEntities,
  type ActionItem,
  type AgentAdapterId,
  type ParsedTranscript,
  type TranscriptBlock,
} from "../../shared/transcript.ts";
import { canLoadEarlierHistory } from "../../shared/reader-history.ts";
import {
  READER_KEY_ROWS,
  activeArmedModifier,
  addReaderPhoto,
  beginReaderSubmit,
  buildReaderSubmitPayload,
  canSubmitReaderInput,
  combineModifierWithKey,
  computeTextareaHeight,
  createKeysPanelState,
  decideBeforeInputKeyAction,
  decideTextareaKeyAction,
  extractAppendedChordChar,
  failReaderPhoto,
  normalizePhotoName,
  readerActionMode,
  reduceKeysPanel,
  removeReaderPhoto,
  resolveReaderPhoto,
  type KeysPanelState,
  type ReaderPhotoItem,
  type ReaderSendPhase,
} from "../../shared/reader-input.ts";
import { extractClipboardImages, shrink } from "./shrink.ts";
import { computeSheetViewport } from "./ui-state.ts";
import {
  READER_TIMINGS,
  blockExpansionKey,
  createReaderState,
  parseReadHow,
  planBlockPatch,
  reduceReader,
  statusHasDrawerContent,
  type BottomStatusState,
  type ReaderEffect,
  type ReaderEvent,
  type ReaderMachineState,
  type TerminalActivityHint,
} from "../../shared/reader-state.ts";

export type ReaderTerminalMeta = {
  readonly st: string | null;
  readonly phase?: string | null;
  readonly turn: number;
  readonly changed: number;
  readonly active?: number;
  readonly peek?: string;
};

export type ReaderOpts = {
  adapter: AgentAdapterId;
  links: RegExp;
  esc: (s: unknown) => string;
  post: (action: string, body: unknown) => Promise<unknown>;
  toast: (text: string) => void;
  openLink: (url: string) => void;
  onCompose: () => void;
  canDictate: boolean;
  icons: { mic: string; photo: string; kbd: string; spin: string };
  initialMeta?: ReaderTerminalMeta | null;
  prefetchedRead?: Promise<Response> | null;
};

export type ReaderHandle = {
  notifyStateChange(meta?: ReaderTerminalMeta | null): void;
  syncDraft(): void;
  dispose(): void;
};

type CachedReaderEntry = {
  readonly mergedRaw: string;
  readonly parsed: ParsedTranscript;
  readonly screenEtag: string | null;
  readonly hasOlderHistory: boolean;
};

const READER_CACHE_MAX = 4;
const readerCache = new Map<string, CachedReaderEntry>();

export function clearReaderCache() {
  readerCache.clear();
}

function getCachedReader(key: string): CachedReaderEntry | undefined {
  const hit = readerCache.get(key);
  if (!hit) return undefined;
  readerCache.delete(key);
  readerCache.set(key, hit);
  return hit;
}

function setCachedReader(key: string, entry: CachedReaderEntry) {
  readerCache.delete(key);
  readerCache.set(key, entry);
  while (readerCache.size > READER_CACHE_MAX) {
    const oldest = readerCache.keys().next().value;
    if (oldest !== undefined) readerCache.delete(oldest);
    else break;
  }
}

const COPY_ICON = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`;
const DOWN_ICON = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`;

function fnv1a(str: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

function mapActivityHint(meta: ReaderTerminalMeta | null | undefined): TerminalActivityHint {
  if (!meta) return "unknown";
  const p = meta.phase ?? meta.st;
  if (p === "working" || p === "waiting" || p === "blocked" || p === "done" || p === "idle") return p;
  if ((meta.active ?? 0) > 0) return "working";
  return "unknown";
}

function metaFingerprint(meta: ReaderTerminalMeta | null | undefined): string {
  if (!meta) return "";
  return `${meta.st ?? ""}|${meta.phase ?? ""}|${meta.turn}|${meta.changed}|${meta.active ?? 0}|${meta.peek ?? ""}`;
}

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

function appendCopyButtonIfReplyEnd(
  html: string,
  idx: number,
  blocks: readonly TranscriptBlock[],
  copyBuffers: Map<string, string>,
  esc: (s: unknown) => string,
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
  const copyKey = `c:${fnv1a(full)}:${full.length}`;
  copyBuffers.set(copyKey, full);
  return `${html}<div class="rd-reply-foot"><button type="button" class="rd-copy" data-copy="${esc(copyKey)}" aria-label="Copy reply">${COPY_ICON}<span>Copy</span></button></div>`;
}

function renderBlockContent(
  block: TranscriptBlock,
  idx: number,
  blocks: readonly TranscriptBlock[],
  expandedKeys: ReadonlySet<string>,
  copyBuffers: Map<string, string>,
  esc: (s: unknown) => string,
): string {
  const stableBase = blockExpansionKey(block, blocks.length - 1 - idx);
  switch (block.kind) {
    case "prompt": {
      const open = !block.collapsible || expandedKeys.has(stableBase);
      if (!block.collapsible) {
        return `<div class="rd-prompt"><span class="rd-pchev">&gt;</span> ${renderProse(block.text.replace(/\n+/g, " "), esc)}</div>`;
      }
      if (!open) {
        return `<button type="button" class="rd-prompt rd-toggle" data-toggle="${esc(stableBase)}" aria-expanded="false"><span class="rd-pchev">&gt;</span> ${esc(block.preview)} <span class="rd-pmore">▸ +${block.extraLines} lines</span></button>`;
      }
      return `<button type="button" class="rd-prompt open rd-toggle" data-toggle="${esc(stableBase)}" aria-expanded="true"><span class="rd-pchev">&gt;</span> ${esc(block.text)} <span class="rd-pmore">▾ collapse</span></button>`;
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
        .map((it, itemIdx) => renderActionItem(it, `${stableBase}:${itemIdx}:${fnv1a(it.label)}`, expandedKeys, esc))
        .join("");
      return `<div class="rd-burst">${rows}</div>`;
    }

    case "approval":
      return `<div class="rd-approve"><div class="rd-approve-txt">${esc(block.prompt)}</div><div class="rd-approve-acts"><button type="button" class="rd-ap-btn allow" data-approve="${esc(block.allowKey)}">Allow</button><button type="button" class="rd-ap-btn deny" data-approve="esc">Esc</button></div></div>`;

    case "list": {
      const html = `<ul class="rd-list">${block.items
        .map((it) => `<li class="d${it.depth}${it.ordered ? " ord" : ""}">${it.ordered ? `<span class="rd-lnum">${esc(it.marker)}</span> ` : ""}${renderProse(it.text, esc)}</li>`)
        .join("")}</ul>`;
      return appendCopyButtonIfReplyEnd(html, idx, blocks, copyBuffers, esc);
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
      return appendCopyButtonIfReplyEnd(html, idx, blocks, copyBuffers, esc);
    }

    default: {
      const _exhaustive: never = block;
      return _exhaustive;
    }
  }
}

function makeBlockElement(html: string): HTMLElement {
  const el = document.createElement("div");
  el.className = "rd-block";
  el.innerHTML = html;
  return el;
}

function formatSingleLineStatus(status: BottomStatusState): {
  readonly dotClass: string;
  readonly bgCount: number;
  readonly text: string;
  readonly actionLabel: string | null;
} {
  switch (status.kind) {
    case "loading":
      return { dotClass: "rd-spin dim", bgCount: 0, text: "Loading…", actionLabel: null };
    case "working": {
      const parts = [status.label];
      if (status.elapsed) parts.push(status.elapsed);
      if (status.tokens) parts.push(status.tokens);
      const act =
        status.steps.length > 0
          ? `${status.steps.filter((s) => s.kind === "ok").length}/${status.steps.length} ▴`
          : status.queued.length > 0
            ? `${status.queued.length} queued ▴`
            : null;
      return { dotClass: "rd-spin working", bgCount: status.bgCount, text: parts.join(" · "), actionLabel: act };
    }
    case "waiting": {
      const parts = [status.label];
      if (status.elapsed) parts.push(status.elapsed);
      const act = status.queued.length > 0 ? `${status.queued.length} queued ▴` : null;
      return { dotClass: "rd-spin waiting", bgCount: status.bgCount, text: parts.join(" · "), actionLabel: act };
    }
    case "attention": {
      const act = status.queued.length > 0 ? `${status.queued.length} queued ▴` : null;
      return { dotClass: "rd-spin attention", bgCount: status.bgCount, text: status.label, actionLabel: act };
    }
    case "idle": {
      const act = status.queued.length > 0 ? `${status.queued.length} queued ▴` : null;
      return { dotClass: "rd-spin idle", bgCount: status.bgCount, text: status.label, actionLabel: act };
    }
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function renderDrawerHtml(status: BottomStatusState, esc: (s: unknown) => string): string {
  if (status.kind === "loading") return "";
  const parts: string[] = [];
  if (status.kind === "working" && status.steps.length > 0) {
    parts.push(
      `<div class="rd-steps">${status.steps
        .map((s) => `<div class="rd-step ${s.kind}">${s.kind === "ok" ? "✓" : s.kind === "now" ? "●" : "○"} ${esc(s.text)}</div>`)
        .join("")}</div>`,
    );
  }
  if (status.queued.length > 0) {
    parts.push(
      `<div class="rd-qlist">${status.queued
        .slice(0, 3)
        .map(
          (q) =>
            `<div class="rd-qrow"><span class="rd-qi">▸</span><span class="rd-qt">${esc(q.text)}</span>${q.shortcut ? `<button type="button" class="rd-qsend" data-send-now="${esc(q.shortcut)}">Send now</button>` : ""}</div>`,
        )
        .join("")}</div>`,
    );
  }
  return parts.join("");
}

function renderKeyRowsHtml(esc: (s: unknown) => string): string {
  return READER_KEY_ROWS.map((row) => {
    const btns = row
      .map((def) => {
        switch (def.kind) {
          case "key":
            return `<button type="button" class="rd-key" data-k="${esc(def.key)}"${def.ariaLabel ? ` aria-label="${esc(def.ariaLabel)}"` : ""}>${esc(def.label)}</button>`;
          case "mod":
            return `<button type="button" class="rd-key rd-mod" data-m="${esc(def.mod)}" aria-pressed="false">${esc(def.label)}</button>`;
          default: {
            const _exhaustive: never = def;
            return _exhaustive;
          }
        }
      })
      .join("");
    return `<div class="rd-krow">${btns}</div>`;
  }).join("");
}

export function openReader(host: HTMLElement, addr: string, opts: ReaderOpts): ReaderHandle {
  const { adapter, esc, post, toast, openLink, onCompose, canDictate, icons } = opts;
  const cacheKey = `${adapter}:${addr}`;
  const draftKey = `draft:${addr}`;
  const cached = getCachedReader(cacheKey);
  let prefetchedRead = opts.prefetchedRead ?? null;

  host.innerHTML = `<div class="reader">
    <div class="rd-scroll" id="rd-scroll" role="log" aria-live="polite">
      <div class="rd-more-wrap" id="rd-more-wrap" hidden><button type="button" class="rd-more" id="rd-more">Load earlier</button></div>
      <div class="rd-body" id="rd-body"><div class="rd-empty">Loading…</div></div>
    </div>
    <div class="rd-status-dock" id="rd-status-dock">
      <div class="rd-key-toast" id="rd-key-toast" hidden></div>
      <button type="button" class="rd-jump" id="rd-jump" aria-label="Jump to bottom" hidden>${DOWN_ICON}</button>
      <div class="rd-drawer" id="rd-drawer" hidden></div>
      <div class="rd-live" id="rd-live" role="status" aria-live="polite">
        <div class="rd-live-head">
          <span class="rd-spin dim" id="rd-spin" aria-hidden="true"></span>
          <span class="rd-bg-pill" id="rd-bg" hidden></span>
          <span class="rd-live-text" id="rd-live-text">Loading…</span>
          <button type="button" class="rd-live-act" id="rd-live-act" hidden></button>
        </div>
      </div>
    </div>
    <div class="rd-keys-tray" id="rd-keys-tray" hidden>
      <div class="rd-keys-hint" id="rd-keys-hint" hidden>
        <button type="button" class="rd-mod-prompt" id="rd-mod-prompt"></button>
        <button type="button" class="rd-mod-cancel" id="rd-mod-cancel" aria-label="Cancel modifier">×</button>
      </div>
      ${renderKeyRowsHtml(esc)}
    </div>
    <div class="thumbs rd-thumbs" id="rd-thumbs"></div>
    <div class="rd-bar">
      <label class="rd-tool" id="rd-photo-btn" aria-label="Add photo">${icons.photo}<input id="rd-file" type="file" accept="image/*" multiple hidden></label>
      <button class="rd-tool" id="rd-keys-btn" type="button" aria-label="Terminal keys" aria-expanded="false">${icons.kbd}</button>
      <textarea class="rd-in" id="rd-in" rows="1" placeholder="Reply…" autocomplete="off"></textarea>
      <button class="rd-send" id="rd-send" type="button" hidden>Send</button>
      ${canDictate ? `<button class="rd-mic" id="rd-mic" type="button" aria-label="Speak">${icons.mic}</button>` : ""}
    </div>
  </div>`;

  const scrollEl = host.querySelector("#rd-scroll") as HTMLElement;
  const moreWrap = host.querySelector("#rd-more-wrap") as HTMLElement;
  const moreBtn = host.querySelector("#rd-more") as HTMLButtonElement;
  const bodyEl = host.querySelector("#rd-body") as HTMLElement;
  const jumpBtn = host.querySelector("#rd-jump") as HTMLButtonElement;
  const keyToastEl = host.querySelector("#rd-key-toast") as HTMLElement;
  const drawerEl = host.querySelector("#rd-drawer") as HTMLElement;
  const spinEl = host.querySelector("#rd-spin") as HTMLElement;
  const bgEl = host.querySelector("#rd-bg") as HTMLElement;
  const liveTextEl = host.querySelector("#rd-live-text") as HTMLElement;
  const liveActBtn = host.querySelector("#rd-live-act") as HTMLButtonElement;
  const keysTrayEl = host.querySelector("#rd-keys-tray") as HTMLElement;
  const keysHintEl = host.querySelector("#rd-keys-hint") as HTMLElement;
  const modPromptBtn = host.querySelector("#rd-mod-prompt") as HTMLButtonElement;
  const modCancelBtn = host.querySelector("#rd-mod-cancel") as HTMLButtonElement;
  const modButtons = Array.from(keysTrayEl.querySelectorAll<HTMLButtonElement>("[data-m]"));
  const photoBtnEl = host.querySelector("#rd-photo-btn") as HTMLElement;
  const keysBtn = host.querySelector("#rd-keys-btn") as HTMLButtonElement;
  const fileInputEl = host.querySelector("#rd-file") as HTMLInputElement;
  const thumbsEl = host.querySelector("#rd-thumbs") as HTMLElement;
  const inputEl = host.querySelector("#rd-in") as HTMLTextAreaElement;
  const sendBtn = host.querySelector("#rd-send") as HTMLButtonElement;
  const micBtn = host.querySelector("#rd-mic") as HTMLButtonElement | null;

  let machine: ReaderMachineState = createReaderState(adapter, cached);
  const isDisposed = () => machine.fetch.kind === "disposed";
  if (opts.initialMeta) {
    machine = reduceReader(
      machine,
      { kind: "terminal_activity", activity: mapActivityHint(opts.initialMeta), contentChanged: false },
      Date.now(),
    ).state;
  }

  const expandedKeys = new Set<string>();
  const copyBuffers = new Map<string, string>();
  let renderedBlockHtmls: string[] = [];
  let debounceTimer = 0;
  let lastMetaFp = metaFingerprint(opts.initialMeta);
  let lastDrawerHtml = "";
  let lastProgrammaticTop: number | null = null;
  const setScrollTopProgrammatic = (top: number) => {
    scrollEl.scrollTop = top;
    lastProgrammaticTop = scrollEl.scrollTop;
  };

  const syncJumpBtn = () => {
    const dist = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight;
    jumpBtn.hidden = dist < 96;
  };

  const syncMoreBtn = () => {
    const h = machine.history;
    if (h.kind === "loading_older") {
      moreWrap.hidden = false;
      moreBtn.disabled = true;
      moreBtn.textContent = "Loading earlier…";
      return;
    }
    const canLoad = canLoadEarlierHistory(h, Date.now()) && (machine.mergedRaw?.length ?? 0) > 0;
    moreWrap.hidden = !canLoad;
    moreBtn.disabled = false;
    moreBtn.textContent = h.lines > 0 ? `Load earlier (${h.lines} lines loaded)` : "Load earlier";
  };

  let photos: readonly ReaderPhotoItem[] = [];
  const uploadPromises = new Map<number, Promise<string>>();
  let nextPhotoId = 1;
  let sendPhase: ReaderSendPhase = { kind: "editing" };
  let keysState: KeysPanelState = createKeysPanelState();
  let keyRefreshTimer = 0;
  let keyToastTimer = 0;
  let keyQueue: Promise<void> = Promise.resolve();
  let lastInputValue = localStorage.getItem(draftKey) ?? "";
  let chordConsumedInKeydown = false;
  inputEl.value = lastInputValue;

  const showKeyToast = (text: string) => {
    keyToastEl.textContent = text;
    keyToastEl.hidden = false;
    if (keyToastTimer) clearTimeout(keyToastTimer);
    keyToastTimer = window.setTimeout(() => {
      keyToastTimer = 0;
      keyToastEl.hidden = true;
    }, 1100);
  };

  const scheduleKeyRefresh = () => {
    if (keyRefreshTimer) clearTimeout(keyRefreshTimer);
    keyRefreshTimer = window.setTimeout(() => {
      keyRefreshTimer = 0;
      if (!isDisposed()) dispatch({ kind: "refresh_requested" });
    }, 400);
  };

  const syncTextareaSize = () => {
    if (!inputEl.value) {
      inputEl.style.height = "44px";
      inputEl.style.overflowY = "hidden";
      return;
    }
    inputEl.style.height = "auto";
    // Include 2px vertical border for border-box height parity with scrollHeight.
    const { heightPx, scrollable } = computeTextareaHeight(inputEl.scrollHeight + 2);
    inputEl.style.height = `${heightPx}px`;
    inputEl.style.overflowY = scrollable ? "auto" : "hidden";
  };

  const syncSendBtn = () => {
    const busy = sendPhase.kind !== "editing";
    fileInputEl.disabled = busy;
    photoBtnEl.classList.toggle("disabled", busy);
    const mode = readerActionMode(sendPhase, inputEl.value, photos.length, canDictate);
    switch (mode.kind) {
      case "mic":
        sendBtn.hidden = true;
        sendBtn.disabled = true;
        if (micBtn) micBtn.hidden = false;
        return;
      case "send":
        sendBtn.hidden = false;
        sendBtn.textContent = mode.label;
        sendBtn.disabled = mode.disabled;
        if (micBtn) micBtn.hidden = true;
        return;
      default: {
        const _exhaustive: never = mode;
        return _exhaustive;
      }
    }
  };

  const drawThumbs = () => {
    thumbsEl.innerHTML = photos
      .map((p) => {
        const cls = p.state.kind === "uploading" ? "up" : p.state.kind === "error" ? "err" : "";
        const title = p.state.kind === "error" ? ` title="${esc(p.state.message)}"` : "";
        return `<div class="thumb ${cls}" data-pid="${p.id}"${title}>
          <img src="${p.previewUrl}" alt="${esc(p.name)}">${p.state.kind === "uploading" ? `<span class="tspin">${icons.spin}</span>` : ""}
          <button class="x" type="button" data-rm="${p.id}" aria-label="Remove photo">×</button></div>`;
      })
      .join("");
    syncSendBtn();
  };

  const attachImages = (picked: File[]) => {
    if (!picked.length || isDisposed() || sendPhase.kind !== "editing") return;
    for (const f of picked) {
      const id = nextPhotoId++;
      const name = normalizePhotoName(f.name, Date.now());
      const previewUrl = URL.createObjectURL(f);
      photos = addReaderPhoto(photos, id, name, previewUrl);
      const p = shrink(f)
        .then((data) => post("put", { terminal: addr, name, data }) as Promise<{ path?: string }>)
        .then(
          (r) => {
            const path = String(r?.path ?? "");
            if (!path) throw new Error("Upload returned no path");
            uploadPromises.delete(id);
            if (!isDisposed() && photos.some((item) => item.id === id)) {
              photos = resolveReaderPhoto(photos, id, path);
              drawThumbs();
            }
            return path;
          },
          (err) => {
            uploadPromises.delete(id);
            const msg = (err as Error).message || "Upload failed";
            if (!isDisposed() && photos.some((item) => item.id === id)) {
              photos = failReaderPhoto(photos, id, msg);
              drawThumbs();
              toast(`Photo upload failed: ${msg}`);
            }
            throw err;
          },
        );
      uploadPromises.set(id, p);
      // Prevent unhandled rejection when an upload fails while the user is still editing.
      p.catch(() => {});
    }
    drawThumbs();
  };

  const paintKeysPanel = () => {
    switch (keysState.kind) {
      case "closed":
        keysTrayEl.hidden = true;
        keysBtn.classList.remove("on");
        keysBtn.setAttribute("aria-expanded", "false");
        keysHintEl.hidden = true;
        inputEl.placeholder = "Reply…";
        inputEl.classList.remove("mod-armed");
        modButtons.forEach((b) => {
          b.classList.remove("on");
          b.setAttribute("aria-pressed", "false");
        });
        return;
      case "open": {
        keysTrayEl.hidden = false;
        keysBtn.classList.add("on");
        keysBtn.setAttribute("aria-expanded", "true");
        const armed = keysState.armedMod;
        modButtons.forEach((b) => {
          const on = b.dataset.m === armed;
          b.classList.toggle("on", on);
          b.setAttribute("aria-pressed", String(on));
        });
        if (armed !== "none") {
          const modLabel = armed === "alt" ? "Alt" : "Ctrl";
          keysHintEl.hidden = false;
          modPromptBtn.textContent = `${modLabel} + next key (tap below or type…)`;
          inputEl.placeholder = `${modLabel} + next key…`;
          inputEl.classList.add("mod-armed");
        } else {
          keysHintEl.hidden = true;
          inputEl.placeholder = "Reply…";
          inputEl.classList.remove("mod-armed");
        }
        return;
      }
      default: {
        const _exhaustive: never = keysState;
        return _exhaustive;
      }
    }
  };

  const sendTerminalKey = (keyName: string) => {
    keysState = reduceKeysPanel(keysState, { kind: "key_dispatched", keyName });
    paintKeysPanel();
    keyQueue = keyQueue.then(async () => {
      if (isDisposed()) return;
      try {
        await post("keys", { terminal: addr, keys: [keyName] });
        if (isDisposed()) return;
        showKeyToast(`Sent ${keyName}`);
        dispatch({ kind: "refresh_requested" });
        scheduleKeyRefresh();
      } catch (err) {
        if (!isDisposed()) toast((err as Error).message);
      }
    });
  };

  const paintStatusStrip = () => {
    const view = formatSingleLineStatus(machine.status);
    if (spinEl.className !== view.dotClass) spinEl.className = view.dotClass;
    if (view.bgCount > 0) {
      bgEl.hidden = false;
      const txt = String(view.bgCount);
      if (bgEl.textContent !== txt) bgEl.textContent = txt;
      bgEl.setAttribute("aria-label", `${view.bgCount} background task${view.bgCount === 1 ? "" : "s"}`);
    } else {
      bgEl.hidden = true;
    }
    if (liveTextEl.textContent !== view.text) liveTextEl.textContent = view.text;
    if (view.actionLabel && statusHasDrawerContent(machine.status)) {
      liveActBtn.hidden = false;
      const label = machine.drawer.kind === "open" ? view.actionLabel.replace("▴", "▾") : view.actionLabel;
      if (liveActBtn.textContent !== label) liveActBtn.textContent = label;
      liveActBtn.setAttribute("aria-expanded", String(machine.drawer.kind === "open"));
    } else {
      liveActBtn.hidden = true;
    }

    const showDrawer = machine.drawer.kind === "open" && statusHasDrawerContent(machine.status);
    drawerEl.hidden = !showDrawer;
    if (showDrawer) {
      const nextDrawer = renderDrawerHtml(machine.status, esc);
      if (nextDrawer !== lastDrawerHtml) {
        lastDrawerHtml = nextDrawer;
        drawerEl.innerHTML = nextDrawer;
      }
    }
  };

  const findVisibleAnchor = (): { el: HTMLElement; top: number } | null => {
    const scrollTopEdge = scrollEl.getBoundingClientRect().top;
    const children = bodyEl.children;
    for (let i = 0; i < children.length; i++) {
      const child = children[i] as HTMLElement;
      const rect = child.getBoundingClientRect();
      if (rect.bottom >= scrollTopEdge + 1) {
        return { el: child, top: rect.top };
      }
    }
    const first = bodyEl.firstElementChild as HTMLElement | null;
    return first ? { el: first, top: first.getBoundingClientRect().top } : null;
  };

  const paintTranscript = (reason: "initial" | "live" | "older" | "toggle") => {
    const parsed = machine.parsed;
    if (!parsed) {
      paintStatusStrip();
      syncMoreBtn();
      return;
    }

    copyBuffers.clear();
    const nextHtmls = parsed.blocks.length
      ? parsed.blocks.map((b, i) => renderBlockContent(b, i, parsed.blocks, expandedKeys, copyBuffers, esc))
      : [`<div class="rd-empty">Waiting for output…</div>`];

    const plan = planBlockPatch(renderedBlockHtmls, nextHtmls);
    if (plan.kind !== "noop") {
      const prevHeight = scrollEl.scrollHeight;
      const prevTop = scrollEl.scrollTop;
      const anchor = reason === "older" || machine.scroll.kind === "reading_history" ? findVisibleAnchor() : null;
      const shouldPinBottom =
        reason === "initial" ||
        (reason === "live" && machine.scroll.kind === "pinned_bottom");

      if (renderedBlockHtmls.length === 0) {
        const frag = document.createDocumentFragment();
        for (const h of nextHtmls) frag.appendChild(makeBlockElement(h));
        bodyEl.replaceChildren(frag);
      } else if (plan.kind === "prepend") {
        const frag = document.createDocumentFragment();
        for (let i = 0; i < plan.count; i++) frag.appendChild(makeBlockElement(nextHtmls[i]!));
        bodyEl.prepend(frag);
      } else {
        // Patch only the changed/appended tail blocks; keep all earlier DOM nodes intact.
        while (bodyEl.children.length > plan.prefixMatched) {
          bodyEl.lastElementChild?.remove();
        }
        const frag = document.createDocumentFragment();
        for (let i = plan.prefixMatched; i < nextHtmls.length; i++) {
          frag.appendChild(makeBlockElement(nextHtmls[i]!));
        }
        bodyEl.append(frag);
      }
      renderedBlockHtmls = nextHtmls;

      if (reason === "older") {
        if (anchor && anchor.el.isConnected) {
          const delta = anchor.el.getBoundingClientRect().top - anchor.top;
          if (delta !== 0) setScrollTopProgrammatic(Math.max(0, prevTop + delta));
        } else {
          const delta = scrollEl.scrollHeight - prevHeight;
          setScrollTopProgrammatic(Math.max(0, prevTop + delta));
        }
      } else if (reason === "toggle") {
        setScrollTopProgrammatic(prevTop);
      } else if (shouldPinBottom) {
        setScrollTopProgrammatic(scrollEl.scrollHeight);
      } else if (anchor && anchor.el.isConnected) {
        const delta = anchor.el.getBoundingClientRect().top - anchor.top;
        if (Math.abs(delta) > 0.5) setScrollTopProgrammatic(Math.max(0, prevTop + delta));
      }
      syncJumpBtn();
    }

    paintStatusStrip();
    syncMoreBtn();
  };

  async function executeFetch(reqId: number, lines: number, etag: string | null) {
    try {
      let response: Response;
      if (lines === 0 && prefetchedRead) {
        const p = prefetchedRead;
        prefetchedRead = null;
        response = await p;
      } else {
        const headers: Record<string, string> = {};
        if (etag) headers["if-none-match"] = etag;
        response = await fetch(`/api/read?t=${encodeURIComponent(addr)}&lines=${lines}`, {
          cache: "no-store",
          headers,
        });
      }
      if (isDisposed()) return;
      if (response.status === 304) {
        dispatch({ kind: "fetch_not_modified", reqId, etag: response.headers.get("etag") ?? etag });
        return;
      }
      if (!response.ok) {
        dispatch({ kind: "fetch_error", reqId });
        return;
      }
      const nextEtag = response.headers.get("etag");
      const j = (await response.json()) as { text?: string; screen?: string; how?: unknown; complete?: unknown };
      if (isDisposed()) return;
      const raw = typeof j.text === "string" ? j.text : typeof j.screen === "string" ? j.screen : "";
      dispatch({
        kind: "fetch_ok",
        reqId,
        raw,
        how: parseReadHow(j.how),
        complete: j.complete === true,
        etag: nextEtag,
      });
    } catch {
      if (!isDisposed()) {
        dispatch({ kind: "fetch_error", reqId });
      }
    }
  }

  function runEffect(eff: ReaderEffect) {
    switch (eff.kind) {
      case "fetch":
        void executeFetch(eff.reqId, eff.lines, eff.etag);
        return;
      case "schedule_refresh":
        if (debounceTimer || machine.fetch.kind === "disposed") return;
        debounceTimer = window.setTimeout(() => {
          debounceTimer = 0;
          dispatch({ kind: "refresh_requested" });
        }, eff.delayMs);
        return;
      case "paint":
        if (eff.reason === "status_only") {
          paintStatusStrip();
          syncMoreBtn();
        } else {
          paintTranscript(eff.reason);
        }
        return;
      default: {
        const _exhaustive: never = eff;
        return _exhaustive;
      }
    }
  }

  function dispatch(event: ReaderEvent) {
    const res = reduceReader(machine, event, Date.now());
    machine = res.state;
    if (machine.mergedRaw !== null && machine.parsed !== null) {
      setCachedReader(cacheKey, {
        mergedRaw: machine.mergedRaw,
        parsed: machine.parsed,
        screenEtag: machine.screenEtag,
        hasOlderHistory: machine.hasOlderHistory,
      });
    }
    for (const eff of res.effects) runEffect(eff);
  }

  async function submitReply() {
    if (!canSubmitReaderInput(sendPhase, inputEl.value, photos.length)) return;
    sendPhase = beginReaderSubmit(sendPhase, photos);
    syncSendBtn();
    inputEl.disabled = true;
    try {
      const snapshot = [...photos];
      const paths = snapshot.length
        ? await Promise.all(
            snapshot.map((item) => {
              switch (item.state.kind) {
                case "ready":
                  return Promise.resolve(item.state.path);
                case "uploading": {
                  const pending = uploadPromises.get(item.id);
                  return pending ?? Promise.reject(new Error("Photo upload interrupted"));
                }
                case "error":
                  return Promise.reject(new Error(item.state.message));
                default: {
                  const _exhaustive: never = item.state;
                  return _exhaustive;
                }
              }
            }),
          )
        : [];
      if (isDisposed()) return;
      sendPhase = { kind: "sending" };
      syncSendBtn();
      const rawTextAtSend = inputEl.value;
      const payload = buildReaderSubmitPayload(rawTextAtSend, paths);
      if (payload) {
        await post("send", { terminal: addr, text: payload });
      }
      if (isDisposed()) {
        if (localStorage.getItem(draftKey) === rawTextAtSend) {
          localStorage.removeItem(draftKey);
        }
        return;
      }
      if (activeArmedModifier(keysState) !== "none") {
        keysState = reduceKeysPanel(keysState, { kind: "clear_modifier" });
        paintKeysPanel();
      }
      for (const p of photos) URL.revokeObjectURL(p.previewUrl);
      photos = [];
      uploadPromises.clear();
      inputEl.value = "";
      lastInputValue = "";
      localStorage.removeItem(draftKey);
      syncTextareaSize();
      drawThumbs();
      dispatch({ kind: "refresh_requested" });
      scheduleKeyRefresh();
    } catch (err) {
      if (!isDisposed()) toast(`Could not send: ${(err as Error).message}`);
    } finally {
      if (!isDisposed()) {
        sendPhase = { kind: "editing" };
        inputEl.disabled = false;
        syncSendBtn();
      }
    }
  }

  moreBtn.onclick = () => {
    dispatch({ kind: "load_older_requested" });
  };

  jumpBtn.onclick = () => {
    dispatch({ kind: "jump_to_bottom" });
    scrollEl.scrollTo({ top: scrollEl.scrollHeight, behavior: "smooth" });
  };

  liveActBtn.onclick = () => {
    dispatch({ kind: "toggle_drawer" });
  };

  scrollEl.addEventListener(
    "scroll",
    () => {
      syncJumpBtn();
      const isEcho = lastProgrammaticTop !== null && Math.abs(scrollEl.scrollTop - lastProgrammaticTop) <= 1;
      lastProgrammaticTop = null;
      dispatch({
        kind: "scroll",
        scrollTop: scrollEl.scrollTop,
        scrollHeight: scrollEl.scrollHeight,
        clientHeight: scrollEl.clientHeight,
        userInitiated: !isEcho,
      });
    },
    { passive: true },
  );

  scrollEl.addEventListener("click", (e) => {
    if (machine.drawer.kind === "open") dispatch({ kind: "close_drawer" });
    const target = e.target as HTMLElement;
    const linkEl = target.closest("[data-link]") as HTMLElement | null;
    if (linkEl) {
      openLink(linkEl.dataset.link!.replace(/&amp;/g, "&"));
      return;
    }
    const toggleEl = target.closest("[data-toggle]") as HTMLElement | null;
    if (toggleEl && machine.parsed) {
      const k = toggleEl.dataset.toggle!;
      if (expandedKeys.has(k)) expandedKeys.delete(k);
      else expandedKeys.add(k);
      paintTranscript("toggle");
      return;
    }
    const copyEl = target.closest("[data-copy]") as HTMLElement | null;
    if (copyEl) {
      const txt = copyBuffers.get(copyEl.dataset.copy!);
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
        () => {
          toast(key === "esc" ? "Esc sent" : "Approved");
          dispatch({ kind: "refresh_requested" });
        },
        (err) => toast((err as Error).message),
      );
    }
  });

  drawerEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("[data-send-now]") as HTMLElement | null;
    if (!btn) return;
    const shortcut = btn.dataset.sendNow!;
    void post("keys", { terminal: addr, keys: [shortcut] }).then(
      () => {
        toast("Sent now");
        dispatch({ kind: "close_drawer" });
        dispatch({ kind: "refresh_requested" });
      },
      (err) => toast((err as Error).message),
    );
  });

  keysBtn.addEventListener("mousedown", (e) => e.preventDefault());
  keysBtn.onclick = () => {
    keysState = reduceKeysPanel(keysState, { kind: "toggle_panel" });
    paintKeysPanel();
  };

  keysTrayEl.addEventListener("mousedown", (e) => {
    if ((e.target as Element).closest("button")) e.preventDefault();
  });

  modPromptBtn.onclick = () => {
    inputEl.focus();
  };

  modCancelBtn.onclick = () => {
    keysState = reduceKeysPanel(keysState, { kind: "clear_modifier" });
    paintKeysPanel();
  };

  keysTrayEl.addEventListener("click", (e) => {
    const btn = (e.target as HTMLElement).closest("button") as HTMLButtonElement | null;
    if (!btn) return;
    if (btn.dataset.m === "ctrl" || btn.dataset.m === "alt") {
      keysState = reduceKeysPanel(keysState, { kind: "toggle_modifier", mod: btn.dataset.m });
      paintKeysPanel();
      return;
    }
    if (btn.dataset.k) {
      const keyName = combineModifierWithKey(activeArmedModifier(keysState), btn.dataset.k);
      sendTerminalKey(keyName);
    }
  });

  fileInputEl.addEventListener("change", () => {
    const picked = Array.from(fileInputEl.files ?? []);
    fileInputEl.value = "";
    attachImages(picked);
  });

  thumbsEl.addEventListener("click", (e) => {
    if (sendPhase.kind !== "editing") return;
    const rm = ((e.target as HTMLElement).closest("[data-rm]") as HTMLElement | null)?.dataset.rm;
    if (!rm) return;
    const id = Number(rm);
    const res = removeReaderPhoto(photos, id);
    if (!res.removed) return;
    URL.revokeObjectURL(res.removed.previewUrl);
    uploadPromises.delete(id);
    photos = res.photos;
    drawThumbs();
  });

  inputEl.addEventListener("paste", (e) => {
    if (sendPhase.kind !== "editing") return;
    const imgs = extractClipboardImages(e.clipboardData);
    if (!imgs.length) return;
    e.preventDefault();
    attachImages(imgs);
  });

  inputEl.addEventListener("keydown", (e) => {
    chordConsumedInKeydown = false;
    const act = decideTextareaKeyAction({
      key: e.key,
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      shiftKey: e.shiftKey,
      altKey: e.altKey,
      armedMod: activeArmedModifier(keysState),
    });
    switch (act.kind) {
      case "send_key":
        e.preventDefault();
        chordConsumedInKeydown = true;
        queueMicrotask(() => {
          chordConsumedInKeydown = false;
        });
        sendTerminalKey(act.keyName);
        return;
      case "submit":
        e.preventDefault();
        void submitReply();
        return;
      case "pass":
        return;
      default: {
        const _exhaustive: never = act;
        return _exhaustive;
      }
    }
  });

  inputEl.addEventListener("keyup", () => {
    chordConsumedInKeydown = false;
  });

  inputEl.addEventListener("beforeinput", (e) => {
    if (chordConsumedInKeydown) {
      chordConsumedInKeydown = false;
      e.preventDefault();
      return;
    }
    const act = decideBeforeInputKeyAction({
      armedMod: activeArmedModifier(keysState),
      inputType: e.inputType,
      data: e.data,
      cancelable: e.cancelable,
    });
    if (act.kind === "send_key") {
      e.preventDefault();
      sendTerminalKey(act.keyName);
    }
  });

  inputEl.addEventListener("input", () => {
    const armed = activeArmedModifier(keysState);
    if (armed !== "none") {
      const extracted = extractAppendedChordChar(
        lastInputValue,
        inputEl.value,
        inputEl.selectionStart ?? inputEl.value.length,
      );
      if (extracted) {
        inputEl.value = extracted.reverted;
        inputEl.setSelectionRange(extracted.caret, extracted.caret);
        sendTerminalKey(combineModifierWithKey(armed, extracted.keyName));
        syncTextareaSize();
        syncSendBtn();
        return;
      }
    }
    lastInputValue = inputEl.value;
    if (lastInputValue) localStorage.setItem(draftKey, lastInputValue);
    else localStorage.removeItem(draftKey);
    syncTextareaSize();
    syncSendBtn();
  });

  sendBtn.onclick = () => {
    void submitReply();
  };
  if (micBtn) micBtn.onclick = () => onCompose();

  const onVis = () => {
    dispatch({
      kind: "visibility",
      visibility: document.visibilityState === "visible" ? "visible" : "hidden",
    });
  };
  document.addEventListener("visibilitychange", onVis);

  const pollTimer = window.setInterval(() => {
    dispatch({ kind: "tick" });
  }, READER_TIMINGS.workingPollMs);

  // Pin .term to window.visualViewport when the mobile software keyboard opens on #rd-in.
  const vv = window.visualViewport;
  const termEl = host.closest(".term") as HTMLElement | null;
  const syncReaderViewport = () => {
    if (!termEl || document.querySelector(".scrim")) return;
    if (!vv) {
      termEl.style.height = "";
      termEl.style.transform = "";
      return;
    }
    const vp = computeSheetViewport({
      layoutHeight: window.innerHeight,
      visualHeight: vv.height,
      offsetTop: vv.offsetTop,
      inputFocused: document.activeElement === inputEl,
      windowScrollY: window.scrollY,
    });
    if (vp.keyboard === "open") {
      if (window.scrollY || window.scrollX) window.scrollTo(0, 0);
      termEl.style.height = `${vp.height}px`;
      termEl.style.transform = vp.top ? `translate3d(0, ${vp.top}px, 0)` : "";
    } else {
      termEl.style.height = "";
      termEl.style.transform = "";
    }
  };
  vv?.addEventListener("resize", syncReaderViewport);
  vv?.addEventListener("scroll", syncReaderViewport);
  inputEl.addEventListener("focus", syncReaderViewport);
  inputEl.addEventListener("blur", syncReaderViewport);

  // Keep pinned_bottom views flush when iOS safe-area, URL bar, or soft keyboard resizes .rd-scroll.
  const resizeObserver =
    typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (isDisposed()) return;
          if (machine.scroll.kind === "pinned_bottom") {
            setScrollTopProgrammatic(scrollEl.scrollHeight);
          }
          syncJumpBtn();
        })
      : null;
  resizeObserver?.observe(scrollEl);

  syncTextareaSize();
  syncSendBtn();
  paintKeysPanel();
  if (cached) {
    paintTranscript("initial");
  } else {
    paintStatusStrip();
    syncMoreBtn();
  }
  dispatch({ kind: "mount" });

  return {
    notifyStateChange(meta) {
      if (meta !== undefined) {
        const fp = metaFingerprint(meta);
        const contentChanged = fp !== lastMetaFp;
        lastMetaFp = fp;
        dispatch({
          kind: "terminal_activity",
          activity: mapActivityHint(meta),
          contentChanged,
        });
        return;
      }
      dispatch({ kind: "refresh_requested" });
    },
    syncDraft() {
      if (isDisposed() || sendPhase.kind !== "editing") return;
      const next = localStorage.getItem(draftKey) ?? "";
      if (inputEl.value !== next) {
        inputEl.value = next;
        lastInputValue = next;
        syncTextareaSize();
        syncSendBtn();
      }
    },
    dispose() {
      dispatch({ kind: "dispose" });
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = 0;
      }
      if (keyRefreshTimer) {
        clearTimeout(keyRefreshTimer);
        keyRefreshTimer = 0;
      }
      if (keyToastTimer) {
        clearTimeout(keyToastTimer);
        keyToastTimer = 0;
      }
      for (const p of photos) URL.revokeObjectURL(p.previewUrl);
      photos = [];
      uploadPromises.clear();
      clearInterval(pollTimer);
      resizeObserver?.disconnect();
      vv?.removeEventListener("resize", syncReaderViewport);
      vv?.removeEventListener("scroll", syncReaderViewport);
      if (termEl && !document.querySelector(".scrim")) {
        termEl.style.height = "";
        termEl.style.transform = "";
      }
      document.removeEventListener("visibilitychange", onVis);
      host.innerHTML = "";
    },
  };
}
