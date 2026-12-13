// Pure, zero-DOM, zero-wall-clock explicit state machine for Clean Reader.
// Models:
// - Fast screen-first fetch (lines=0) + lazy older history (300 -> 900 -> 2000 -> 5000)
// - Out-of-order HTTP response rejection via monotonic reqId
// - History-preserving tail merge (prevents 92% transcript collapse when done -> working)
// - Strict single-line Antigravity bottom status dock with anti-flicker hysteresis
// - Explicit scroll anchor mode & incremental block reconciliation plan
import {
  parseTranscript,
  stripAnsi,
  type AgentAdapterId,
  type LiveProgress,
  type LiveStep,
  type ParsedTranscript,
  type QueuedEntry,
  type TranscriptBlock,
} from "./transcript.ts";
import {
  canLoadEarlierHistory,
  createHistoryDepthState,
  notifyHistoryTerminalIdle,
  requestEarlierHistory,
  settleHistoryLoad,
  type HistoryDepthState,
} from "./reader-history.ts";

export const READER_TIMINGS = {
  liveHoldMs: 2500,
  workingPollMs: 700,
  debounceMs: 140,
  retryDelayMs: 100,
  autoLoadTopPx: 120,
  pinBottomThresholdPx: 48,
  unpinThresholdPx: 72,
  maxMergedLines: 6500,
} as const;

export type TerminalActivityHint = "unknown" | "working" | "waiting" | "blocked" | "done" | "idle";

export type ReadHow = "screen" | "stitched" | "history" | "unknown";

export type ReaderFetchPhase =
  | { readonly kind: "idle" }
  | {
      readonly kind: "fetching";
      readonly reqId: number;
      readonly mode: "screen" | "older";
      readonly requestedLines: number;
      readonly queued: "none" | "screen" | "older";
    }
  | { readonly kind: "disposed" };

export type ScrollAnchorState =
  | { readonly kind: "pinned_bottom" }
  | { readonly kind: "reading_history"; readonly distanceFromBottom: number };

export type BottomDrawerState =
  | { readonly kind: "closed" }
  | { readonly kind: "open" };

/**
 * Explicit discriminated union for the fixed single-line bottom status strip.
 * INVARIANT: Every variant renders inside the exact same single-line 34px slot (0px height delta).
 * Steps and queued details open ONLY inside an out-of-flow overlay drawer when tapped.
 */
export type BottomStatusState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "working";
      readonly label: string;
      readonly elapsed: string | null;
      readonly bgCount: number;
      readonly tokens: string | null;
      readonly steps: readonly LiveStep[];
      readonly queued: readonly QueuedEntry[];
      readonly holdUntil: number;
    }
  | {
      readonly kind: "waiting";
      readonly label: string;
      readonly elapsed: string | null;
      readonly bgCount: number;
      readonly queued: readonly QueuedEntry[];
      readonly holdUntil: number;
    }
  | {
      readonly kind: "attention";
      readonly label: string;
      readonly bgCount: number;
      readonly queued: readonly QueuedEntry[];
    }
  | {
      readonly kind: "idle";
      readonly label: string;
      readonly bgCount: number;
      readonly queued: readonly QueuedEntry[];
    };

export type ReaderVisibility = "visible" | "hidden";

export type ReaderMachineState = {
  readonly adapter: AgentAdapterId;
  readonly nextReqId: number;
  readonly fetch: ReaderFetchPhase;
  readonly history: HistoryDepthState;
  readonly scroll: ScrollAnchorState;
  readonly status: BottomStatusState;
  readonly drawer: BottomDrawerState;
  readonly visibility: ReaderVisibility;
  readonly terminalActivity: TerminalActivityHint;
  readonly mergedRaw: string | null;
  readonly screenEtag: string | null;
  readonly parsed: ParsedTranscript | null;
  readonly hasOlderHistory: boolean;
  readonly lastScreenAt: number;
  readonly renderedBlockCount: number;
};

