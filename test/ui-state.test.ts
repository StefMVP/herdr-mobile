import { test, expect } from "bun:test";
import {
  KEYBOARD_TRANSITION_TIMEOUT_MS,
  appendDraftText,
  canSendCompose,
  computeSheetViewport,
  createSheetViewportState,
  decideKeyboardToggle,
  isKeyboardTogglePressed,
  micLookForTarget,
  reduceSheetViewport,
  type DictationPhase,
  type DictationTarget,
} from "../web/src/ui-state.ts";
import { buildConfirmChoices } from "../web/src/intake.ts";

test("computeSheetViewport pins cleanly above open keyboard and rejects stale post-close offsetTop", () => {
  // Normal closed keyboard on iPhone 15/16/17.
  expect(computeSheetViewport({ layoutHeight: 852, visualHeight: 852, offsetTop: 0, inputFocused: false }))
    .toEqual({ top: 0, height: 852, keyboard: "closed" });

  // Stale iOS offsetTop left behind after keyboard closes: must snap back to top=0 so sheet is never hidden off-screen.
  expect(computeSheetViewport({ layoutHeight: 852, visualHeight: 852, offsetTop: 260, inputFocused: false }))
    .toEqual({ top: 0, height: 852, keyboard: "closed" });

  // Keyboard open (360px keyboard -> 492px visualViewport) with normal scroll shift.
  expect(computeSheetViewport({ layoutHeight: 852, visualHeight: 492, offsetTop: 120, inputFocused: true }))
    .toEqual({ top: 120, height: 492, keyboard: "open" });

  // Out-of-bounds offsetTop while keyboard is open: clamped to layout - height so bottom never slips under keyboard.
  expect(computeSheetViewport({ layoutHeight: 852, visualHeight: 492, offsetTop: 600, inputFocused: true }))
    .toEqual({ top: 360, height: 492, keyboard: "open" });

  // Negative rubber-band offsetTop and bogus 0 visualHeight stay bounded.
  expect(computeSheetViewport({ layoutHeight: 852, visualHeight: 0, offsetTop: -40, inputFocused: false }))
    .toEqual({ top: 0, height: 852, keyboard: "closed" });
});

test("reduceSheetViewport models explicit closed/opening/open/closing lifecycle and iOS edge cases", () => {
  const base = { layoutHeight: 852, visualHeight: 852, offsetTop: 0, inputFocused: false, width: 393, windowScrollY: 0, safeTop: 59 };
  let st = createSheetViewportState(base);
  expect(st.phase).toEqual({ kind: "closed" });
  expect(st.frame).toEqual({
    offsetY: 0,
    height: 852,
    safeTop: 59,
    sheetMaxHeight: 852 - 63,
    keyboard: "closed",
    resetWindowScroll: false,
  });

  // 1. Focusin before iOS keyboard shrinks visualViewport -> explicit "opening" phase.
  st = reduceSheetViewport(st, { kind: "focusin", sample: { ...base, inputFocused: true }, now: 100 });
  expect(st.phase).toEqual({ kind: "opening", startedAt: 100 });
  expect(st.frame.keyboard).toBe("closed");
  expect(isKeyboardTogglePressed(true, st.phase)).toBe(true);
  expect(decideKeyboardToggle(true, st.phase, false)).toBe("blur");

  // 2. iOS keyboard opens (380px) with visualViewport.offsetTop = 260 AND window.scrollY drift = 240.
  st = reduceSheetViewport(st, {
    kind: "viewport",
    sample: { ...base, visualHeight: 472, offsetTop: 260, inputFocused: true, windowScrollY: 240 },
    now: 220,
  });
  expect(st.phase).toEqual({ kind: "open", keyboardHeight: 380 });
  expect(st.frame.keyboard).toBe("open");
  expect(st.frame.offsetY).toBe(260);
  expect(st.frame.height).toBe(472);
  expect(st.frame.sheetMaxHeight).toBe(472 - 63);
  expect(st.frame.resetWindowScroll).toBe(true);

  // 3. Layout-viewport shrink mode (layoutHeight also shrinks to 472): baselineHeight preserves keyboard="open".
  st = reduceSheetViewport(st, {
    kind: "viewport",
    sample: { ...base, layoutHeight: 472, visualHeight: 472, offsetTop: 0, inputFocused: true, windowScrollY: 0 },
    now: 280,
  });
  expect(st.phase).toEqual({ kind: "open", keyboardHeight: 380 });
  expect(st.frame.keyboard).toBe("open");
  expect(st.frame.resetWindowScroll).toBe(false);

  // 4. Focusout before keyboard finishes sliding down -> explicit "closing" phase, keeps keyboard="open" until height returns.
  st = reduceSheetViewport(st, {
    kind: "focusout",
    sample: { ...base, visualHeight: 472, offsetTop: 200, inputFocused: false },
    now: 400,
  });
  expect(st.phase).toEqual({ kind: "closing", startedAt: 400 });
  expect(st.frame.keyboard).toBe("open");
  expect(isKeyboardTogglePressed(false, st.phase)).toBe(false);

  // 5. Keyboard finishes closing with STALE iOS offsetTop = 260 -> snaps cleanly to closed, offsetY = 0.
  st = reduceSheetViewport(st, {
    kind: "viewport",
    sample: { ...base, visualHeight: 852, offsetTop: 260, inputFocused: false },
    now: 550,
  });
  expect(st.phase).toEqual({ kind: "closed" });
  expect(st.frame.keyboard).toBe("closed");
  expect(st.frame.offsetY).toBe(0);

  // 6. Hardware keyboard (focusin without visualViewport shrink) settles back to closed after timeout.
  st = reduceSheetViewport(st, { kind: "focusin", sample: { ...base, inputFocused: true }, now: 1000 });
  expect(st.phase.kind).toBe("opening");
  st = reduceSheetViewport(st, {
    kind: "settle",
    sample: { ...base, inputFocused: true },
    now: 1000 + KEYBOARD_TRANSITION_TIMEOUT_MS,
  });
  expect(st.phase).toEqual({ kind: "closed" });
  // Dictation busy blocks keyboard toggle button.
  expect(decideKeyboardToggle(false, st.phase, true)).toBe("ignore");
  expect(decideKeyboardToggle(false, st.phase, false)).toBe("focus");
});

