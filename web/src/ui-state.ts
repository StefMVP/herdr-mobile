// Explicit, pure UI state machines for sheets, mobile viewport/keyboard pinning,
// dictation durability, and voice-dispatch confirmation choices.

export const INTAKE_DRAFT_KEY = "hm.intakeDraft";

export type KeyboardState = "closed" | "open";

export type ViewportSample = {
  layoutHeight: number;
  visualHeight: number;
  offsetTop: number;
  inputFocused: boolean;
};

export type SheetViewport = {
  top: number;
  height: number;
  keyboard: KeyboardState;
};

const KEYBOARD_DROP_PX = 100;
const MIN_VIEWPORT_HEIGHT_PX = 200;

/**
 * Compute clamped fixed-layer coordinates for a bottom sheet pinned to visualViewport.
 * Clamping `top` into `[0, max(0, layoutHeight - height)]` guarantees that stale iOS
 * `visualViewport.offsetTop` values after keyboard dismissal can never push a sheet off-screen,
 * while `height = visualHeight` keeps the sheet bottom flush above the open keyboard.
 */
export function computeSheetViewport(sample: ViewportSample): SheetViewport {
  const layout = Math.max(MIN_VIEWPORT_HEIGHT_PX, Math.round(sample.layoutHeight || sample.visualHeight || 0));
  const rawVisual = Math.round(sample.visualHeight || layout);
  const height = Math.max(MIN_VIEWPORT_HEIGHT_PX, Math.min(layout, rawVisual));
  const heightDrop = layout - height;
  const keyboard: KeyboardState = heightDrop > KEYBOARD_DROP_PX ? "open" : "closed";
  const maxTop = Math.max(0, layout - height);
  const rawTop = Number.isFinite(sample.offsetTop) ? Math.round(sample.offsetTop) : 0;
  const top = keyboard === "closed" && !sample.inputFocused
    ? 0
    : Math.max(0, Math.min(rawTop, maxTop));
  return { top, height, keyboard };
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
