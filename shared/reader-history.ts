// Explicit Clean Reader scrollback depth state machine (imported only by lazy reader chunk).
// Initial open always starts at lines=0 (0.2ms screen read), then lazy-loads deeper history on demand.

export const READER_HISTORY_STEPS = [0, 300, 900, 2000, 5000] as const;

export type HistoryAvailability =
  | { readonly kind: "unknown" }
  | { readonly kind: "available" }
  | { readonly kind: "working_deferred" }
  | { readonly kind: "cooldown"; readonly until: number }
  | { readonly kind: "exhausted" };

export type HistoryDepthState =
  | {
      readonly kind: "ready";
      readonly stepIndex: number;
      readonly lines: number;
      readonly reachedStart: boolean;
      readonly availability: HistoryAvailability;
    }
  | {
      readonly kind: "loading_older";
      readonly stepIndex: number;
      readonly lines: number;
      readonly prevStepIndex: number;
      readonly prevLines: number;
      readonly prevRawLen: number;
    };

export const FAILED_STITCH_COOLDOWN_MS = 15_000;

export function createHistoryDepthState(): HistoryDepthState {
  return {
    kind: "ready",
    stepIndex: 0,
    lines: READER_HISTORY_STEPS[0],
    reachedStart: false,
    availability: { kind: "unknown" },
  };
}

export function canLoadEarlierHistory(state: HistoryDepthState, now = 0): boolean {
  if (state.kind !== "ready") return false;
  if (state.reachedStart || state.stepIndex >= READER_HISTORY_STEPS.length - 1) return false;
  switch (state.availability.kind) {
    case "unknown":
    case "available":
      return true;
    case "working_deferred":
    case "exhausted":
      return false;
    case "cooldown":
      return now >= state.availability.until;
    default: {
      const _exhaustive: never = state.availability;
      return _exhaustive;
    }
  }
}

export function requestEarlierHistory(state: HistoryDepthState, prevRawLen: number, now = 0): HistoryDepthState {
  if (!canLoadEarlierHistory(state, now) || state.kind !== "ready") return state;
  const nextIdx = Math.min(READER_HISTORY_STEPS.length - 1, state.stepIndex + 1);
  return {
    kind: "loading_older",
    stepIndex: nextIdx,
    lines: READER_HISTORY_STEPS[nextIdx]!,
    prevStepIndex: state.stepIndex,
    prevLines: state.lines,
    prevRawLen,
  };
}

export type HistorySettleMeta = {
  readonly how?: string;
  readonly complete?: boolean;
  readonly terminalWorking?: boolean;
  readonly now?: number;
};

export function settleHistoryLoad(
  state: HistoryDepthState,
  nextRawLen: number,
  meta: HistorySettleMeta = {},
): HistoryDepthState {
  if (state.kind !== "loading_older") return state;
  const atMax = state.stepIndex >= READER_HISTORY_STEPS.length - 1;
  const grew = nextRawLen > state.prevRawLen;
  const now = meta.now ?? 0;

  // Check failed/deferred alt-screen stitch FIRST: `how === "screen" && complete === false` means
  // herdr-core returned only the live screen (no history stitched), even if 1 live line arrived meanwhile.
  if (meta.how === "screen" && meta.complete === false) {
    if (meta.terminalWorking) {
      return {
        kind: "ready",
        stepIndex: state.prevStepIndex,
        lines: state.prevLines,
        reachedStart: false,
        availability: { kind: "working_deferred" },
      };
    }
    return {
      kind: "ready",
      stepIndex: state.prevStepIndex,
      lines: state.prevLines,
      reachedStart: false,
      availability: { kind: "cooldown", until: now + FAILED_STITCH_COOLDOWN_MS },
    };
  }

  if (grew) {
    return {
      kind: "ready",
      stepIndex: state.stepIndex,
      lines: state.lines,
      reachedStart: atMax,
      availability: atMax ? { kind: "exhausted" } : { kind: "available" },
    };
  }

  return {
    kind: "ready",
    stepIndex: state.stepIndex,
    lines: state.lines,
    reachedStart: true,
    availability: { kind: "exhausted" },
  };
}

/** Clears working_deferred once a working terminal settles to idle/done so scroll-up can stitch history. */
export function notifyHistoryTerminalIdle(state: HistoryDepthState): HistoryDepthState {
  if (state.kind !== "ready" || state.availability.kind !== "working_deferred") return state;
  return {
    ...state,
    availability: { kind: "available" },
  };
}
