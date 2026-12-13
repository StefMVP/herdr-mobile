import { describe, expect, test } from "bun:test";
import {
  AgyTranscriptAdapter,
  ClaudeTranscriptAdapter,
  CodexTranscriptAdapter,
  OpenCodeTranscriptAdapter,
  parseTranscript,
  resolveTerminalView,
  stripAnsi,
  tokenizeProseEntities,
  type TranscriptBlock,
} from "../shared/transcript.ts";
import {
  parseDefaultTerminalView,
  parseInboxReportsLimit,
  parseTerminalViewMode,
} from "../shared/notifications.ts";
import { lastSaid } from "../server/peek.ts";

// Sanitized real Codex diff storm + multi-line [fleet-signal] + markdown diffs + 2 background terminals.
const CODEX_DIFF_STORM = [
  '› [fleet-signal] {"kind":"event-wake","summary":"watch w-1 (job:q1212-1531) -> stalled: no progress…',
  "    ▸ Read motion.ts",
  "",
  "• Edited twin/viewer/motion.ts (+30 -16)",
  "     56 -  depth: number,",
  "     56 +  turnAt: number,",
  "        ⋮",
  "    + Show details",
  "    ▸ Explored files · ran 4 commands",
  "",
  "• Edited twin/viewer/proof.ts (+25 -1)",
  "    279 +  await page.setViewportSize({ width: 390, height: 844 });",
  "    + Show details",
  "    ▸ 7 tool calls · Ran cat proof.json",
  "",
  '› [fleet-signal] {"kind":"event-wake","event_id":"w-2","summary":"watch w-2 (job:q1212-1538) -> stalled: no progress',
  '  for 180s; still watching"}',
  "",
  "• Edited ~/.local/share/herdr-lead/demo/reports/viewer.md (+12 -10)",
  "     1 -# Twin replay · first proof at a91159f6fe",
  "     1 +# Twin replay · review fixes at 75eb0b49fb",
  "     3 -[Controls](/tmp/branch) · [main](/tmp/base)",
  "    + Show details",
  "    ▸ 2 tool calls · Running spark job logs q1212-1538",
  "",
  "• Waiting for background terminal (24m 58s • esc to interrupt) · 2 background terminals running · /ps to view · /stop to close",
  "  └ fleet job run --git-mirror . --rev HEAD --backend mini1 -- bash -lc 'set -eu…'",
  "⚠ weekly limit: 19% left · resets at 10:37 PM on 18 Dec · /status",
  "› Ask Codex to do anything",
  "  GPT-6.3-Astra medium · ~/Work/demo-repo",
  "  ← for agents · ? for shortcuts",
  "  ⚠ 1 warning · f2 to view",
  "[hc] only its screen: it is working; read again once it stops for its history",
].join("\n");

// Sanitized real Codex multi-turn prose + <hc> + Blocked by hook + agent-tool wait exit 3 + 1 bg terminal.
const CODEX_HOOK_AND_PROSE = [
  '› <hc from="t78r demo-lead">Lead: kit CLEARED (t7bj ACCEPT 5f946820f2). Seal dev study now.</hc>',
  "    ▸ Ran fleet job run --rev 5f946820f2 --backend mini2",
  "• The kit passed re-review and the lead cleared sealing. Mini2 is rendering the packet.",
  "    ▸ Ran 6 commands",
  "• The development packet is sealed and sent to the lead. All counts are proxy.",
  "    ▸ Ran agent-tool wait --timeout 240 -- sh -c 'fleet status | grep Running || exit 3' (exit 3)",
  '› <hc from="t78r demo-lead">Lead: two reviewers running (t7br, t7bs), outputs under /home/example/.local/share/reports/r1.md</hc>',
  "• Blocked by hook",
  "  └ Blocked: don't poll with sleep. Run `agent-tool wait` instead.",
  "    ▸ Running agent-tool wait --timeout 280 -- sh -c 'test -f done || exit 3'",
  "• Working (41m 18s • esc to interrupt) · 1 background terminal running · /ps to view",
].join("\n");

