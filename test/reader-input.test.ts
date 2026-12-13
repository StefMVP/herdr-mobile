import { describe, expect, test } from "bun:test";
import {
  READER_KEY_ROWS,
  READER_TEXTAREA_MAX_PX,
  READER_TEXTAREA_MIN_PX,
  activeArmedModifier,
  addReaderPhoto,
  beginReaderSubmit,
  browserKeyToTerminalKey,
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
  type ReaderPhotoItem,
} from "../shared/reader-input.ts";

describe("Clean Reader multi-line input and photo state machine", () => {
  test("normalizes photo filenames and converts HEIC/HEIF extensions to jpg", () => {
    expect(normalizePhotoName("IMG_001.HEIC", 123)).toBe("IMG_001.jpg");
    expect(normalizePhotoName("shot.heif", 123)).toBe("shot.jpg");
    expect(normalizePhotoName("screenshot.png", 123)).toBe("screenshot.png");
    expect(normalizePhotoName("   ", 9876)).toBe("paste-9876.png");
  });

  test("photo lifecycle transitions: uploading -> ready / error / remove", () => {
    let photos: readonly ReaderPhotoItem[] = [];
    photos = addReaderPhoto(photos, 1, "a.png", "blob:1");
    photos = addReaderPhoto(photos, 2, "b.jpg", "blob:2");
    expect(photos.map((p) => p.state.kind)).toEqual(["uploading", "uploading"]);

    photos = resolveReaderPhoto(photos, 1, "/tmp/a.png");
    expect(photos[0]?.state).toEqual({ kind: "ready", path: "/tmp/a.png" });

    photos = failReaderPhoto(photos, 2, "HTTP 502");
    expect(photos[1]?.state).toEqual({ kind: "error", message: "HTTP 502" });

    const removed = removeReaderPhoto(photos, 2);
    expect(removed.removed?.previewUrl).toBe("blob:2");
    expect(removed.photos).toHaveLength(1);
    expect(removed.photos[0]?.state).toEqual({ kind: "ready", path: "/tmp/a.png" });
  });

  test("action mode toggles between mic and send across empty, text, photo, uploading, sending", () => {
    expect(readerActionMode({ kind: "editing" }, "", 0, true)).toEqual({ kind: "mic" });
    expect(readerActionMode({ kind: "editing" }, "   \n ", 0, true)).toEqual({ kind: "mic" });
    expect(readerActionMode({ kind: "editing" }, "", 0, false)).toEqual({
      kind: "send",
      label: "Send",
      disabled: true,
    });
    expect(readerActionMode({ kind: "editing" }, "line 1\nline 2", 0, true)).toEqual({
      kind: "send",
      label: "Send",
      disabled: false,
    });
    expect(readerActionMode({ kind: "editing" }, "", 1, true)).toEqual({
      kind: "send",
      label: "Send",
      disabled: false,
    });
    expect(readerActionMode({ kind: "uploading" }, "hi", 1, true)).toEqual({
      kind: "send",
      label: "Uploading…",
      disabled: true,
    });
    expect(readerActionMode({ kind: "sending" }, "hi", 0, true)).toEqual({
      kind: "send",
      label: "Sending…",
      disabled: true,
    });
  });

  test("submit phase and payload builder handle multiline text and multiple photos", () => {
    const uploadingPhotos = addReaderPhoto([], 1, "a.png", "blob:1");
    const readyPhotos = resolveReaderPhoto(uploadingPhotos, 1, "/tmp/a.png");

    expect(canSubmitReaderInput({ kind: "editing" }, "", 0)).toBe(false);
    expect(canSubmitReaderInput({ kind: "editing" }, "", 1)).toBe(true);
    expect(canSubmitReaderInput({ kind: "uploading" }, "hi", 1)).toBe(false);
    expect(canSubmitReaderInput({ kind: "sending" }, "hi", 0)).toBe(false);

    expect(beginReaderSubmit({ kind: "editing" }, uploadingPhotos)).toEqual({ kind: "uploading" });
    expect(beginReaderSubmit({ kind: "editing" }, readyPhotos)).toEqual({ kind: "sending" });

    expect(buildReaderSubmitPayload("single line", ["/tmp/a.png"])).toBe("single line /tmp/a.png");
    expect(buildReaderSubmitPayload("line 1\nline 2", ["/tmp/a.png", "/tmp/b.png"])).toBe(
      "line 1\nline 2\n/tmp/a.png /tmp/b.png",
    );
    expect(buildReaderSubmitPayload("   ", ["/tmp/a.png", "/tmp/b.png"])).toBe("/tmp/a.png /tmp/b.png");
    expect(buildReaderSubmitPayload("  line 1\nline 2  ", [])).toBe("line 1\nline 2");
  });

  test("textarea auto-grow clamps cleanly between single-line min and scrollable max", () => {
    expect(computeTextareaHeight(20)).toEqual({ heightPx: READER_TEXTAREA_MIN_PX, scrollable: false });
    expect(computeTextareaHeight(88)).toEqual({ heightPx: 88, scrollable: false });
    expect(computeTextareaHeight(240)).toEqual({ heightPx: READER_TEXTAREA_MAX_PX, scrollable: true });
    expect(computeTextareaHeight(Number.NaN)).toEqual({ heightPx: READER_TEXTAREA_MIN_PX, scrollable: false });
  });
});