export type ReaderEffect =
  | { readonly kind: "fetch"; readonly reqId: number; readonly lines: number; readonly mode: "screen" | "older"; readonly etag: string | null }
  | { readonly kind: "schedule_refresh"; readonly delayMs: number }
  | { readonly kind: "paint"; readonly reason: "initial" | "live" | "older" | "status_only" };

export type ReaderEvent =
  | { readonly kind: "mount" }
  | { readonly kind: "refresh_requested" }
  | { readonly kind: "load_older_requested" }
  | {
      readonly kind: "fetch_not_modified";
      readonly reqId: number;
      readonly etag: string | null;
    }
  | {
      readonly kind: "fetch_ok";
      readonly reqId: number;
      readonly raw: string;
      readonly how: ReadHow;
      readonly complete: boolean;
      readonly etag: string | null;
    }
  | { readonly kind: "fetch_error"; readonly reqId: number }
  | { readonly kind: "terminal_activity"; readonly activity: TerminalActivityHint; readonly contentChanged: boolean }
  | {
      readonly kind: "scroll";
      readonly scrollTop: number;
      readonly scrollHeight: number;
      readonly clientHeight: number;
      readonly userInitiated: boolean;
    }
  | { readonly kind: "jump_to_bottom" }
  | { readonly kind: "toggle_drawer" }
  | { readonly kind: "close_drawer" }
  | { readonly kind: "visibility"; readonly visibility: ReaderVisibility }
  | { readonly kind: "tick" }
  | { readonly kind: "dispose" };

export function parseReadHow(raw: unknown): ReadHow {
  if (raw === "screen" || raw === "stitched" || raw === "history") return raw;
  return "unknown";
}

export function createReaderState(
  adapter: AgentAdapterId,
  initial?: {
    readonly mergedRaw: string;
    readonly parsed: ParsedTranscript;
    readonly screenEtag: string | null;
    readonly hasOlderHistory: boolean;
  },
): ReaderMachineState {
  return {
    adapter,
    nextReqId: 1,
    fetch: { kind: "idle" },
    history: createHistoryDepthState(),
    scroll: { kind: "pinned_bottom" },
    status: initial ? deriveBottomStatus({ kind: "loading" }, initial.parsed, "unknown", 0) : { kind: "loading" },
    drawer: { kind: "closed" },
    visibility: "visible",
    terminalActivity: "unknown",
    mergedRaw: initial?.mergedRaw ?? null,
    screenEtag: initial?.screenEtag ?? null,
    parsed: initial?.parsed ?? null,
    hasOlderHistory: initial?.hasOlderHistory ?? false,
    lastScreenAt: 0,
    renderedBlockCount: initial?.parsed.blocks.length ?? 0,
  };
}

function isLiveFooterOrChromeLine(trimmed: string): boolean {
  if (!trimmed) return true;
  if (/^[\s─━═╌╍┄┅┈┉\-_=~•·┌┐└┘├┤┬┴┼╭╮╰╯┃│]+$/.test(trimmed)) return true;
  if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷·✢✳✶✻✽]\s+/.test(trimmed)) return true;
  if (/^[•●]\s*(?:Working|Waiting(?:\s+for\s+background\s+terminal)?|Compacting\s+context)\b/i.test(trimmed)) return true;
  if (/^(?:❯|>|›)(?:\s+(?:Accept-edits|Plan|Ask Codex|Press up)|\s*$)/i.test(trimmed)) return true;
  if (/accept-edits|bypass permissions|shift\+tab|esc to (?:cancel|interrupt)|\?\s*for shortcuts|weekly limit|Update available!\s*Run:/i.test(trimmed)) return true;
  if (/^\[hc\]\s+only its screen:/i.test(trimmed)) return true;
  return false;
}

function normalizeAnchorLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

/**
 * Pure, deterministic history-preserving transcript merger.
 * Guarantees that receiving a shorter `how="screen"` snapshot while working NEVER collapses
 * previously loaded scrollback history.
 */