// Sanitized real Claude Code lead with box table, <hc>, crafting verbs, and live spinner.
const CLAUDE_LEAD = [
  "❯ Review the split fix before scoring",
  "",
  "  Read 1 file, ran 1 shell command",
  "",
  "● I stopped the dev scoring run: the code review rejected the split fix.",
  "",
  "┌────────────┬───────┐",
  "│ Metric     │ Count │",
  "├────────────┼───────┤",
  "│ Changeover │ 0     │",
  "│ Unknown    │ 3     │",
  "└────────────┴───────┘",
  "",
  "● Update(src/split.py)",
  "  ⎿  Added 14 lines",
  "     + def verify_all_pairs(obs):",
  "     +     return all(pair.ok for pair in obs)",
  "",
  "✻ Sautéed for 22s · done 2:55 PM",
  "❯ <hc from=\"t7br worker-r1\">worker-r1 done: checksums OK, 116 rows. /home/example/reports/r1.md</hc>",
  "● The first reviewer (t7br) finished all 116 cards.",
  "  - Frames: 2,570 occupied",
  "  - Events: 1 unclear card",
  "",
  "  Waiting for t7bs before running the frozen test.",
  "✢ Puttering… (4m 56s · ↓ 31.9k tokens)",
  "  ⎿ Tip: Use /btw to ask a quick side question",
  "Update available! Run: mise upgrade claude",
  "────────────────────────────────────────────────────────────────",
  "❯",
  "────────────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

// Sanitized real Claude Code worker with 20-line spawned brief, ASCII banner, and Write() dump.
const CLAUDE_WORKER = [
  " ▐▛███▛█   Claude Code v2.1.325",
  "▝▜██████▀  Opus 5.5 with medium effort · Claude Ultra",
  " ▝▝   ▝▝   ~/Work/demo/.worktrees/worker-r1",
  "",
  "❯ goal: Independently label cards C00001 through C00116 inclusive.",
  "  done: Write 116 CSV rows plus header.",
  "  repo/worktree: /home/example/Work/demo/.worktrees/worker-r1.",
  "  inputs: Only checksums.json and assigned JPEGs.",
  "  owns: labels.csv and report.md only.",
  "  constraints: View images locally. No uploads.",
  "  proof: Report checksums, row counts, and missing evidence.",
  "",
  "  Ran 3 shell commands",
  "● Checksums all pass. Labeling cards.",
  "● Write(~/reports/worker-r1/report.md)",
  "  ⎿  Wrote 8 lines to ~/reports/worker-r1/report.md",
  "      1 # worker-r1 report",
  "      2 - Checksum: ok",
  "● All 116 cards labeled and sent to lead.",
  "✻ Brewed for 5m 1s · done 4:13 PM",
].join("\n");

// Sanitized real Antigravity lead with thoughts, green/amber/red/running dots, native rollup, 2 tasks, and queued messages.
const AGY_LIVE = [
  "────────────────────────────────────────────────────────────",
  "> Run the Act 1 through 5 sweep test",
  "",
  "○ Thought for 13.6s (Checking Arena.cs stack trace)",
  "● Explored 1 file (preflight.md)",
  "● Ran (cargo build --release) failed",
  "… 14 more actions (7 reads, 3 edits, 4 commands: 1 failed) …",
  "● Edited 1 file (BOARD.md)",
  "○ Running (lx-video record --scenario 1100 --allow-non-win) (ctrl+o to expand)",
  "▸ Thought for 4s, 281 tokens",
  "",
  "  t7bv landed (c17042634d) and lx-video is publishing straight to :8767.",
  "",
  "⣾  2/4 steps · Running command... 14s",
  "  ⎿  ✓ Capture live sessions",
  "     ● Verify AG-style burst collapsing",
  "     ○ Land and deploy live",
  '▸ "also check dark mode" (alt+m to send immediately)',
  "└ Tip: Use /model to switch between available models.",
  "────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────",
  "  ● [16:30:33] lx-video record running",
  "  ● [16:26:08] lx sim release running",
  "────────────────────────────────────────────────────────────",
  "  esc to cancel     accept-edits · Gemini 4 Neon · xhigh · 2 task(s)",
].join("\n");

const OPENCODE_SAMPLE = [
  "╭──────────────────────────────────────────────╮",
  "│ > Refactor coupon rounding to integer cents  │",
  "│ ▸ Read src/cart/coupons.ts                   │",
  "│ - return price * discount;                   │",
  "│ + return Math.round(price * discount);       │",
  "│ Coupons now round cleanly to the cent.       │",
  "╰──────────────────────────────────────────────╯",
  "OpenCode v0.4.2 · ctrl+p commands · tab switch agent · esc interrupt",
].join("\n");

function flattenBlocks(blocks: readonly TranscriptBlock[]): string {
  return blocks
    .map((b) => {
      switch (b.kind) {
        case "prompt":
        case "text":
          return b.text;
        case "hc":
          return `${b.fromName} ${b.body}`;
        case "burst":
          return b.items.map((it) => it.label).join("\n");
        case "approval":
          return b.prompt;
        case "list":
          return b.items.map((it) => it.text).join("\n");
        case "table":
          return b.rows.map((r) => r.join(" | ")).join("\n");
        case "code":
          return b.lines.join("\n");
        default: {
          const _exhaustive: never = b;
          return _exhaustive;
        }
      }
    })
    .join("\n");
}

describe("stripAnsi", () => {
  test("removes CSI/OSC escapes and resolves bare carriage returns", () => {
    const raw = "\x1b[36m●\x1b[0m Hello \x1b]0;title\x07world\r\nspin1\rDone!";
    expect(stripAnsi(raw)).toBe("● Hello world\nDone!");
  });
});

describe("tokenizeProseEntities", () => {
  test("highlights real entities (12-char SHAs, land #N, main, deploy_id: 12, terminal IDs, hosts, ports, flags) without over-coloring English", () => {
    const tokens = tokenizeProseEntities(
      "Noted — land #34 (30b79abc08d4) and its follow-up #35 (2f080980) are already pulled on main and deployed live (deploy_id: 12, active). Passed 5/5 on Strand/Coast (+99.6s/ep). That test then time ran on t7bv and mini2 with --allow-non-win to :8767.",
    );
    const entities = tokens.filter((t) => t.kind === "entity").map((t) => t.text);
    expect(entities).toEqual([
      "land #34",
      "30b79abc08d4",
      "#35",
      "2f080980",
      "main",
      "deploy_id: 12",
      "t7bv",
      "mini2",
      "--allow-non-win",
      ":8767",
    ]);
    expect(entities).not.toContain("follow-up");
    expect(entities).not.toContain("5/5");
    expect(entities).not.toContain("Strand/Coast");
    expect(entities).not.toContain("that");
    expect(entities).not.toContain("test");
  });
});

describe("CodexTranscriptAdapter (AG-style)", () => {
  test("shields code & markdown diffs, parses multi-line fleet-signal wakes, rolls middle burst, and compacts bgCount into 1-line liveStatus", () => {
    const parsed = CodexTranscriptAdapter.parse(CODEX_DIFF_STORM);
    expect(parsed.adapter).toBe("codex");
    expect(parsed.liveProgress?.bgCount).toBe(2);
    expect(parsed.liveProgress?.phase).toBe("waiting");
    expect(parsed.liveProgress?.elapsed).toBe("24m 58s");
    expect(parsed.liveStatus).toBe("[2] Waiting · 24m 58s");

    // Zero prose leaked from markdown diff lines (`1 -# Twin replay`)
    expect(parsed.blocks.filter((b) => b.kind === "text")).toHaveLength(0);
    expect(parsed.blocks).toHaveLength(1);
    const burst = parsed.blocks[0]!;
    expect(burst.kind).toBe("burst");
    if (burst.kind === "burst") {
      expect(burst.items.some((it) => it.kind === "rollup" && it.hiddenItems.length > 0)).toBe(true);
      expect(burst.items.some((it) => it.kind === "signal" && it.tone === "red" && it.meta === "stalled")).toBe(true);
      const mdEdit = burst.items.find((it) => it.kind === "edit" && it.label.includes("viewer.md"));
      expect(mdEdit?.kind).toBe("edit");
      if (mdEdit?.kind === "edit") {
        expect(mdEdit.meta).toBe("+12 -10");
        expect(mdEdit.diffLines.length).toBeGreaterThanOrEqual(3);
      }
      expect(burst.items.some((it) => it.kind === "running")).toBe(true);
    }

    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("weekly limit");
    expect(flat).not.toContain("Ask Codex");
    expect(flat).not.toContain("only its screen");
    expect(flat).not.toContain("Show details");
  });

  test("keeps all multi-turn prose unfolded, parses <hc> cleanly, flags Blocked by hook red, and keeps wait exit 3 amber", () => {
    const parsed = CodexTranscriptAdapter.parse(CODEX_HOOK_AND_PROSE);
    expect(parsed.liveStatus).toBe("[1] Working · 41m 18s");
    expect(parsed.liveProgress?.bgCount).toBe(1);

    const prose = parsed.blocks.filter((b) => b.kind === "text");
    expect(prose).toHaveLength(2);
    expect(prose[0]!.kind === "text" && prose[0]!.text).toContain("kit passed re-review");
    expect(prose[1]!.kind === "text" && prose[1]!.text).toContain("development packet is sealed");

    const hcs = parsed.blocks.filter((b) => b.kind === "hc");
    expect(hcs).toHaveLength(2);

    const allBurstItems = parsed.blocks.flatMap((b) => (b.kind === "burst" ? b.items : []));
    const waitCmd = allBurstItems.find((it) => it.kind === "cmd" && it.label.includes("agent-tool wait --timeout 240"));
    expect(waitCmd?.kind === "cmd" && waitCmd.tone).toBe("amber");

    const hookItem = allBurstItems.find((it) => it.kind === "cmd" && it.meta === "blocked");
    expect(hookItem?.kind === "cmd" && hookItem.tone).toBe("red");
    expect(parsed.needsAttention).toContain("Blocked by hook");
  });
});

describe("ClaudeTranscriptAdapter (AG-style)", () => {
  test("keeps prose & bullets unfolded, parses box tables into table blocks, shields Update() diffs, and extracts Puttering spinner", () => {
    const parsed = ClaudeTranscriptAdapter.parse(CLAUDE_LEAD);
    expect(parsed.adapter).toBe("claude-code");
    expect(parsed.liveProgress?.label).toBe("Puttering");
    expect(parsed.liveProgress?.elapsed).toBe("4m 56s");
    expect(parsed.liveProgress?.tokens).toBe("31.9k tok");
    expect(parsed.liveStatus).toBe("Puttering · 4m 56s · 31.9k tok");

    const table = parsed.blocks.find((b) => b.kind === "table");
    expect(table?.kind).toBe("table");
    if (table?.kind === "table") {
      expect(table.rows[0]).toEqual(["Metric", "Count"]);
      expect(table.rows[1]).toEqual(["Changeover", "0"]);
    }

    const editItems = parsed.blocks
      .flatMap((b) => (b.kind === "burst" ? b.items : []))
      .filter((it) => it.kind === "edit");
    expect(editItems.some((e) => e.kind === "edit" && e.label.includes("split.py") && e.diffLines.length === 2)).toBe(true);
    const thoughtItems = parsed.blocks
      .flatMap((b) => (b.kind === "burst" ? b.items : []))
      .filter((it) => it.kind === "thought");
    expect(thoughtItems.some((th) => th.kind === "thought" && th.label === "Worked 22s")).toBe(true);

    // Blank line separates bullet list from trailing paragraph
    const prose = parsed.blocks.filter((b) => b.kind === "text");
    expect(prose.some((p) => p.kind === "text" && p.text.startsWith("Waiting for t7bs"))).toBe(true);

    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("bypass permissions");
    expect(flat).not.toContain("mise upgrade claude");
    expect(flat).not.toContain("Tip: Use /btw");
  });

  test("folds 7-line spawned worker brief, drops ASCII banner, and shields Write() numbered lines", () => {
    const parsed = ClaudeTranscriptAdapter.parse(CLAUDE_WORKER);
    const prompt = parsed.blocks.find((b) => b.kind === "prompt");
    expect(prompt?.kind).toBe("prompt");
    if (prompt?.kind === "prompt") {
      expect(prompt.collapsible).toBe(true);
      expect(prompt.extraLines).toBeGreaterThanOrEqual(4);
    }
    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("Claude Code v2.1");
    expect(flat).not.toContain("# worker-r1 report");
    const edit = parsed.blocks
      .flatMap((b) => (b.kind === "burst" ? b.items : []))
      .find((it) => it.kind === "edit");
    expect(edit?.kind).toBe("edit");
    if (edit?.kind === "edit") {
      expect(edit.op).toBe("Wrote");
      expect(edit.added).toBe(8);
    }
  });
  test("shields live Claude tool descriptions + wrapped ⎿ commands, recaps, composer-box queued <hc>, and Running N commands lines", () => {
    const sample = [
      "● Assign freed Sparks to s5, s9, s4",
      '  ⎿  $ hc send t7d7 "Lead: the Sparks are free. Retry your gated push now." 2>&1 | tail -1;',
      '     hc send t7dc "Lead: spark4 is yours alone for the paired CPU-only NativeAOT builds."',
      "Running 1 shell command…",
      "· Enchanting… (5s · ↓ 451 tokens)",
      "※ recap: Finishing tonight's catalog compaction and deploy; the rebuild is running.",
      "  Next, swap in the new catalog and start Central. (disable recaps in /config)",
      "────────────────────────────────────────────────────────────────",
      '❯ <hc from="t7d7 s5-worker">Acknowledged. Waiting for pre-push check.</hc>',
      "────────────────────────────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on · 2 shells · ↓ to manage",
      "  ● main",
      "  ◯ fork  Waiting for seed deploy in t7aa",
    ].join("\n");
    const parsed = ClaudeTranscriptAdapter.parse(sample);
    // Wrapped tool command, recap, composer box, and fork footer must NOT leak into prose.
    expect(parsed.blocks.filter((b) => b.kind === "text")).toHaveLength(0);
    const burstItems = parsed.blocks.flatMap((b) => (b.kind === "burst" ? b.items : []));
    const tool = burstItems.find((it) => it.kind === "cmd" && it.label.includes("Assign freed Sparks"));
    expect(tool?.kind).toBe("cmd");
    if (tool?.kind === "cmd") {
      expect(tool.detail).toContain("hc send t7d7");
      expect(tool.detail).toContain("hc send t7dc");
    }
    expect(parsed.liveProgress?.label).toBe("Enchanting");
    // 2 shells + 1 fork = 3 background tasks
    expect(parsed.liveProgress?.bgCount).toBe(3);
    expect(parsed.queued).toHaveLength(1);
    expect(parsed.queued[0]?.source).toBe("worker");
    expect(parsed.queued[0]?.text).toContain("Acknowledged");
  });
});

describe("Codex & Antigravity real-terminal chrome hygiene", () => {
  test("shields 20+ line Codex [fleet-signal] tracebacks, keeps indented Codex bullets as lists, and strips New activity footer", () => {
    const sample = [
      '› [fleet-signal] {"kind":"event-wake","event_id":"w-9","summary":"watch w-9 (job:s3-probe-legacy) ->',
      "  failed: .FF.FE",
      "  ======================================================================",
      "  ERROR: test_build_rebuilds_when_the_client_changes",
      "  Traceback (most recent call last):",
      '    File "/home/example/tests/test_lx_sim.py", line 598, in test_build',
      "      cached = lx_sim.build(None, fetch=False)",
      '    File "/home/example/scripts/lx_sim.py", line 1863, in build',
      "      raise SimError(cached)",
      "  ----------------------------------------------------------------------",
      "  FAIL: test_native_export_and_cache",
      "  AssertionError: 1 != 0 : SIM_BUILD_FAIL lx_strand_probe unavailable",
      '  Ran 5 tests in 0.391s FAILED"}',
      "",
      "• Pushed c67888b on feat/s2b-bundle-profile.",
      "  • Required terminal or full metadata profiles.",
      "  • Enforced matching profiles.",
      "• Understood. I’ll stay idle until you message me.",
      "  Worked for 3s • 8:46 PM",
      "  ⚠ Heads up, you have less than 10% of your weekly limit left. Run /status for a breakdown.",
      "  New activity · ↓ Back to bottom · esc",
      "› Ask Codex to do anything",
      "  New activity · enter/esc latest · ? shortcuts",
    ].join("\n");
    const parsed = CodexTranscriptAdapter.parse(sample);
    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("SIM_BUILD_FAIL");
    expect(flat).not.toContain("New activity");
    expect(flat).not.toContain("weekly limit");
    expect(flat).not.toContain("Traceback");
    const sig = parsed.blocks
      .flatMap((b) => (b.kind === "burst" ? b.items : []))
      .find((it) => it.kind === "signal");
    expect(sig?.kind === "signal" && sig.tone === "red").toBe(true);
    const list = parsed.blocks.find((b) => b.kind === "list");
    expect(list?.kind).toBe("list");
    if (list?.kind === "list") {
      expect(list.items).toHaveLength(2);
    }
  });

  test("strips Antigravity startup ASCII banner, Accept-edits composer placeholder, and resume footer", () => {
    const sample = [
      "demo-app main ❯ antigravity",
      "      ▄▀▀▄        Antigravity CLI 1.5.30",
      "     ▀▀▀▀▀▀       dev@example.com (Google AI Ultra)",
      "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (XHigh)",
      "   ▄▀▀    ▀▀▄     ~/Work/demo",
      "  ▄▀▀      ▀▀▄",
      "────────────────────────────────────────────────────────────",
      "> Check live stability",
      "All gates pass cleanly.",
      "────────────────────────────────────────────────────────────",
      "> Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
      "────────────────────────────────────────────────────────────",
      "Resume with -c (or command below):",
      "agy --conversation=2a72cb68-a9c2-4d75-a3aa-f08100be1325",
      "? for shortcuts          accept-edits · Gemini 4 Neon · xhigh",
    ].join("\n");
    const parsed = AgyTranscriptAdapter.parse(sample);
    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("Antigravity CLI");
    expect(flat).not.toContain("Accept-edits mode");
    expect(flat).not.toContain("agy --conversation");
    expect(flat).not.toContain("demo-app main");
    expect(parsed.blocks.filter((b) => b.kind === "prompt")).toHaveLength(1);
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text === "All gates pass cleanly.")).toBe(true);
  });
});