test("reduceSheetViewport resets baselineHeight cleanly on orientation change", () => {
  let st = createSheetViewportState({ layoutHeight: 852, visualHeight: 852, offsetTop: 0, inputFocused: false, width: 393, safeTop: 59 });
  // Rotate to landscape (852x393): must not misclassify 393px height as an open keyboard.
  st = reduceSheetViewport(st, {
    kind: "viewport",
    sample: { layoutHeight: 393, visualHeight: 393, offsetTop: 0, inputFocused: false, width: 852, safeTop: 0 },
    now: 100,
  });
  expect(st.baselineHeight).toBe(393);
  expect(st.phase).toEqual({ kind: "closed" });
  expect(st.frame.keyboard).toBe("closed");
});

test("dictation phase maps cleanly per target and blocks send only while active on that target", () => {
  const composeA: DictationTarget = { kind: "compose", addr: "t1", draftKey: "draft:t1" };
  const composeB: DictationTarget = { kind: "compose", addr: "t2", draftKey: "draft:t2" };
  const intake: DictationTarget = { kind: "intake" };

  const transcribingA: DictationPhase = { kind: "transcribing", sessionId: 3, target: composeA, attempt: 1 };
  expect(micLookForTarget(transcribingA, composeA)).toBe("busy");
  expect(micLookForTarget(transcribingA, composeB)).toBe("idle");
  expect(micLookForTarget(transcribingA, intake)).toBe("idle");

  expect(canSendCompose({ kind: "editing" }, transcribingA, composeA, "hello", 0)).toBe(false);
  expect(canSendCompose({ kind: "editing" }, transcribingA, composeB, "hello", 0)).toBe(true);
  expect(canSendCompose({ kind: "sending" }, { kind: "idle" }, composeA, "hello", 0)).toBe(false);
  expect(canSendCompose({ kind: "editing" }, { kind: "idle" }, composeA, "   ", 0)).toBe(false);
  expect(canSendCompose({ kind: "editing" }, { kind: "idle" }, composeA, "", 1)).toBe(true);

  const retryAny: DictationPhase = { kind: "retry", target: null, reason: "network" };
  expect(micLookForTarget(retryAny, composeA)).toBe("retry");
  expect(micLookForTarget(retryAny, intake)).toBe("retry");

  expect(appendDraftText("check logs", "and restart")).toBe("check logs and restart");
  expect(appendDraftText("", "fresh note")).toBe("fresh note");
  expect(appendDraftText("keep me", "   ")).toBe("keep me");
});

test("buildConfirmChoices handles existing spaces, create_space alternatives, and primary fallback", () => {
  // Mixed existing + create_space alternatives.
  const mixed = buildConfirmChoices({
    status: "needs_confirm",
    alternatives: [
      { action: "append_existing", space_id: "s1", space_name: "storefront", folder: "/work/storefront", lead_terminal: "t1", confidence: 0.61 },
      { action: "create_space", space_id: null, space_name: "checkout-fix", folder: "/work/storefront", confidence: 0.50 },
    ],
  });
  expect(mixed).toEqual([
    { kind: "existing", label: "storefront", detail: "t1 · 61%", confirmSpace: "s1" },
    { kind: "create", label: "New: checkout-fix", detail: "in storefront · 50%", folder: "/work/storefront" },
  ]);

  // Empty alternatives falls back to primary create_space suggestion.
  const fallback = buildConfirmChoices({
    status: "needs_confirm",
    action: "create_space",
    space_id: null,
    space_name: "roadmap-ideas",
    folder: "/work",
    confidence: 0.4,
    alternatives: [],
  });
  expect(fallback).toEqual([
    { kind: "create", label: "New: roadmap-ideas", detail: "in work · 40%", folder: "/work" },
  ]);
});
