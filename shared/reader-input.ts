// Pure, explicit state machines for Clean Reader multi-line input,
// inline image attachments, and the terminal keys/chord bar.

export type ReaderPhotoState =
  | { readonly kind: "uploading" }
  | { readonly kind: "ready"; readonly path: string }
  | { readonly kind: "error"; readonly message: string };

export type ReaderPhotoItem = {
  readonly id: number;
  readonly name: string;
  readonly previewUrl: string;
  readonly state: ReaderPhotoState;
};

export type ReaderSendPhase =
  | { readonly kind: "editing" }
  | { readonly kind: "uploading" }
  | { readonly kind: "sending" };

export type ReaderActionMode =
  | { readonly kind: "mic" }
  | { readonly kind: "send"; readonly label: "Send" | "Uploading…" | "Sending…"; readonly disabled: boolean };

export type ArmedModifier = "none" | "ctrl" | "alt";

export type KeysPanelState =
  | { readonly kind: "closed" }
  | { readonly kind: "open"; readonly armedMod: ArmedModifier; readonly lastSent: string | null };

export type KeysPanelEvent =
  | { readonly kind: "toggle_panel" }
  | { readonly kind: "close_panel" }
  | { readonly kind: "toggle_modifier"; readonly mod: "ctrl" | "alt" }
  | { readonly kind: "clear_modifier" }
  | { readonly kind: "key_dispatched"; readonly keyName: string };

export type ReaderKeyDef =
  | { readonly kind: "key"; readonly key: string; readonly label: string; readonly ariaLabel?: string }
  | { readonly kind: "mod"; readonly mod: "ctrl" | "alt"; readonly label: string };

export type TextareaKeyAction =
  | { readonly kind: "send_key"; readonly keyName: string }
  | { readonly kind: "submit" }
  | { readonly kind: "pass" };

export const READER_TEXTAREA_MIN_PX = 44;
export const READER_TEXTAREA_MAX_PX = 132;

export const READER_KEY_ROWS: readonly (readonly ReaderKeyDef[])[] = [
  [
    { kind: "key", key: "esc", label: "esc", ariaLabel: "Escape" },
    { kind: "mod", mod: "ctrl", label: "ctrl" },
    { kind: "mod", mod: "alt", label: "alt" },
    { kind: "key", key: "alt+m", label: "alt+m", ariaLabel: "Alt+M" },
    { kind: "key", key: "tab", label: "tab", ariaLabel: "Tab" },
    { kind: "key", key: "shift+tab", label: "⇧tab", ariaLabel: "Shift+Tab" },
    { kind: "key", key: "ctrl+c", label: "^C", ariaLabel: "Ctrl+C" },
    { kind: "key", key: "enter", label: "⏎", ariaLabel: "Enter" },
  ],
  [
    { kind: "key", key: "up", label: "↑", ariaLabel: "Up arrow" },
    { kind: "key", key: "down", label: "↓", ariaLabel: "Down arrow" },
    { kind: "key", key: "left", label: "←", ariaLabel: "Left arrow" },
    { kind: "key", key: "right", label: "→", ariaLabel: "Right arrow" },
    { kind: "key", key: "1", label: "1", ariaLabel: "Key 1" },
    { kind: "key", key: "2", label: "2", ariaLabel: "Key 2" },
    { kind: "key", key: "y", label: "y", ariaLabel: "Key y" },
    { kind: "key", key: "n", label: "n", ariaLabel: "Key n" },
  ],
];

export function normalizePhotoName(rawName: string, nowMs: number): string {
  const base = rawName.trim() || `paste-${nowMs}.png`;
  return base.replace(/\.(heic|heif)$/i, ".jpg") || "photo.jpg";
}

export function addReaderPhoto(
  photos: readonly ReaderPhotoItem[],
  id: number,
  name: string,
  previewUrl: string,
): readonly ReaderPhotoItem[] {
  return [...photos, { id, name, previewUrl, state: { kind: "uploading" } }];
}