describe("AgyTranscriptAdapter (AG-style)", () => {
  test("preserves open prose, semantic dots, native rollup, live steps, 2 background tasks pill, and queued messages", () => {
    const parsed = AgyTranscriptAdapter.parse(AGY_LIVE);
    expect(parsed.adapter).toBe("antigravity");
    expect(parsed.liveProgress?.bgCount).toBe(2);
    expect(parsed.liveProgress?.steps).toHaveLength(3);
    expect(parsed.liveProgress?.steps[0]?.kind).toBe("ok");
    expect(parsed.liveProgress?.steps[1]?.kind).toBe("now");
    expect(parsed.liveProgress?.steps[2]?.kind).toBe("wait");
    expect(parsed.liveStatus).toBe("[2] 2/4 steps · Running command… · 14s");
    expect(parsed.queued).toEqual([{ source: "user", text: "also check dark mode", shortcut: "alt+m" }]);

    const burst = parsed.blocks.find((b) => b.kind === "burst");
    expect(burst?.kind).toBe("burst");
    if (burst?.kind === "burst") {
      expect(burst.items.some((it) => it.kind === "thought")).toBe(true);
      expect(burst.items.some((it) => it.kind === "explore" && it.tone === "green")).toBe(true);
      expect(burst.items.some((it) => it.kind === "cmd" && it.tone === "red")).toBe(true);
      expect(burst.items.some((it) => it.kind === "rollup" && it.hasFail)).toBe(true);
      expect(burst.items.some((it) => it.kind === "running")).toBe(true);
    }

    const flat = flattenBlocks(parsed.blocks);
    expect(flat).not.toContain("accept-edits");
    expect(flat).not.toContain("Tip: Use /model");
    expect(flat).toContain("t7bv landed");
  });

  test("parses <hc from=...> and nested bullet lists cleanly, and gates approval prompts strictly", () => {
    const sample = [
      "> Check live review",
      '<hc from="t79n gd-twin-look">Landed review fixes cleanly. /home/example/.local/share/herdr-lead/gd-twin/reports/gd-twin-look.md</hc>',
      "Summary of remaining items:",
      "- First bullet item with path /home/example/Work/herdr-mobile/web/src/styles.css",
      "  - Nested detail under first item",
      "- Second bullet item",
      "  that wraps onto a continuation line",
      "1. Numbered step one",
      "2. Numbered step two",
      "Do you want to proceed? [y/N]",
    ].join("\n");
    const parsed = AgyTranscriptAdapter.parse(sample);
    const hc = parsed.blocks.find((b) => b.kind === "hc");
    expect(hc).toEqual({
      kind: "hc",
      fromId: "t79n",
      fromName: "gd-twin-look",
      body: "Landed review fixes cleanly.",
      paths: ["/home/example/.local/share/herdr-lead/gd-twin/reports/gd-twin-look.md"],
      tone: "good",
      badge: "done",
    });
    const list = parsed.blocks.find((b) => b.kind === "list");
    expect(list?.kind).toBe("list");
    if (list?.kind === "list") {
      expect(list.items.length).toBe(5);
      expect(list.items[0]?.text).toBe("First bullet item with path ~/Work/herdr-mobile/web/src/styles.css");
      expect(list.items[1]?.depth).toBe(1);
      expect(list.items[2]?.text).toBe("Second bullet item that wraps onto a continuation line");
      expect(list.items[3]?.ordered).toBe(true);
      expect(list.items[4]?.marker).toBe("2.");
    }
    const approval = parsed.blocks.find((b) => b.kind === "approval");
    expect(approval?.kind).toBe("approval");
    expect(parsed.needsAttention).toContain("Approval needed");
  });
});