export function mergeTranscriptRaw(
  prevRaw: string | null,
  incomingRaw: string,
  meta: { readonly how: ReadHow; readonly requestedLines: number; readonly complete: boolean },
): { readonly merged: string; readonly hasOlderHistory: boolean } {
  const incomingClean = stripAnsi(incomingRaw);
  if (prevRaw === null || prevRaw.length === 0) {
    return {
      merged: incomingClean,
      hasOlderHistory: meta.requestedLines > 0 && (meta.how === "stitched" || meta.how === "history"),
    };
  }
  if (incomingClean.length === 0) {
    return { merged: prevRaw, hasOlderHistory: true };
  }
  if (incomingClean === prevRaw) {
    return {
      merged: prevRaw,
      hasOlderHistory: meta.requestedLines > 0 && (meta.how === "stitched" || meta.how === "history"),
    };
  }

  // Authoritative deeper history read replaces previous text if it is at least as long.
  if (meta.requestedLines > 0 && meta.how !== "screen") {
    if (incomingClean.length >= prevRaw.length) {
      return { merged: incomingClean, hasOlderHistory: true };
    }
  }

  const prevLines = prevRaw.split("\n");
  const nextLines = incomingClean.split("\n");

  // If incoming is already longer than prev and covers the whole buffer (e.g. normal-screen terminal growing),
  // check if prev's early lines are already present in incoming.
  const prevNorm = prevLines.map(normalizeAnchorLine);
  const nextNorm = nextLines.map(normalizeAnchorLine);

  // Collect stable non-chrome candidate indices from the top half of incoming screen.
  const nextCandidates: number[] = [];
  for (let j = 0; j < nextLines.length; j++) {
    const n = nextNorm[j]!;
    if (n.length >= 6 && !isLiveFooterOrChromeLine(n)) {
      nextCandidates.push(j);
      if (nextCandidates.length >= 30) break;
    }
  }

  // Try matching a 3-line, 2-line, then 1-line (len >= 18) anchor from the earliest stable lines in incoming
  // against the LAST matching occurrence in prevLines (preferring the tail of history).
  for (const runLen of [3, 2, 1] as const) {
    const minChars = runLen === 1 ? 18 : 6;
    for (let c = 0; c <= nextCandidates.length - runLen; c++) {
      const startNext = nextCandidates[c]!;
      const sig: string[] = [];
      let valid = true;
      for (let k = 0; k < runLen; k++) {
        const s = nextNorm[nextCandidates[c + k]!]!;
        if (s.length < minChars) {
          valid = false;
          break;
        }
        sig.push(s);
      }
      if (!valid) continue;

      // Scan prevLines backwards to find the newest occurrence of this anchor sequence.
      for (let i = prevLines.length - 1; i >= 0; i--) {
        if (prevNorm[i] !== sig[0]) continue;
        let ok = true;
        if (runLen > 1) {
          let pCursor = i;
          for (let k = 1; k < runLen; k++) {
            let found = false;
            const limit = Math.min(prevLines.length - 1, pCursor + 6);
            for (let p = pCursor + 1; p <= limit; p++) {
              if (prevNorm[p] === sig[k]) {
                pCursor = p;
                found = true;
                break;
              }
            }
            if (!found) {
              ok = false;
              break;
            }
          }
        }
        if (ok) {
          // Stitch: keep everything in prev strictly BEFORE index `i`, then incoming from `startNext` onward!
          const prefix = prevLines.slice(0, i);
          const suffix = nextLines.slice(startNext);
          const combined = prefix.length ? [...prefix, ...suffix] : suffix;
          const bounded =
            combined.length > READER_TIMINGS.maxMergedLines
              ? combined.slice(combined.length - READER_TIMINGS.maxMergedLines)
              : combined;
          return {
            merged: bounded.join("\n"),
            hasOlderHistory: prefix.length > 0,
          };
        }
      }
    }
  }

  // Fallback: no direct line overlap (e.g. fast output jumped > 1 full screen while working).
  // If we already hold significantly more lines than a single screen, preserve older history prefix
  // instead of collapsing 200 blocks down to 18 blocks!
  if (prevLines.length > nextLines.length + 12) {
    const keepPrefixEnd = Math.max(0, prevLines.length - Math.min(nextLines.length, 60));
    const combined = [...prevLines.slice(0, keepPrefixEnd), ...nextLines];
    const bounded =
      combined.length > READER_TIMINGS.maxMergedLines
        ? combined.slice(combined.length - READER_TIMINGS.maxMergedLines)
        : combined;
    return {
      merged: bounded.join("\n"),
      hasOlderHistory: keepPrefixEnd > 0,
    };
  }

  return { merged: incomingClean, hasOlderHistory: false };
}

