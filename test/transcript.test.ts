import { describe, expect, test } from "bun:test";
import {
  AgyTranscriptAdapter,
  ClaudeTranscriptAdapter,
  CodexTranscriptAdapter,
  OpenCodeTranscriptAdapter,
  parseTranscript,
  resolveTerminalView,
  stripAnsi,
} from "../shared/transcript.ts";
import {
  parseDefaultTerminalView,
  parseInboxReportsLimit,
  parseTerminalViewMode,
} from "../shared/notifications.ts";

// Real captured t78w Codex output wrapped at 48-col phone width.
const CODEX_T78W_48COL = [
  "› Fix clip coverage and pad pack video",
  "",
  "• Edited scripts/check_ast_grep.py (+1 -1)",
  "    44 -    r\"\\b(?!per_store\\b)\\w*(?:stores?)\"",
  "    44 +    r\"\\b\\w*(?<!per_)(?:stores?)\"",
  "    + Show details",
  "    ▸ Ran 8 commands",
  "",
  "• Verified decoder output and returned 100 frames",
  "  frames over four seconds for each camera.",
  "    ▸ Explored files",
  "",
  "• Edited 2 files (+7 -3)",
  "  └ scripts/check_ast_grep.py (+5 -1)",
  "    93 -    target = \"origin/main\"",
  "    93 +    target = os.environ.get(\"BASE_SHA\")",
  "       ⋮",
  "    + Show details",
  "    ▸ Ran 9 commands",
  "",
  "• Working (5m 48s • esc to",
  "  interrupt)",
  "",
  "⚠ weekly limit: 23% left · resets at 10:37 PM",
  "  on 18 Dec · /status",
  "› Ask Codex to do anything",
  "  GPT-6.3-Astra medium · ~/Work/demo-repo",
  "  ← for agents · ? for shortcuts",
  "  ⚠ 1 warning · f2 to view",
  "[hc] only its screen: it is working",
].join("\n");

// Real captured t78r Claude Code output with Unicode box table, status, and footer.
const CLAUDE_T78R = [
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
  "✻ Cooked for 22s · done 2:55 PM",
  "✽ Writing tests… (14s)",
  "Update available! Run: mise upgrade claude",
  "────────────────────────────────────────────────────────────────",
  "❯",
  "────────────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
].join("\n");