describe("OpenCodeTranscriptAdapter", () => {
  test("strips box borders, shields loose diffs into green edit item, and preserves prose", () => {
    const parsed = OpenCodeTranscriptAdapter.parse(OPENCODE_SAMPLE);
    expect(parsed.adapter).toBe("opencode");
    expect(parsed.blocks.some((b) => b.kind === "prompt" && b.text.includes("coupon rounding"))).toBe(true);
    const burst = parsed.blocks.find((b) => b.kind === "burst");
    expect(burst?.kind).toBe("burst");
    if (burst?.kind === "burst") {
      expect(burst.items.some((it) => it.kind === "explore" && it.label.includes("coupons.ts"))).toBe(true);
      expect(burst.items.some((it) => it.kind === "edit" && it.diffLines.length === 2)).toBe(true);
    }
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text.includes("round cleanly"))).toBe(true);
    expect(parseTranscript("opencode", OPENCODE_SAMPLE).blocks.length).toBe(parsed.blocks.length);
  });
});

describe("lastSaid Inbox triage", () => {
  test("surfaces Blocked by hook and strips Codex diff/signal noise", () => {
    expect(lastSaid(CODEX_HOOK_AND_PROSE)).toBe("Blocked by hook");
    expect(lastSaid(CODEX_DIFF_STORM)).toBe("");
    expect(lastSaid("• Totals now include tax per line.\n• Working (1m 12s)\n[hc] only its screen: working")).toBe(
      "Totals now include tax per line.",
    );
  });
});

