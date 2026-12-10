import { test, expect } from "bun:test";
import {
  appendDraftText,
  canSendCompose,
  computeSheetViewport,
  micLookForTarget,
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