// Real captured t73y Antigravity (AGY) output with rules, thoughts, tools, spinner, and footer.
const AGY_T73Y = [
  "────────────────────────────────────────────────────────────",
  "> Run the Act 1 through 5 sweep test",
  "",
  "○ Thought for 13.6s (Checking Arena.cs stack trace)",
  "● Explored 1 file (w60-ops-lx-bc-preflight-and-harvest-cli.md)",
  "● Ran 2 commands (ctrl+o to expand)",
  "● Edited 1 file (BOARD.md)",
  "",
  "  The harvest CLI landed cleanly and passed all 39 checks.",
  "",
  "⣟  Expanding safety rules across core directories... 14s",
  "└ Tip: Use /model to switch between available models.",
  "────────────────────────────────────────────────────────────",
  ">",
  "────────────────────────────────────────────────────────────",
  "  ● [13:59:27] 1h 15m timer running",
  "────────────────────────────────────────────────────────────",
  "  Press up to edit queued messages    accept-edits · Gemini 4 Neon · xhigh · 1 task(s)",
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

describe("stripAnsi", () => {
  test("removes CSI/OSC escapes and resolves bare carriage returns", () => {
    const raw = "\x1b[36m●\x1b[0m Hello \x1b]0;title\x07world\r\nspin1\rDone!";
    expect(stripAnsi(raw)).toBe("● Hello world\nDone!");
  });
});

describe("CodexTranscriptAdapter", () => {
  test("strips 48-col wrapped footer chrome while preserving prompt, edits, diffs, prose, and liveStatus", () => {
    const parsed = CodexTranscriptAdapter.parse(CODEX_T78W_48COL);
    expect(parsed.adapter).toBe("codex");
    expect(parsed.liveStatus).toContain("Working");
    expect(parsed.liveStatus).toContain("5m 48s");
    expect(parsed.liveStatus).not.toContain("esc to interrupt");

    const allText = parsed.blocks
      .map((b) =>
        b.kind === "code" ? b.lines.join("\n")
        : b.kind === "tool" ? `${b.summary} ${b.detail ?? ""}`
        : b.kind === "list" ? b.items.map((it) => it.text).join("\n")
        : b.kind === "hc" ? `${b.fromName} ${b.body}`
        : b.text)
      .join("\n");
    expect(allText).not.toContain("weekly limit");
    expect(allText).not.toContain("Ask Codex to do anything");
    expect(allText).not.toContain("GPT-6.3");
    expect(allText).not.toContain("for shortcuts");
    expect(allText).not.toContain("f2 to view");
    expect(allText).not.toContain("Show details");

    expect(parsed.blocks.some((b) => b.kind === "prompt" && b.text.includes("Fix clip coverage"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary.includes("Edited scripts/check_ast_grep.py"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary.includes("Ran 8 commands"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "code" && b.lines.some((l) => l.includes("per_")))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text.includes("Verified decoder output"))).toBe(true);
  });
});

describe("ClaudeTranscriptAdapter", () => {
  test("strips composer rules and permission footer, cleans Unicode tables, and extracts liveStatus", () => {
    const parsed = ClaudeTranscriptAdapter.parse(CLAUDE_T78R);
    expect(parsed.adapter).toBe("claude-code");
    expect(parsed.liveStatus).toBe("Writing tests… (14s)");

    const allText = parsed.blocks
      .map((b) =>
        b.kind === "code" ? b.lines.join("\n")
        : b.kind === "tool" ? `${b.summary} ${b.detail ?? ""}`
        : b.kind === "list" ? b.items.map((it) => it.text).join("\n")
        : b.kind === "hc" ? `${b.fromName} ${b.body}`
        : b.text)
      .join("\n");
    expect(allText).not.toContain("bypass permissions");
    expect(allText).not.toContain("mise upgrade claude");
    expect(allText).not.toContain("────");
    expect(allText).not.toContain("┌");

    expect(parsed.blocks.some((b) => b.kind === "prompt" && b.text.includes("Review the split fix"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary.includes("Update(src/split.py)") && b.detail?.includes("Added 14 lines"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text === "Changeover · 0")).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "code" && b.lines.some((l) => l.includes("verify_all_pairs")))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "status" && !b.working && b.text.includes("Cooked for 22s"))).toBe(true);
  });
});

describe("AgyTranscriptAdapter", () => {
  test("strips rules, timer, tip, and accept-edits footer while keeping thoughts, tools, and spinner status", () => {
    const parsed = AgyTranscriptAdapter.parse(AGY_T73Y);
    expect(parsed.adapter).toBe("antigravity");
    expect(parsed.liveStatus).toContain("Expanding safety rules");

    const allText = parsed.blocks
      .map((b) =>
        b.kind === "code" ? b.lines.join("\n")
        : b.kind === "tool" ? `${b.summary} ${b.detail ?? ""}`
        : b.kind === "list" ? b.items.map((it) => it.text).join("\n")
        : b.kind === "hc" ? `${b.fromName} ${b.body}`
        : b.text)
      .join("\n");
    expect(allText).not.toContain("accept-edits");
    expect(allText).not.toContain("Press up to edit");
    expect(allText).not.toContain("Tip: Use /model");
    expect(allText).not.toContain("timer running");
    expect(allText).not.toContain("────");

    expect(parsed.blocks.some((b) => b.kind === "prompt" && b.text.includes("Act 1 through 5"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary.includes("Thought for 13.6s"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary === "Ran 2 commands")).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text.includes("passed all 39 checks"))).toBe(true);
  });

  test("parses <hc from=...> inter-agent messages and nested bullet lists cleanly without smashing lines", () => {
    const sample = [
      "> Check live review",
      '<hc from="t79n gd-twin-look">Landed review fixes cleanly. /home/example/.local/share/herdr-lead/gd-twin/reports/gd-twin-look.md</hc>',
      "Summary of remaining items:",
      "- First bullet item with a long path /home/example/Work/herdr-mobile/web/src/styles.css",
      "  - Nested detail under first item",
      "- Second bullet item",
      "  that wraps onto a continuation line",
      "1. Numbered step one",
      "2. Numbered step two",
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
    });
    const list = parsed.blocks.find((b) => b.kind === "list");
    expect(list?.kind).toBe("list");
    if (list?.kind === "list") {
      expect(list.items.length).toBe(5);
      expect(list.items[0]).toEqual({
        text: "First bullet item with a long path /home/example/Work/herdr-mobile/web/src/styles.css",
        depth: 0,
        ordered: false,
      });
      expect(list.items[1]).toEqual({ text: "Nested detail under first item", depth: 1, ordered: false });
      expect(list.items[2]).toEqual({ text: "Second bullet item that wraps onto a continuation line", depth: 0, ordered: false });
      expect(list.items[3]).toEqual({ text: "Numbered step one", depth: 0, ordered: true });
      expect(list.items[4]).toEqual({ text: "Numbered step two", depth: 0, ordered: true });
    }
  });
});

describe("OpenCodeTranscriptAdapter", () => {
  test("strips box borders and footer chrome into clean blocks", () => {
    const parsed = OpenCodeTranscriptAdapter.parse(OPENCODE_SAMPLE);
    expect(parsed.adapter).toBe("opencode");
    expect(parsed.blocks.some((b) => b.kind === "prompt" && b.text.includes("coupon rounding"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "tool" && b.summary.includes("Read src/cart/coupons.ts"))).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "code" && b.lines.length === 2)).toBe(true);
    expect(parsed.blocks.some((b) => b.kind === "text" && b.text.includes("round cleanly"))).toBe(true);
    expect(parseTranscript("opencode", OPENCODE_SAMPLE).blocks.length).toBe(parsed.blocks.length);
  });
});

