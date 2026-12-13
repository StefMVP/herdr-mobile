import { describe, expect, test } from "bun:test";
import { DefaultHcMessageAdapter, cleanHcSnippet, consumeHcMessage, parseHcTag } from "../shared/hc-message.ts";
import {
  createNavState,
  decideBackNavigation,
  reduceNavState,
  shouldDeferRedraw,
} from "../shared/nav-state.ts";
import {
  READER_HISTORY_STEPS,
  canLoadEarlierHistory,
  createHistoryDepthState,
  requestEarlierHistory,
  settleHistoryLoad,
} from "../shared/reader-history.ts";
import { lastSaid } from "../server/peek.ts";
import { extractClipboardImages } from "../web/src/shrink.ts";

describe("HcMessagePort", () => {
  test("parses single-line and multi-line <hc> tags with sender id, name, tone, and report paths", () => {
    const single = DefaultHcMessageAdapter.parseTag(
      '<hc from="t78h herdr-mods-unify">BLOCKED on collector drift during land submit. /home/example/.local/share/herdr-lead/herdr/reports/herdr-mods-unify.md</hc>',
    );
    expect(single).toEqual({
      kind: "hc",
      fromId: "t78h",
      fromName: "herdr-mods-unify",
      body: "BLOCKED on collector drift during land submit.",
      paths: ["/home/example/.local/share/herdr-lead/herdr/reports/herdr-mods-unify.md"],
      tone: "bad",
      badge: "blocked",
    });

    const lines = [
      '❯ <hc from="t7b4 gd-blind-kit">Paused at local WIP 0a5d8801f3,',
      "Fleet progress recorded, ready for wake after look lands.",
      "/home/example/.local/share/herdr-lead/gd-twin/reports/gd-blind-kit.md</hc>",
      "Next prose line",
    ];
    const consumed = consumeHcMessage(lines, 0);
    expect(consumed?.endIndex).toBe(2);
    expect(consumed?.message.fromId).toBe("t7b4");
    expect(consumed?.message.fromName).toBe("gd-blind-kit");
    expect(consumed?.message.tone).toBe("good");
    expect(consumed?.message.paths).toEqual(["/home/example/.local/share/herdr-lead/gd-twin/reports/gd-blind-kit.md"]);
    expect(consumed?.message.body).toContain("Paused at local WIP");

    expect(parseHcTag("<hc>t798 is blocked (auth). See: hc read t798</hc>")).toMatchObject({
      fromId: null,
      fromName: "herdr",
      tone: "bad",
    });
    expect(cleanHcSnippet('<hc from="t79n gd-twin-look">Done and verified.</hc>')).toBe("gd-twin-look: Done and verified.");
    expect(lastSaid('<hc from="t79n gd-twin-look">Done</hc>\nAll tests passed.')).toBe("All tests passed.");
  });
});

describe("NavState and TouchRedrawPhase", () => {
  test("back navigation uses history_back on pushed routes and replace_route on direct loads", () => {
    let nav = createNavState("/inbox");
    nav = reduceNavState(nav, { kind: "push", path: "/settings" });
    const d1 = decideBackNavigation(nav, "/inbox");
    expect(d1.kind).toBe("history_back");
    expect(d1.target).toBe("/inbox");
    expect(d1.next.stack).toEqual(["/inbox"]);

    // Direct open on /settings (stack length 1): must replace to fallback instead of dead history.back().
    const direct = createNavState("/settings");
    const d2 = decideBackNavigation(direct, "/inbox");
    expect(d2.kind).toBe("replace_route");
    expect(d2.target).toBe("/inbox");
    expect(d2.next.stack).toEqual(["/inbox"]);

    // Duplicate push is idempotent; pop trims to matching entry.
    const dup = reduceNavState(nav, { kind: "push", path: "/settings" });
    expect(dup.stack).toEqual(["/inbox", "/settings"]);
    expect(reduceNavState(dup, { kind: "pop", currentPath: "/inbox" }).stack).toEqual(["/inbox"]);
  });

  test("touch redraw deferral holds redraws during both touching and click-settling windows", () => {
    expect(shouldDeferRedraw({ kind: "idle" })).toBe(false);
    expect(shouldDeferRedraw({ kind: "touching", pending: false, touchTimer: 1 })).toBe(true);
    expect(shouldDeferRedraw({ kind: "settling", pending: true, settleTimer: 2 })).toBe(true);
  });
});

describe("HistoryDepthState", () => {
  test("starts at screen-only lines=0, steps lazily 300 -> 900 -> 2000 -> 5000, and applies cooldown/exhaustion cleanly", () => {
    let h = createHistoryDepthState();
    expect(h.lines).toBe(READER_HISTORY_STEPS[0]);
    expect(h.lines).toBe(0);
    expect(canLoadEarlierHistory(h, 1000)).toBe(true);

    h = requestEarlierHistory(h, 4000, 1000);
    expect(h).toEqual({ kind: "loading_older", stepIndex: 1, lines: 300, prevStepIndex: 0, prevLines: 0, prevRawLen: 4000 });
    expect(canLoadEarlierHistory(h, 1000)).toBe(false);

    h = settleHistoryLoad(h, 9000, { how: "stitched", complete: true, now: 1200 });
    expect(h).toEqual({
      kind: "ready",
      stepIndex: 1,
      lines: 300,
      reachedStart: false,
      availability: { kind: "available" },
    });
    expect(canLoadEarlierHistory(h, 1200)).toBe(true);

    // If requesting more lines returns complete=true with no additional bytes, we hit the start of scrollback.
    h = requestEarlierHistory(h, 9000, 1300);
    h = settleHistoryLoad(h, 9000, { how: "stitched", complete: true, now: 1400 });
    expect(h.kind === "ready" && h.reachedStart).toBe(true);
    expect(canLoadEarlierHistory(h, 1400)).toBe(false);
  });
});

describe("extractClipboardImages", () => {
  test("extracts image files from clipboardData.items and ignores text entries", () => {
    const imgFile = new File([new Uint8Array([1, 2, 3])], "clip.png", { type: "image/png" });
    const fakeDt = {
      items: [
        { kind: "string", type: "text/plain", getAsFile: () => null },
        { kind: "file", type: "image/png", getAsFile: () => imgFile },
      ],
      files: [],
    } as unknown as DataTransfer;
    expect(extractClipboardImages(fakeDt)).toEqual([imgFile]);
    expect(extractClipboardImages(null)).toEqual([]);
  });
});