/**
 * Pure Antigravity-style single-line bottom status reducer with anti-flicker hysteresis.
 * Never returns hidden/empty; every state fits one fixed-height line.
 */
export function deriveBottomStatus(
  prev: BottomStatusState,
  parsed: ParsedTranscript | null,
  activity: TerminalActivityHint,
  now: number,
): BottomStatusState {
  if (!parsed) return { kind: "loading" };

  const live: LiveProgress | null = parsed.liveProgress;
  const queued = parsed.queued;

  // 1. Attention / approval / hook blocker takes top priority when terminal isn't actively spinning past it.
  if (parsed.needsAttention && !live && activity !== "working") {
    return {
      kind: "attention",
      label: parsed.needsAttention,
      bgCount: 0,
      queued,
    };
  }

  // 2. Active live progress parsed directly from screen.
  if (live) {
    const activeStep = live.steps.find((s) => s.kind === "now");
    const stepSummary =
      live.steps.length > 0 && activeStep && !live.label.includes(activeStep.text)
        ? `${live.label} · ${activeStep.text}`
        : live.label;
    switch (live.phase) {
      case "waiting":
        return {
          kind: "waiting",
          label: stepSummary,
          elapsed: live.elapsed,
          bgCount: live.bgCount,
          queued,
          holdUntil: now + READER_TIMINGS.liveHoldMs,
        };
      case "blocked":
        return {
          kind: "attention",
          label: stepSummary,
          bgCount: live.bgCount,
          queued,
        };
      case "working":
        return {
          kind: "working",
          label: stepSummary,
          elapsed: live.elapsed,
          bgCount: live.bgCount,
          tokens: live.tokens,
          steps: live.steps,
          queued,
          holdUntil: now + READER_TIMINGS.liveHoldMs,
        };
      default: {
        const _exhaustive: never = live.phase;
        return _exhaustive;
      }
    }
  }

  // 3. Anti-flicker hysteresis: if terminal is still working OR within brief repaint grace window,
  // hold the calm single-line working state instead of flashing to Ready and back.
  if (activity === "working" || activity === "waiting") {
    if (prev.kind === "working") {
      return { ...prev, queued, holdUntil: now + READER_TIMINGS.liveHoldMs };
    }
    if (prev.kind === "waiting") {
      return { ...prev, queued, holdUntil: now + READER_TIMINGS.liveHoldMs };
    }
    return activity === "waiting"
      ? { kind: "waiting", label: "Waiting", elapsed: null, bgCount: 0, queued, holdUntil: now + READER_TIMINGS.liveHoldMs }
      : { kind: "working", label: "Working", elapsed: null, bgCount: 0, tokens: null, steps: [], queued, holdUntil: now + READER_TIMINGS.liveHoldMs };
  }

  if (
    activity === "unknown" &&
    (prev.kind === "working" || prev.kind === "waiting") &&
    now < prev.holdUntil
  ) {
    return { ...prev, queued };
  }

  if (activity === "blocked") {
    return {
      kind: "attention",
      label: parsed.needsAttention ?? "Needs input",
      bgCount: 0,
      queued,
    };
  }

  // 4. Calm idle / ready state (same single-line slot, 0px layout shift).
  if (queued.length > 0) {
    const first = queued[0]!;
    const label = queued.length === 1 ? `Queued · ${first.text}` : `${queued.length} queued · ${first.text}`;
    return { kind: "idle", label, bgCount: 0, queued };
  }
  return { kind: "idle", label: "Ready", bgCount: 0, queued };
}