export function resolveReaderPhoto(
  photos: readonly ReaderPhotoItem[],
  id: number,
  path: string,
): readonly ReaderPhotoItem[] {
  return photos.map((p) => (p.id === id ? { ...p, state: { kind: "ready", path } } : p));
}

export function failReaderPhoto(
  photos: readonly ReaderPhotoItem[],
  id: number,
  message: string,
): readonly ReaderPhotoItem[] {
  return photos.map((p) => (p.id === id ? { ...p, state: { kind: "error", message } } : p));
}

export function removeReaderPhoto(
  photos: readonly ReaderPhotoItem[],
  id: number,
): { readonly photos: readonly ReaderPhotoItem[]; readonly removed: ReaderPhotoItem | null } {
  const removed = photos.find((p) => p.id === id) ?? null;
  if (!removed) return { photos, removed: null };
  return { photos: photos.filter((p) => p.id !== id), removed };
}

export function canSubmitReaderInput(
  phase: ReaderSendPhase,
  text: string,
  photoCount: number,
): boolean {
  switch (phase.kind) {
    case "editing":
      return text.trim().length > 0 || photoCount > 0;
    case "uploading":
    case "sending":
      return false;
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function readerActionMode(
  phase: ReaderSendPhase,
  text: string,
  photoCount: number,
  canDictate: boolean,
): ReaderActionMode {
  switch (phase.kind) {
    case "uploading":
      return { kind: "send", label: "Uploading…", disabled: true };
    case "sending":
      return { kind: "send", label: "Sending…", disabled: true };
    case "editing": {
      const hasContent = text.trim().length > 0 || photoCount > 0;
      if (!hasContent && canDictate) return { kind: "mic" };
      return { kind: "send", label: "Send", disabled: !hasContent };
    }
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

export function beginReaderSubmit(
  phase: ReaderSendPhase,
  photos: readonly ReaderPhotoItem[],
): ReaderSendPhase {
  if (phase.kind !== "editing") return phase;
  const hasUploading = photos.some((p) => p.state.kind === "uploading");
  return hasUploading ? { kind: "uploading" } : { kind: "sending" };
}

export function buildReaderSubmitPayload(text: string, readyPaths: readonly string[]): string {
  const trimmed = text.trim();
  if (readyPaths.length === 0) return trimmed;
  if (!trimmed) return readyPaths.join(" ");
  const sep = trimmed.includes("\n") ? "\n" : " ";
  return `${trimmed}${sep}${readyPaths.join(" ")}`;
}

export function computeTextareaHeight(
  scrollHeight: number,
  minPx = READER_TEXTAREA_MIN_PX,
  maxPx = READER_TEXTAREA_MAX_PX,
): { readonly heightPx: number; readonly scrollable: boolean } {
  const raw = Number.isFinite(scrollHeight) ? Math.ceil(scrollHeight) : minPx;
  const clamped = Math.max(minPx, Math.min(maxPx, raw));
  return { heightPx: clamped, scrollable: raw > maxPx };
}

export function createKeysPanelState(): KeysPanelState {
  return { kind: "closed" };
}

export function activeArmedModifier(state: KeysPanelState): ArmedModifier {
  switch (state.kind) {
    case "closed":
      return "none";
    case "open":
      return state.armedMod;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export function reduceKeysPanel(state: KeysPanelState, event: KeysPanelEvent): KeysPanelState {
  switch (event.kind) {
    case "toggle_panel":
      switch (state.kind) {
        case "closed":
          return { kind: "open", armedMod: "none", lastSent: null };
        case "open":
          return { kind: "closed" };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }

    case "close_panel":
      return { kind: "closed" };

    case "toggle_modifier":
      switch (state.kind) {
        case "closed":
          return { kind: "open", armedMod: event.mod, lastSent: null };
        case "open":
          return {
            kind: "open",
            armedMod: state.armedMod === event.mod ? "none" : event.mod,
            lastSent: state.lastSent,
          };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }

    case "clear_modifier":
      switch (state.kind) {
        case "closed":
          return state;
        case "open":
          return { kind: "open", armedMod: "none", lastSent: state.lastSent };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }

    case "key_dispatched":
      switch (state.kind) {
        case "closed":
          return state;
        case "open":
          return { kind: "open", armedMod: "none", lastSent: event.keyName };
        default: {
          const _exhaustive: never = state;
          return _exhaustive;
        }
      }

    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}

export function combineModifierWithKey(armedMod: ArmedModifier, baseKey: string): string {
  switch (armedMod) {
    case "none":
      return baseKey;
    case "ctrl":
    case "alt":
      if (baseKey.includes("+")) return baseKey;
      return `${armedMod}+${baseKey}`;
    default: {
      const _exhaustive: never = armedMod;
      return _exhaustive;
    }
  }
}

const NAMED_BROWSER_KEYS: Readonly<Record<string, string>> = {
  Enter: "enter",
  "\n": "enter",
  "\r": "enter",
  Escape: "esc",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  ArrowUp: "up",
  ArrowDown: "down",
  ArrowLeft: "left",
  ArrowRight: "right",
  Home: "home",
  End: "end",
  PageUp: "pgup",
  PageDown: "pgdn",
  " ": "space",
};

export function browserKeyToTerminalKey(key: string): string | null {
  const named = NAMED_BROWSER_KEYS[key];
  if (named) return named;
  if (/^F(?:[1-9]|1[0-2])$/.test(key)) return key.toLowerCase();
  if (key.length === 1) {
    const code = key.charCodeAt(0);
    if (code >= 33 && code <= 126) return key.toLowerCase();
  }
  return null;
}

export function decideTextareaKeyAction(input: {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly armedMod: ArmedModifier;
}): TextareaKeyAction {
  if (input.armedMod !== "none") {
    const mapped = browserKeyToTerminalKey(input.key);
    if (!mapped) return { kind: "pass" };
    return { kind: "send_key", keyName: combineModifierWithKey(input.armedMod, mapped) };
  }
  if (input.key === "Enter" && (input.metaKey || input.ctrlKey)) {
    return { kind: "submit" };
  }
  return { kind: "pass" };
}

export function decideBeforeInputKeyAction(input: {
  readonly armedMod: ArmedModifier;
  readonly inputType: string;
  readonly data: string | null;
  readonly cancelable: boolean;
}): TextareaKeyAction {
  if (input.armedMod === "none" || !input.cancelable) return { kind: "pass" };
  if (input.inputType === "insertLineBreak") {
    return { kind: "send_key", keyName: combineModifierWithKey(input.armedMod, "enter") };
  }
  if (input.inputType === "deleteContentBackward") {
    return { kind: "send_key", keyName: combineModifierWithKey(input.armedMod, "backspace") };
  }
  if (input.inputType === "insertText" && input.data && input.data.length === 1) {
    const mapped = browserKeyToTerminalKey(input.data);
    if (mapped) {
      return { kind: "send_key", keyName: combineModifierWithKey(input.armedMod, mapped) };
    }
  }
  return { kind: "pass" };
}

export function extractAppendedChordChar(
  prevValue: string,
  nextValue: string,
  selectionStart: number,
): { readonly keyName: string; readonly reverted: string; readonly caret: number } | null {
  if (nextValue.length !== prevValue.length + 1) return null;
  const idx = selectionStart - 1;
  if (idx < 0 || idx >= nextValue.length) return null;
  const ch = nextValue[idx]!;
  const reverted = nextValue.slice(0, idx) + nextValue.slice(idx + 1);
  if (reverted !== prevValue) return null;
  const mapped = browserKeyToTerminalKey(ch);
  if (!mapped) return null;
  return { keyName: mapped, reverted, caret: idx };
}
