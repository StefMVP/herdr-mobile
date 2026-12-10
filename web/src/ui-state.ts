// Explicit, pure UI state machines for sheets, mobile viewport/keyboard pinning,
// dictation durability, and voice-dispatch confirmation choices.

export const INTAKE_DRAFT_KEY = "hm.intakeDraft";

export type KeyboardState = "closed" | "open";

export type SheetKeyboardPhase =
  | { kind: "closed" }
  | { kind: "opening"; startedAt: number }
  | { kind: "open"; keyboardHeight: number }
  | { kind: "closing"; startedAt: number };

export type ViewportSample = {
  layoutHeight: number;
  visualHeight: number;
  offsetTop: number;
  inputFocused: boolean;
  width?: number;
  windowScrollY?: number;
  safeTop?: number;
};

export type SheetViewport = {
  top: number;
  height: number;
  keyboard: KeyboardState;
};

export type SheetViewportFrame = {
  /** Visual viewport Y offset relative to layout viewport, applied via translate3d. */
  offsetY: number;
  /** Visible viewport height above the keyboard. */
  height: number;
  /** Safe top inset (status bar / Dynamic Island). */
  safeTop: number;
  /** Maximum height for .sheet so it never intrudes into safeTop. */
  sheetMaxHeight: number;
  /** Explicit keyboard chrome state ("open" | "closed"). */
  keyboard: KeyboardState;
  /** True when document window.scrollY drifted non-zero and must be reset to 0. */
  resetWindowScroll: boolean;
};

export type SheetViewportMachineState = {
  phase: SheetKeyboardPhase;
  baselineHeight: number;
  lastWidth: number;
  frame: SheetViewportFrame;
};

export type SheetViewportEvent =
  | { kind: "viewport"; sample: ViewportSample; now: number }
  | { kind: "focusin"; sample: ViewportSample; now: number }
  | { kind: "focusout"; sample: ViewportSample; now: number }
  | { kind: "settle"; sample: ViewportSample; now: number };

export type SheetKeyboardButtonAction = "focus" | "blur" | "ignore";

const KEYBOARD_DROP_PX = 100;
const MIN_VIEWPORT_HEIGHT_PX = 200;
const MIN_SHEET_MAX_HEIGHT_PX = 140;
const ORIENTATION_WIDTH_DELTA_PX = 40;
const BASELINE_RESTORE_TOLERANCE_PX = 40;
export const KEYBOARD_TRANSITION_TIMEOUT_MS = 450;

function normalizeSample(sample: ViewportSample) {
  const layout = Math.max(MIN_VIEWPORT_HEIGHT_PX, Math.round(sample.layoutHeight || sample.visualHeight || 0));
  const rawVisual = Math.round(sample.visualHeight || layout);
  const height = Math.max(MIN_VIEWPORT_HEIGHT_PX, Math.min(layout, rawVisual));
  const safeTop = Math.max(0, Number.isFinite(sample.safeTop) ? Math.round(sample.safeTop!) : 0);
  const offsetTop = Number.isFinite(sample.offsetTop) ? Math.round(sample.offsetTop) : 0;
  const windowScrollY = Number.isFinite(sample.windowScrollY) ? Math.round(sample.windowScrollY!) : 0;
  const width = Number.isFinite(sample.width) ? Math.round(sample.width!) : 0;
  return { layout, height, safeTop, offsetTop, windowScrollY, width };
}

function buildFrame(
  layout: number,
  height: number,
  safeTop: number,
  offsetTop: number,
  windowScrollY: number,
  inputFocused: boolean,
  phase: SheetKeyboardPhase,
  physicallyOpen: boolean,
): SheetViewportFrame {
  const keyboard: KeyboardState =
    phase.kind === "open" || (phase.kind === "closing" && physicallyOpen)
      ? "open"
      : "closed";
  const maxOffsetY = Math.max(0, layout - height);
  const offsetY = keyboard === "closed" && !inputFocused
    ? 0
    : Math.max(0, Math.min(offsetTop, maxOffsetY));
  const topClearance = Math.max(keyboard === "open" ? 8 : 16, safeTop + 4);
  const sheetMaxHeight = Math.max(MIN_SHEET_MAX_HEIGHT_PX, height - topClearance);
  return {
    offsetY,
    height,
    safeTop,
    sheetMaxHeight,
    keyboard,
    resetWindowScroll: windowScrollY !== 0,
  };
}