describe("Clean Reader terminal keys panel and modifier chord state machine", () => {
  test("opens, toggles sticky ctrl/alt modifiers, disarms on dispatch, and resets on close", () => {
    let s = createKeysPanelState();
    expect(s).toEqual({ kind: "closed" });
    expect(activeArmedModifier(s)).toBe("none");

    s = reduceKeysPanel(s, { kind: "toggle_panel" });
    expect(s).toEqual({ kind: "open", armedMod: "none", lastSent: null });

    s = reduceKeysPanel(s, { kind: "toggle_modifier", mod: "alt" });
    expect(activeArmedModifier(s)).toBe("alt");

    // Switching directly from alt to ctrl swaps cleanly without staying stuck on alt.
    s = reduceKeysPanel(s, { kind: "toggle_modifier", mod: "ctrl" });
    expect(activeArmedModifier(s)).toBe("ctrl");

    // Tapping ctrl again disarms it.
    s = reduceKeysPanel(s, { kind: "toggle_modifier", mod: "ctrl" });
    expect(activeArmedModifier(s)).toBe("none");

    // Dispatching a key disarms an active modifier and records lastSent.
    s = reduceKeysPanel(s, { kind: "toggle_modifier", mod: "alt" });
    s = reduceKeysPanel(s, { kind: "key_dispatched", keyName: "alt+m" });
    expect(s).toEqual({ kind: "open", armedMod: "none", lastSent: "alt+m" });

    // Closing the panel always clears any armed modifier.
    s = reduceKeysPanel(s, { kind: "toggle_modifier", mod: "ctrl" });
    s = reduceKeysPanel(s, { kind: "toggle_panel" });
    expect(s).toEqual({ kind: "closed" });
    expect(activeArmedModifier(s)).toBe("none");
  });

  test("combines modifiers with base keys without duplicating explicit chords", () => {
    expect(combineModifierWithKey("none", "esc")).toBe("esc");
    expect(combineModifierWithKey("alt", "m")).toBe("alt+m");
    expect(combineModifierWithKey("ctrl", "enter")).toBe("ctrl+enter");
    expect(combineModifierWithKey("alt", "1")).toBe("alt+1");
    expect(combineModifierWithKey("alt", "alt+m")).toBe("alt+m");
    expect(combineModifierWithKey("ctrl", "shift+tab")).toBe("shift+tab");
  });

  test("maps browser keys to herdr-core terminal.keys names and ignores bare modifiers", () => {
    expect(browserKeyToTerminalKey("Enter")).toBe("enter");
    expect(browserKeyToTerminalKey("Escape")).toBe("esc");
    expect(browserKeyToTerminalKey("Tab")).toBe("tab");
    expect(browserKeyToTerminalKey("ArrowUp")).toBe("up");
    expect(browserKeyToTerminalKey("ArrowDown")).toBe("down");
    expect(browserKeyToTerminalKey(" ")).toBe("space");
    expect(browserKeyToTerminalKey("M")).toBe("m");
    expect(browserKeyToTerminalKey("F5")).toBe("f5");
    expect(browserKeyToTerminalKey("Shift")).toBeNull();
    expect(browserKeyToTerminalKey("Alt")).toBeNull();
    expect(browserKeyToTerminalKey("Unidentified")).toBeNull();
  });

  test("textarea key decisions allow Enter for newline, Cmd/Ctrl+Enter to submit, and armed modifier chords", () => {
    // Plain Enter inserts a newline in multi-line mode (never prematurely submits).
    expect(
      decideTextareaKeyAction({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, armedMod: "none" }),
    ).toEqual({ kind: "pass" });

    // Cmd+Enter or Ctrl+Enter submits.
    expect(
      decideTextareaKeyAction({ key: "Enter", ctrlKey: false, metaKey: true, shiftKey: false, altKey: false, armedMod: "none" }),
    ).toEqual({ kind: "submit" });
    expect(
      decideTextareaKeyAction({ key: "Enter", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, armedMod: "none" }),
    ).toEqual({ kind: "submit" });

    // Armed Alt + 'm' intercepts and sends alt+m instead of typing 'm'.
    expect(
      decideTextareaKeyAction({ key: "m", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, armedMod: "alt" }),
    ).toEqual({ kind: "send_key", keyName: "alt+m" });

    // Armed Ctrl + 'o' intercepts and sends ctrl+o.
    expect(
      decideTextareaKeyAction({ key: "O", ctrlKey: false, metaKey: false, shiftKey: true, altKey: false, armedMod: "ctrl" }),
    ).toEqual({ kind: "send_key", keyName: "ctrl+o" });

    // Mobile virtual keyboard keydown Unidentified passes through to beforeinput/input fallback.
    expect(
      decideTextareaKeyAction({ key: "Unidentified", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, armedMod: "alt" }),
    ).toEqual({ kind: "pass" });
  });

  test("mobile beforeinput and input-diff fallback intercept chords cleanly without leaving stray text", () => {
    expect(decideBeforeInputKeyAction({ armedMod: "none", inputType: "insertText", data: "m", cancelable: true })).toEqual({ kind: "pass" });
    expect(decideBeforeInputKeyAction({ armedMod: "alt", inputType: "insertText", data: "m", cancelable: true })).toEqual({
      kind: "send_key",
      keyName: "alt+m",
    });
    expect(decideBeforeInputKeyAction({ armedMod: "ctrl", inputType: "insertLineBreak", data: null, cancelable: true })).toEqual({
      kind: "send_key",
      keyName: "ctrl+enter",
    });
    // Android Chrome/Gboard non-cancelable insertCompositionText must pass through to input fallback so armedMod is NOT disarmed early.
    expect(
      decideBeforeInputKeyAction({ armedMod: "alt", inputType: "insertCompositionText", data: "m", cancelable: false }),
    ).toEqual({ kind: "pass" });
    expect(
      decideBeforeInputKeyAction({ armedMod: "alt", inputType: "insertCompositionText", data: "m", cancelable: true }),
    ).toEqual({ kind: "pass" });
    expect(
      decideBeforeInputKeyAction({ armedMod: "alt", inputType: "insertFromPaste", data: "m", cancelable: true }),
    ).toEqual({ kind: "pass" });

    // Fallback when mobile IME bypasses beforeinput.preventDefault() (including newline):
    expect(extractAppendedChordChar("draft ", "draft m", 7)).toEqual({
      keyName: "m",
      reverted: "draft ",
      caret: 6,
    });
    expect(extractAppendedChordChar("draft", "draft\n", 6)).toEqual({
      keyName: "enter",
      reverted: "draft",
      caret: 5,
    });
    expect(extractAppendedChordChar("ab", "axb", 2)).toEqual({
      keyName: "x",
      reverted: "ab",
      caret: 1,
    });
    expect(extractAppendedChordChar("hello", "hello world", 11)).toBeNull();
  });

  test("READER_KEY_ROWS exposes trust-prompt keys and alt+m with valid herdr-core key names", () => {
    const keys = READER_KEY_ROWS.flatMap((row) => (row.filter((d) => d.kind === "key") as Array<{ kind: "key"; key: string }>).map((d) => d.key));
    const mods = READER_KEY_ROWS.flatMap((row) => (row.filter((d) => d.kind === "mod") as Array<{ kind: "mod"; mod: string }>).map((d) => d.mod));
    expect(mods).toEqual(["ctrl", "alt"]);
    for (const required of ["esc", "alt+m", "tab", "shift+tab", "ctrl+c", "enter", "up", "down", "left", "right", "1", "2", "y", "n"]) {
      expect(keys).toContain(required);
    }
    // Every key name must match herdr-core's terminal.keys grammar (no internal xterm aliases like "stab").
    const validKeyRe = /^(?:(?:ctrl|alt|shift)\+)?(?:enter|esc|tab|space|backspace|delete|up|down|left|right|home|end|pgup|pgdn|f(?:[1-9]|1[0-2])|[!-~])$/;
    for (const k of keys) {
      expect(validKeyRe.test(k)).toBe(true);
    }
  });
});
