import { describe, expect, test } from "bun:test";
import {
  READER_TIMINGS,
  createReaderState,
  deriveBottomStatus,
  mergeTranscriptRaw,
  planBlockPatch,
  reduceReader,
} from "../shared/reader-state.ts";
import { TerminalReadCoordinator, type CoreReadPayload } from "../server/read-cache.ts";

describe("mergeTranscriptRaw", () => {
  test("preserves deep history prefix when a live how=screen refresh arrives during done -> working transition", () => {
    const older = Array.from({ length: 40 }, (_, i) => `● Turn ${i + 1}: completed earlier step ${i + 1} with proof.`).join("\n");
    const tail = [
      "● Turn 41: verified final check on main.",
      "● Turn 42: starting next command.",
      "✻ Worked for 4s · done 9:40 PM",
    ].join("\n");
    const fullStitched = `${older}\n${tail}`;
    const liveScreen = [
      "● Turn 41: verified final check on main.",
      "● Turn 42: starting next command.",
      "✻ Worked for 4s · done 9:40 PM",
      "· Mulling… (2s · ↓ 120 tokens)",
    ].join("\n");

    const merged = mergeTranscriptRaw(fullStitched, liveScreen, {
      how: "screen",
      requestedLines: 0,
      complete: false,
    });
    expect(merged.hasOlderHistory).toBe(true);
    expect(merged.merged).toContain("Turn 1: completed earlier step 1");
    expect(merged.merged).toContain("Turn 42: starting next command.");
    expect(merged.merged).toContain("Mulling…");
  });

  test("preserves older history fallback even when rapid output jumps past the prior screen window", () => {
    const older = Array.from({ length: 80 }, (_, i) => `● Earlier line ${i + 1} with context`).join("\n");
    const disjointScreen = Array.from({ length: 12 }, (_, i) => `● Brand new output line ${i + 1}`).join("\n");
    const merged = mergeTranscriptRaw(older, disjointScreen, {
      how: "screen",
      requestedLines: 0,
      complete: false,
    });
    expect(merged.hasOlderHistory).toBe(true);
    expect(merged.merged).toContain("Earlier line 1");
    expect(merged.merged).toContain("Brand new output line 12");
  });
});