export function createSheetViewportState(sample: ViewportSample): SheetViewportMachineState {
  const norm = normalizeSample(sample);
  const baselineHeight = Math.max(norm.layout, norm.height);
  const keyboardHeight = Math.max(0, baselineHeight - norm.height);
  const physicallyOpen = keyboardHeight > KEYBOARD_DROP_PX;
  const phase: SheetKeyboardPhase = physicallyOpen
    ? { kind: "open", keyboardHeight }
    : { kind: "closed" };
  const frame = buildFrame(
    norm.layout,
    norm.height,
    norm.safeTop,
    norm.offsetTop,
    norm.windowScrollY,
    sample.inputFocused,
    phase,
    physicallyOpen,
  );
  return {
    phase,
    baselineHeight,
    lastWidth: norm.width,
    frame,
  };
}

/**
 * Pure reducer for the sheet viewport & iOS keyboard state machine.
 * Tracks baseline height across layout-viewport shrinks, models explicit
 * closed/opening/open/closing transitions, clamps offsetY to prevent stale
 * post-close drift, and reserves safeTop clearance above the sheet.
 */
export function reduceSheetViewport(
  state: SheetViewportMachineState,
  event: SheetViewportEvent,
): SheetViewportMachineState {
  const { sample, now } = event;
  const norm = normalizeSample(sample);
  const rotated = norm.width > 0 && state.lastWidth > 0 && Math.abs(norm.width - state.lastWidth) > ORIENTATION_WIDTH_DELTA_PX;
  let baselineHeight: number;
  if (rotated) {
    baselineHeight = Math.max(norm.layout, norm.height);
  } else if (!sample.inputFocused && norm.height >= state.baselineHeight - BASELINE_RESTORE_TOLERANCE_PX) {
    baselineHeight = Math.max(norm.layout, norm.height);
  } else {
    baselineHeight = Math.max(state.baselineHeight, norm.layout, norm.height);
  }
  const lastWidth = norm.width > 0 ? norm.width : state.lastWidth;

  const keyboardHeight = Math.max(0, baselineHeight - norm.height);
  const physicallyOpen = keyboardHeight > KEYBOARD_DROP_PX;

  let nextPhase: SheetKeyboardPhase;
  switch (state.phase.kind) {
    case "closed":
      if (physicallyOpen) {
        nextPhase = { kind: "open", keyboardHeight };
      } else if (event.kind === "focusin") {
        nextPhase = { kind: "opening", startedAt: now };
      } else {
        nextPhase = { kind: "closed" };
      }
      break;
    case "opening":
      if (physicallyOpen) {
        nextPhase = { kind: "open", keyboardHeight };
      } else if (event.kind === "focusout") {
        nextPhase = { kind: "closed" };
      } else if (
        event.kind === "settle" &&
        (!sample.inputFocused || now - state.phase.startedAt >= KEYBOARD_TRANSITION_TIMEOUT_MS)
      ) {
        nextPhase = { kind: "closed" };
      } else {
        nextPhase = state.phase;
      }
      break;
    case "open":
      if (!physicallyOpen) {
        nextPhase = { kind: "closed" };
      } else if (event.kind === "focusout") {
        nextPhase = { kind: "closing", startedAt: now };
      } else {
        nextPhase = { kind: "open", keyboardHeight };
      }
      break;
    case "closing":
      if (!physicallyOpen) {
        nextPhase = { kind: "closed" };
      } else if (event.kind === "focusin") {
        nextPhase = { kind: "open", keyboardHeight };
      } else if (
        event.kind === "settle" &&
        !sample.inputFocused &&
        now - state.phase.startedAt >= KEYBOARD_TRANSITION_TIMEOUT_MS
      ) {
        nextPhase = { kind: "closed" };
      } else {
        nextPhase = state.phase;
      }
      break;
    default: {
      const _exhaustive: never = state.phase;
      return _exhaustive;
    }
  }

  const frame = buildFrame(
    norm.layout,
    norm.height,
    norm.safeTop,
    norm.offsetTop,
    norm.windowScrollY,
    sample.inputFocused,
    nextPhase,
    physicallyOpen,
  );
  return {
    phase: nextPhase,
    baselineHeight,
    lastWidth,
    frame,
  };
}