export function statusHasDrawerContent(status: BottomStatusState): boolean {
  if (status.kind === "loading") return false;
  if (status.kind === "working" && status.steps.length > 0) return true;
  return status.queued.length > 0;
}

export function isActiveWorkingState(state: ReaderMachineState): boolean {
  return (
    state.terminalActivity === "working" ||
    state.terminalActivity === "waiting" ||
    state.status.kind === "working" ||
    state.status.kind === "waiting"
  );
}

/** Pure transition reducer for Clean Reader lifecycle, fetching, lazy history, scroll, and status. */
export function reduceReader(
  state: ReaderMachineState,
  event: ReaderEvent,
  now: number,
): { readonly state: ReaderMachineState; readonly effects: readonly ReaderEffect[] } {
  if (state.fetch.kind === "disposed" && event.kind !== "dispose") {
    return { state, effects: [] };
  }

  const startFetch = (
    cur: ReaderMachineState,
    mode: "screen" | "older",
    lines: number,
  ): { readonly state: ReaderMachineState; readonly effects: readonly ReaderEffect[] } => {
    const reqId = cur.nextReqId;
    const next: ReaderMachineState = {
      ...cur,
      nextReqId: reqId + 1,
      fetch: { kind: "fetching", reqId, mode, requestedLines: lines, queued: "none" },
    };
    return {
      state: next,
      effects: [
        {
          kind: "fetch",
          reqId,
          lines,
          mode,
          etag: mode === "screen" ? cur.screenEtag : null,
        },
      ],
    };
  };

  switch (event.kind) {
    case "dispose":
      return {
        state: { ...state, fetch: { kind: "disposed" }, drawer: { kind: "closed" } },
        effects: [],
      };

    case "mount": {
      if (state.visibility === "hidden") return { state, effects: [] };
      return startFetch(state, "screen", 0);
    }

    case "visibility": {
      if (state.visibility === event.visibility) return { state, effects: [] };
      const next: ReaderMachineState = { ...state, visibility: event.visibility };
      if (event.visibility === "hidden") return { state: next, effects: [] };
      if (next.fetch.kind === "idle") {
        return startFetch(next, "screen", 0);
      }
      return { state: next, effects: [] };
    }

    case "refresh_requested": {
      if (state.visibility === "hidden") return { state, effects: [] };
      if (state.fetch.kind === "fetching") {
        const queued = state.fetch.queued === "older" ? "older" : "screen";
        return { state: { ...state, fetch: { ...state.fetch, queued } }, effects: [] };
      }
      return startFetch(state, "screen", 0);
    }

    case "tick": {
      if (state.visibility === "hidden") return { state, effects: [] };
      // Re-evaluate status hold expiration even if no fetch runs.
      const nextStatus = deriveBottomStatus(state.status, state.parsed, state.terminalActivity, now);
      const statusChanged = nextStatus !== state.status && JSON.stringify(nextStatus) !== JSON.stringify(state.status);
      const base: ReaderMachineState = statusChanged
        ? {
            ...state,
            status: nextStatus,
            drawer: statusHasDrawerContent(nextStatus) ? state.drawer : { kind: "closed" },
          }
        : state;
      if (isActiveWorkingState(base) && base.fetch.kind === "idle" && now - base.lastScreenAt >= READER_TIMINGS.workingPollMs) {
        const started = startFetch(base, "screen", 0);
        return {
          state: started.state,
          effects: statusChanged ? [{ kind: "paint", reason: "status_only" }, ...started.effects] : started.effects,
        };
      }
      return { state: base, effects: statusChanged ? [{ kind: "paint", reason: "status_only" }] : [] };
    }

    case "load_older_requested": {
      if (state.visibility === "hidden") return { state, effects: [] };
      if (!canLoadEarlierHistory(state.history, now)) return { state, effects: [] };
      const nextHistory = requestEarlierHistory(state.history, state.mergedRaw?.length ?? 0, now);
      if (nextHistory.kind !== "loading_older") return { state, effects: [] };
      const updated: ReaderMachineState = { ...state, history: nextHistory };
      if (updated.fetch.kind === "fetching") {
        return {
          state: { ...updated, fetch: { ...updated.fetch, queued: "older" } },
          effects: [{ kind: "paint", reason: "status_only" }],
        };
      }
      const started = startFetch(updated, "older", nextHistory.lines);
      return { state: started.state, effects: [{ kind: "paint", reason: "status_only" }, ...started.effects] };
    }

    case "fetch_not_modified": {
      if (state.fetch.kind !== "fetching" || state.fetch.reqId !== event.reqId) {
        return { state, effects: [] };
      }
      const queued = state.fetch.queued;
      const nextStatus = deriveBottomStatus(state.status, state.parsed, state.terminalActivity, now);
      const statusChanged = JSON.stringify(nextStatus) !== JSON.stringify(state.status);
      const settled: ReaderMachineState = {
        ...state,
        fetch: { kind: "idle" },
        screenEtag: event.etag ?? state.screenEtag,
        lastScreenAt: now,
        status: nextStatus,
        drawer: statusHasDrawerContent(nextStatus) ? state.drawer : { kind: "closed" },
      };
      const effects: ReaderEffect[] = statusChanged ? [{ kind: "paint", reason: "status_only" }] : [];
      if (queued === "older" && settled.history.kind === "loading_older") {
        const started = startFetch(settled, "older", settled.history.lines);
        return { state: started.state, effects: [...effects, ...started.effects] };
      }
      if (queued === "screen") {
        effects.push({ kind: "schedule_refresh", delayMs: READER_TIMINGS.retryDelayMs });
      }
      return { state: settled, effects };
    }

    case "fetch_ok": {
      if (state.fetch.kind !== "fetching" || state.fetch.reqId !== event.reqId) {
        // Out-of-order stale response: drop completely.
        return { state, effects: [] };
      }
      const wasInitial = state.parsed === null;
      const mode = state.fetch.mode;
      const requestedLines = state.fetch.requestedLines;
      const queued = state.fetch.queued;

      const { merged, hasOlderHistory } = mergeTranscriptRaw(state.mergedRaw, event.raw, {
        how: event.how,
        requestedLines,
        complete: event.complete,
      });

      const history =
        mode === "older"
          ? settleHistoryLoad(state.history, merged.length, {
              how: event.how,
              complete: event.complete,
              terminalWorking: state.terminalActivity === "working" || state.terminalActivity === "waiting",
              now,
            })
          : state.history;

      const parsed = merged === state.mergedRaw && state.parsed ? state.parsed : parseTranscript(state.adapter, merged);
      const nextStatus = deriveBottomStatus(state.status, parsed, state.terminalActivity, now);
      const nextDrawer = statusHasDrawerContent(nextStatus) ? state.drawer : { kind: "closed" as const };

      const settled: ReaderMachineState = {
        ...state,
        fetch: { kind: "idle" },
        history,
        mergedRaw: merged,
        screenEtag: mode === "screen" ? event.etag : state.screenEtag,
        parsed,
        status: nextStatus,
        drawer: nextDrawer,
        hasOlderHistory: state.hasOlderHistory || hasOlderHistory,
        lastScreenAt: mode === "screen" ? now : state.lastScreenAt,
        renderedBlockCount: parsed.blocks.length,
      };

      const paintReason: "initial" | "live" | "older" =
        wasInitial ? "initial" : mode === "older" ? "older" : "live";
      const effects: ReaderEffect[] = [{ kind: "paint", reason: paintReason }];

      if (queued === "older" && settled.history.kind === "loading_older") {
        const started = startFetch(settled, "older", settled.history.lines);
        return { state: started.state, effects: [...effects, ...started.effects] };
      }
      // If initial screen-only read yielded 0 blocks (e.g. startup banner filled screen above prior turns),
      // automatically pull one lazy history step so the user never lands on a blank "Waiting for output…".
      if (wasInitial && mode === "screen" && parsed.blocks.length === 0 && canLoadEarlierHistory(settled.history, now)) {
        const nextHist = requestEarlierHistory(settled.history, settled.mergedRaw?.length ?? 0, now);
        if (nextHist.kind === "loading_older") {
          const started = startFetch({ ...settled, history: nextHist }, "older", nextHist.lines);
          return { state: started.state, effects: [...effects, ...started.effects] };
        }
      }
      if (queued === "screen") {
        effects.push({ kind: "schedule_refresh", delayMs: READER_TIMINGS.retryDelayMs });
      }
      return { state: settled, effects };
    }

    case "fetch_error": {
      if (state.fetch.kind !== "fetching" || state.fetch.reqId !== event.reqId) {
        return { state, effects: [] };
      }
      const mode = state.fetch.mode;
      const history =
        mode === "older"
          ? settleHistoryLoad(state.history, state.mergedRaw?.length ?? 0, {
              how: "screen",
              complete: false,
              terminalWorking: state.terminalActivity === "working",
              now,
            })
          : state.history;
      return {
        state: { ...state, fetch: { kind: "idle" }, history },
        effects: [],
      };
    }

    case "terminal_activity": {
      const nextHistory =
        event.activity === "idle" || event.activity === "done"
          ? notifyHistoryTerminalIdle(state.history)
          : state.history;
      const nextStatus = deriveBottomStatus(state.status, state.parsed, event.activity, now);
      const statusChanged = JSON.stringify(nextStatus) !== JSON.stringify(state.status);
      const updated: ReaderMachineState = {
        ...state,
        terminalActivity: event.activity,
        history: nextHistory,
        status: nextStatus,
        drawer: statusHasDrawerContent(nextStatus) ? state.drawer : { kind: "closed" },
      };
      const effects: ReaderEffect[] = [];
      if (statusChanged) effects.push({ kind: "paint", reason: "status_only" });
      if (event.contentChanged && updated.visibility === "visible") {
        if (updated.fetch.kind === "fetching") {
          return {
            state: { ...updated, fetch: { ...updated.fetch, queued: updated.fetch.queued === "older" ? "older" : "screen" } },
            effects,
          };
        }
        effects.push({ kind: "schedule_refresh", delayMs: READER_TIMINGS.debounceMs });
      }
      return { state: updated, effects };
    }

    case "scroll": {
      const dist = Math.max(0, event.scrollHeight - event.scrollTop - event.clientHeight);
      const nextScroll: ScrollAnchorState =
        dist <= READER_TIMINGS.pinBottomThresholdPx
          ? { kind: "pinned_bottom" }
          : dist >= READER_TIMINGS.unpinThresholdPx || state.scroll.kind === "reading_history"
            ? { kind: "reading_history", distanceFromBottom: dist }
            : state.scroll;
      let nextState: ReaderMachineState = { ...state, scroll: nextScroll };

      // Auto lazy-load older history ONLY when the user has scrolled away from the bottom and reached near the top.
      const scrollable = event.scrollHeight > event.clientHeight + READER_TIMINGS.unpinThresholdPx;
      if (
        event.userInitiated &&
        scrollable &&
        dist >= READER_TIMINGS.unpinThresholdPx &&
        event.scrollTop <= READER_TIMINGS.autoLoadTopPx &&
        nextState.parsed !== null &&
        canLoadEarlierHistory(nextState.history, now)
      ) {
        const reqHistory = requestEarlierHistory(nextState.history, nextState.mergedRaw?.length ?? 0, now);
        if (reqHistory.kind === "loading_older") {
          nextState = { ...nextState, history: reqHistory };
          if (nextState.fetch.kind === "idle") {
            const started = startFetch(nextState, "older", reqHistory.lines);
            return { state: started.state, effects: [{ kind: "paint", reason: "status_only" }, ...started.effects] };
          }
          if (nextState.fetch.kind === "fetching") {
            nextState = { ...nextState, fetch: { ...nextState.fetch, queued: "older" } };
            return { state: nextState, effects: [{ kind: "paint", reason: "status_only" }] };
          }
        }
      }
      return { state: nextState, effects: [] };
    }

    case "jump_to_bottom":
      return {
        state: { ...state, scroll: { kind: "pinned_bottom" } },
        effects: [],
      };

    case "toggle_drawer": {
      if (!statusHasDrawerContent(state.status)) {
        return { state: { ...state, drawer: { kind: "closed" } }, effects: [] };
      }
      const nextDrawer: BottomDrawerState = state.drawer.kind === "open" ? { kind: "closed" } : { kind: "open" };
      return { state: { ...state, drawer: nextDrawer }, effects: [{ kind: "paint", reason: "status_only" }] };
    }

    case "close_drawer": {
      if (state.drawer.kind === "closed") return { state, effects: [] };
      return { state: { ...state, drawer: { kind: "closed" } }, effects: [{ kind: "paint", reason: "status_only" }] };
    }

    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export type BlockPatchPlan =
  | { readonly kind: "noop" }
  | { readonly kind: "prepend"; readonly count: number }
  | { readonly kind: "patch_tail"; readonly prefixMatched: number; readonly removedTail: number; readonly addedTail: number };

/**
 * Pure incremental DOM reconciliation planner for Clean Reader blocks.
 * Guarantees unchanged read blocks are NEVER wiped or replaced on live updates.
 */
export function planBlockPatch(prevHtmls: readonly string[], nextHtmls: readonly string[]): BlockPatchPlan {
  if (prevHtmls.length === nextHtmls.length) {
    let firstDiff = -1;
    for (let i = 0; i < prevHtmls.length; i++) {
      if (prevHtmls[i] !== nextHtmls[i]) {
        firstDiff = i;
        break;
      }
    }
    if (firstDiff === -1) return { kind: "noop" };
    return {
      kind: "patch_tail",
      prefixMatched: firstDiff,
      removedTail: prevHtmls.length - firstDiff,
      addedTail: nextHtmls.length - firstDiff,
    };
  }

  // Prepend detection (lazy-loaded earlier scrollback): prevHtmls matches suffix of nextHtmls.
  if (prevHtmls.length > 0 && nextHtmls.length > prevHtmls.length) {
    const offset = nextHtmls.length - prevHtmls.length;
    let suffixMatch = true;
    for (let i = 0; i < prevHtmls.length; i++) {
      if (prevHtmls[i] !== nextHtmls[offset + i]) {
        suffixMatch = false;
        break;
      }
    }
    if (suffixMatch) {
      return { kind: "prepend", count: offset };
    }
  }

  let prefixMatched = 0;
  const minLen = Math.min(prevHtmls.length, nextHtmls.length);
  while (prefixMatched < minLen && prevHtmls[prefixMatched] === nextHtmls[prefixMatched]) {
    prefixMatched++;
  }
  return {
    kind: "patch_tail",
    prefixMatched,
    removedTail: prevHtmls.length - prefixMatched,
    addedTail: nextHtmls.length - prefixMatched,
  };
}

/** Deterministic stable key for a parsed block (for expansion state across prepends!). */
export function blockExpansionKey(block: TranscriptBlock, indexFromEnd: number): string {
  switch (block.kind) {
    case "prompt":
      return `p:${block.preview.slice(0, 48)}:${block.text.length}`;
    case "burst": {
      const first = block.items[0]?.label.slice(0, 32) ?? "";
      const last = block.items[block.items.length - 1]?.label.slice(0, 32) ?? "";
      return `b:${block.items.length}:${first}:${last}`;
    }
    default:
      return `${block.kind}:${indexFromEnd}`;
  }
}