describe("reduceReader explicit state machine", () => {
  test("starts with screen-first lines=0, drops out-of-order responses, holds spinner through repaint flicker, and lazy-loads on scroll-top", () => {
    let st = createReaderState("claude-code");
    expect(st.status.kind).toBe("loading");

    // 1. Mount ALWAYS requests lines=0 (never 600).
    let res = reduceReader(st, { kind: "mount" }, 100);
    st = res.state;
    expect(res.effects).toEqual([{ kind: "fetch", reqId: 1, lines: 0, mode: "screen", etag: null }]);

    // 2. Screen response arrives with working spinner.
    const screen1 = "● Initial prose line.\n· Mulling… (3s · ↓ 200 tokens)\n";
    res = reduceReader(
      st,
      { kind: "fetch_ok", reqId: 1, raw: screen1, how: "screen", complete: true, etag: 'W/"a"' },
      120,
    );
    st = res.state;
    expect(st.status.kind).toBe("working");
    expect(st.screenEtag).toBe('W/"a"');
    expect(res.effects).toEqual([{ kind: "paint", reason: "initial" }]);

    // 3. Transient null-spinner repaint while terminal is still working: MUST hold working status (zero flicker).
    res = reduceReader(st, { kind: "terminal_activity", activity: "working", contentChanged: true }, 300);
    st = res.state;
    res = reduceReader(st, { kind: "refresh_requested" }, 450);
    st = res.state;
    expect(res.effects[0]).toEqual({ kind: "fetch", reqId: 2, lines: 0, mode: "screen", etag: 'W/"a"' });
    res = reduceReader(
      st,
      { kind: "fetch_ok", reqId: 2, raw: "● Initial prose line.\n", how: "screen", complete: false, etag: 'W/"b"' },
      470,
    );
    st = res.state;
    expect(st.status.kind).toBe("working");

    // 4. Out-of-order stale response (reqId=1) is ignored cleanly.
    const beforeStale = st;
    res = reduceReader(
      st,
      { kind: "fetch_ok", reqId: 1, raw: "● STALE OVERWRITE\n", how: "screen", complete: true, etag: 'W/"old"' },
      500,
    );
    expect(res.state).toBe(beforeStale);
    expect(res.effects).toEqual([]);

    // 5. Transition to done settles calmly to idle ("Ready") in the same single-line slot.
    res = reduceReader(st, { kind: "terminal_activity", activity: "done", contentChanged: false }, 4000);
    st = res.state;
    expect(st.status).toEqual({ kind: "idle", label: "Ready", bgCount: 0, queued: [] });

    // 6. User scrolls near top -> automatically triggers lazy older load (lines=300).
    res = reduceReader(
      st,
      { kind: "scroll", scrollTop: 40, scrollHeight: 1600, clientHeight: 700, userInitiated: true },
      4100,
    );
    st = res.state;
    expect(st.history.kind).toBe("loading_older");
    expect(res.effects.some((e) => e.kind === "fetch" && e.mode === "older" && e.lines === 300)).toBe(true);
  });

  test("failed stitch cooldown prevents repeated 1s+ stitch storms on scroll-top", () => {
    let st = createReaderState("codex");
    st = reduceReader(st, { kind: "mount" }, 100).state;
    st = reduceReader(
      st,
      { kind: "fetch_ok", reqId: 1, raw: "● Current screen line.\n", how: "screen", complete: true, etag: 'W/"1"' },
      110,
    ).state;

    // Trigger lazy load -> core fails to stitch (returns screen, complete=false, same length).
    let res = reduceReader(st, { kind: "load_older_requested" }, 200);
    st = res.state;
    const req = res.effects.find((e) => e.kind === "fetch");
    expect(req?.kind === "fetch" && req.lines === 300).toBe(true);
    res = reduceReader(
      st,
      { kind: "fetch_ok", reqId: req!.kind === "fetch" ? req!.reqId : -1, raw: "● Current screen line.\n", how: "screen", complete: false, etag: null },
      1300,
    );
    st = res.state;
    expect(st.history.kind === "ready" && st.history.availability.kind === "cooldown").toBe(true);

    // Scrolling near top again 1s later MUST NOT trigger another stitch during cooldown.
    res = reduceReader(
      st,
      { kind: "scroll", scrollTop: 10, scrollHeight: 1500, clientHeight: 700, userInitiated: true },
      2300,
    );
    expect(res.effects.some((e) => e.kind === "fetch")).toBe(false);

    // After cooldown expires (15s+), scroll-top can retry cleanly.
    res = reduceReader(
      res.state,
      { kind: "scroll", scrollTop: 10, scrollHeight: 1500, clientHeight: 700, userInitiated: true },
      20_000,
    );
    expect(res.effects.some((e) => e.kind === "fetch" && e.mode === "older")).toBe(true);
  });

  test("automatically fetches one older history step when initial screen-only read strips to 0 blocks", () => {
    let st = createReaderState("antigravity");
    st = reduceReader(st, { kind: "mount" }, 100).state;
    const bannerOnly = [
      "      ▄▀▀▄        Antigravity CLI 1.5.30",
      "     ▀▀▀▀▀▀       dev@example.com (Google AI Ultra)",
      "────────────────────────────────────────────────────────────",
      "> Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
      "────────────────────────────────────────────────────────────",
    ].join("\n");
    const res = reduceReader(
      st,
      { kind: "fetch_ok", reqId: 1, raw: bannerOnly, how: "screen", complete: true, etag: 'W/"b"' },
      120,
    );
    expect(res.state.parsed?.blocks).toHaveLength(0);
    expect(res.state.history.kind).toBe("loading_older");
    expect(res.effects.some((e) => e.kind === "fetch" && e.mode === "older" && e.lines === 300)).toBe(true);
  });

  test("deriveBottomStatus folds active step into single-line text without ever returning hidden/empty", () => {
    const s = deriveBottomStatus(
      { kind: "loading" },
      {
        adapter: "antigravity",
        blocks: [],
        liveProgress: {
          phase: "working",
          label: "2/4 steps",
          elapsed: "14s",
          bgCount: 2,
          tokens: null,
          steps: [
            { kind: "ok", text: "Capture baseline" },
            { kind: "now", text: "Verify stability" },
          ],
        },
        liveStatus: "[2] 2/4 steps · 14s",
        queued: [],
        needsAttention: null,
      },
      "working",
      1000,
    );
    expect(s.kind).toBe("working");
    if (s.kind === "working") {
      expect(s.label).toBe("2/4 steps · Verify stability");
      expect(s.bgCount).toBe(2);
      expect(s.holdUntil).toBe(1000 + READER_TIMINGS.liveHoldMs);
    }
  });
});