describe("resolveTerminalView & env parsers", () => {
  test("returns resolving before state hydrates, resolves plain shells to tty, and uses setting/override for agents", () => {
    expect(resolveTerminalView(null, "clean", null, false)).toEqual({ kind: "resolving" });
    expect(resolveTerminalView(null, "clean", null, true)).toEqual({ kind: "tty", reason: "non_agent" });
    expect(resolveTerminalView("bash", "clean", "clean")).toEqual({ kind: "tty", reason: "non_agent" });
    expect(resolveTerminalView("codex", "clean", null)).toEqual({ kind: "clean", adapter: "codex" });
    expect(resolveTerminalView("codex", "clean", "tty")).toEqual({ kind: "tty", reason: "session_override" });
    expect(resolveTerminalView("codex", "tty", "clean")).toEqual({ kind: "clean", adapter: "codex" });
  });

  test("parseTerminalViewMode, parseDefaultTerminalView, and parseInboxReportsLimit handle bounds", () => {
    expect(parseTerminalViewMode("clean")).toBe("clean");
    expect(parseTerminalViewMode("  TTY ")).toBe("tty");
    expect(parseTerminalViewMode("raw")).toBeNull();
    expect(parseDefaultTerminalView({})).toEqual({ mode: "clean", warning: null });
    expect(parseDefaultTerminalView({ HM_DEFAULT_TERMINAL_VIEW: "tty" })).toEqual({ mode: "tty", warning: null });
    expect(parseInboxReportsLimit({}).limit).toBe(5);
    expect(parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "99" }).limit).toBe(20);
  });
});
