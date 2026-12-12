// Explicit Clean Reader scrollback depth state machine (imported only by lazy reader chunk).

export const READER_HISTORY_STEPS = [600, 1500, 3000, 5000] as const;

export type HistoryDepthState =
  | { readonly kind: "ready"; readonly stepIndex: number; readonly lines: number; readonly reachedStart: boolean }
  | { readonly kind: "loading_older"; readonly stepIndex: number; readonly lines: number; readonly prevRawLen: number };

export function createHistoryDepthState(): HistoryDepthState {
  return { kind: "ready", stepIndex: 0, lines: READER_HISTORY_STEPS[0], reachedStart: false };
}

export function canLoadEarlierHistory(state: HistoryDepthState): boolean {
  return state.kind === "ready" && !state.reachedStart && state.stepIndex < READER_HISTORY_STEPS.length - 1;
}

export function requestEarlierHistory(state: HistoryDepthState, prevRawLen: number): HistoryDepthState {
  if (!canLoadEarlierHistory(state)) return state;
  const nextIdx = Math.min(READER_HISTORY_STEPS.length - 1, state.stepIndex + 1);
  return {
    kind: "loading_older",
    stepIndex: nextIdx,
    lines: READER_HISTORY_STEPS[nextIdx]!,
    prevRawLen,
  };
}

export function settleHistoryLoad(state: HistoryDepthState, nextRawLen: number): HistoryDepthState {
  if (state.kind !== "loading_older") return state;
  const atMax = state.stepIndex >= READER_HISTORY_STEPS.length - 1;
  const noGrowth = nextRawLen <= state.prevRawLen;
  return {
    kind: "ready",
    stepIndex: state.stepIndex,
    lines: state.lines,
    reachedStart: atMax || noGrowth,
  };
}