describe("planBlockPatch incremental reconciliation", () => {
  test("detects noop, prepend, and tail-only patches without wiping unchanged prefix", () => {
    const base = ["<p>a</p>", "<p>b</p>", "<p>c</p>"];
    expect(planBlockPatch(base, [...base])).toEqual({ kind: "noop" });
    expect(planBlockPatch(base, ["<p>older1</p>", "<p>older2</p>", ...base])).toEqual({ kind: "prepend", count: 2 });
    expect(planBlockPatch(base, ["<p>a</p>", "<p>b</p>", "<p>c2</p>", "<p>d</p>"])).toEqual({
      kind: "patch_tail",
      prefixMatched: 2,
      removedTail: 1,
      addedTail: 2,
    });
  });
});

describe("TerminalReadCoordinator (server /api/read cache & coalescing)", () => {
  test("returns 304 Not Modified on matching ETag, coalesces concurrent stitches, and short-circuits repeated failed stitches", async () => {
    let now = 1000;
    const coord = new TerminalReadCoordinator({ cooldownMs: 15_000, clock: () => now });
    let calls = 0;

    // 1. Concurrent identical calls coalesce to 1 core RPC.
    const fetchSlow = async (_t: string, lines: number): Promise<CoreReadPayload> => {
      calls++;
      await Bun.sleep(10);
      return { text: `lines-${lines}`, how: lines > 0 ? "stitched" : "screen", complete: true };
    };
    const [r1, r2] = await Promise.all([
      coord.read("t1", 300, null, fetchSlow),
      coord.read("t1", 300, null, fetchSlow),
    ]);
    expect(calls).toBe(1);
    expect(r1.kind).toBe("payload");
    expect(r2.kind).toBe("payload");
    expect(r2.kind === "payload" && r2.coalesced).toBe(true);

    // 2. Matching If-None-Match returns 304 Not Modified.
    const etag = r1.kind === "payload" ? r1.etag : "";
    const r304 = await coord.read("t1", 300, etag, fetchSlow);
    expect(r304).toEqual({ kind: "not_modified", etag });

    // 3. Failed stitch (`how=screen, complete=false`) sets cooldown; next lines=300 checks fast lines=0 instead of re-stitching!
    const requestedLinesLog: number[] = [];
    const fetchFailedStitch = async (_t: string, lines: number): Promise<CoreReadPayload> => {
      requestedLinesLog.push(lines);
      return { text: "idle codex screen", how: "screen", complete: lines === 0 };
    };
    const f1 = await coord.read("t_cx", 300, null, fetchFailedStitch);
    expect(f1.kind === "payload" && f1.cooldownHit).toBe(false);
    expect(requestedLinesLog).toEqual([300]);

    now += 2000;
    const f2 = await coord.read("t_cx", 300, null, fetchFailedStitch);
    expect(f2.kind === "payload" && f2.cooldownHit).toBe(true);
    // Notice: server ONLY called lines=0 (0.2ms!), NOT lines=300 (1144ms)!
    expect(requestedLinesLog).toEqual([300, 0]);
  });
});