describe("resolveTerminalView", () => {
  test("always resolves plain shells and non-agent programs to tty regardless of setting or override", () => {
    expect(resolveTerminalView(null, "clean", null)).toEqual({ kind: "tty", reason: "non_agent" });
    expect(resolveTerminalView("bash", "clean", "clean")).toEqual({ kind: "tty", reason: "non_agent" });
    expect(resolveTerminalView("vim", "clean", "clean")).toEqual({ kind: "tty", reason: "non_agent" });
    expect(resolveTerminalView("htop", "clean", null)).toEqual({ kind: "tty", reason: "non_agent" });
  });

  test("uses default setting for recognized agents and lets session override win", () => {
    expect(resolveTerminalView("codex", "clean", null)).toEqual({ kind: "clean", adapter: "codex" });
    expect(resolveTerminalView("claude-code", "clean", null)).toEqual({ kind: "clean", adapter: "claude-code" });
    expect(resolveTerminalView("antigravity", "clean", null)).toEqual({ kind: "clean", adapter: "antigravity" });
    expect(resolveTerminalView("opencode", "clean", null)).toEqual({ kind: "clean", adapter: "opencode" });

    expect(resolveTerminalView("codex", "tty", null)).toEqual({ kind: "tty", reason: "user_setting" });
    expect(resolveTerminalView("codex", "clean", "tty")).toEqual({ kind: "tty", reason: "session_override" });
    expect(resolveTerminalView("codex", "tty", "clean")).toEqual({ kind: "clean", adapter: "codex" });
  });
});

describe("terminalView & inboxReportsLimit env parsers", () => {
  test("parseTerminalViewMode and parseDefaultTerminalView handle defaults and invalid inputs", () => {
    expect(parseTerminalViewMode("clean")).toBe("clean");
    expect(parseTerminalViewMode("  TTY ")).toBe("tty");
    expect(parseTerminalViewMode("raw")).toBeNull();

    expect(parseDefaultTerminalView({})).toEqual({ mode: "clean", warning: null });
    expect(parseDefaultTerminalView({ HM_DEFAULT_TERMINAL_VIEW: "tty" })).toEqual({ mode: "tty", warning: null });
    const bad = parseDefaultTerminalView({ HM_DEFAULT_TERMINAL_VIEW: "xterm" });
    expect(bad.mode).toBe("clean");
    expect(bad.warning).toContain("HM_DEFAULT_TERMINAL_VIEW");
  });

  test("parseInboxReportsLimit clamps to 0..20 and warns on non-integers", () => {
    expect(parseInboxReportsLimit({})).toEqual({ limit: 5, warning: null });
    expect(parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "0" })).toEqual({ limit: 0, warning: null });
    expect(parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "8" })).toEqual({ limit: 8, warning: null });
    expect(parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "99" })).toEqual({ limit: 20, warning: null });
    expect(parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "-4" })).toEqual({ limit: 0, warning: null });
    const bad = parseInboxReportsLimit({ HM_INBOX_REPORTS_LIMIT: "five" });
    expect(bad.limit).toBe(5);
    expect(bad.warning).toContain("HM_INBOX_REPORTS_LIMIT");
  });
});