/**
 * Stateless single-sample helper used by callers that only need immediate
 * clamped visualViewport coordinates (e.g. terminal viewport pinning).
 */
export function computeSheetViewport(sample: ViewportSample): SheetViewport {
  const { frame } = createSheetViewportState(sample);
  return {
    top: frame.offsetY,
    height: frame.height,
    keyboard: frame.keyboard,
  };
}

export function decideKeyboardToggle(
  inputFocused: boolean,
  phase: SheetKeyboardPhase,
  dictationBusy: boolean,
): SheetKeyboardButtonAction {
  if (dictationBusy) return "ignore";
  if (inputFocused || phase.kind === "open" || phase.kind === "opening") return "blur";
  return "focus";
}

export function isKeyboardTogglePressed(
  inputFocused: boolean,
  phase: SheetKeyboardPhase,
): boolean {
  switch (phase.kind) {
    case "open":
    case "opening":
      return true;
    case "closing":
      return false;
    case "closed":
      return inputFocused;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export type DictationTarget =
  | { kind: "compose"; addr: string; draftKey: string }
  | { kind: "intake" };

export type DictationPhase =
  | { kind: "idle" }
  | { kind: "acquiring"; sessionId: number; target: DictationTarget }
  | { kind: "recording"; sessionId: number; target: DictationTarget; startedAt: number }
  | { kind: "transcribing"; sessionId: number; target: DictationTarget; attempt: number }
  | { kind: "retry"; target: DictationTarget | null; reason: string };

export type MicLookState = "idle" | "rec" | "busy" | "retry";

export function dictationTargetsMatch(a: DictationTarget | null, b: DictationTarget): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === "compose" && b.kind === "compose") return a.draftKey === b.draftKey;
  return true;
}

export function micLookForTarget(phase: DictationPhase, target: DictationTarget): MicLookState {
  switch (phase.kind) {
    case "idle":
      return "idle";
    case "acquiring":
    case "recording":
      return dictationTargetsMatch(phase.target, target) ? "rec" : "idle";
    case "transcribing":
      return dictationTargetsMatch(phase.target, target) ? "busy" : "idle";
    case "retry":
      return phase.target === null || dictationTargetsMatch(phase.target, target) ? "retry" : "idle";
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function isDictationBusyFor(phase: DictationPhase, target: DictationTarget): boolean {
  const look = micLookForTarget(phase, target);
  return look === "rec" || look === "busy";
}

export function appendDraftText(existing: string, addition: string): string {
  const cleanAdd = addition.trim();
  const cleanExisting = existing.trim();
  if (!cleanAdd) return existing;
  if (!cleanExisting) return cleanAdd;
  return `${cleanExisting} ${cleanAdd}`;
}

export type ComposePhase =
  | { kind: "editing" }
  | { kind: "uploading" }
  | { kind: "sending" };

export type PhotoState =
  | { kind: "uploading"; promise: Promise<string> }
  | { kind: "ready"; path: string }
  | { kind: "error"; message: string };

export function canSendCompose(
  composePhase: ComposePhase,
  dictationPhase: DictationPhase,
  target: DictationTarget,
  text: string,
  photoCount: number,
): boolean {
  if (composePhase.kind !== "editing") return false;
  if (isDictationBusyFor(dictationPhase, target)) return false;
  return text.trim().length > 0 || photoCount > 0;
}
