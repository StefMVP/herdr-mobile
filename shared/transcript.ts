// Pure, zero-DOM Ports & Adapters for the AG-Style Combined Clean Reader.
// Parses real Codex, Claude Code, Antigravity, and OpenCode PTY scrollback into explicit typed states:
// - Chronological open narrative (never folds assistant prose replies behind Turn N)
// - Semantic dot-coded action bursts between prose replies (dim thought, green edit/explore, amber cmd, red fail/hook, hollow running)
// - AG middle-rollup rule: > 4 items keeps first 2 + expandable `… N more actions (...) …` + red failures + last 2
// - DiffShield: hides Codex Edited/Added/Deleted and Claude Write/Update/Edit diffs behind expandable green `● Edited ... (+A -R)` rows
// - Multi-line [fleet-signal] JSON and <hc from="..."> inter-agent notes
// - Collapsible genuinely tall prompts (>= 6 lines or > 520 chars; normal user messages stay open)
// - Strictly-gated inline approval prompts (only when explicitly waiting on interactive confirmation)
// - Strict 1-line LiveProgress with colored bgCount badge + live Antigravity step checklist
// - Quiet inline QueuedEntry list + pure inline entity tokenizer for prose scannability
import {
  detectAgentAdapter,
  resolveTerminalView,
  type AgentAdapterId,
  type ResolvedTerminalView,
} from "./terminal-view.ts";
import { compactDisplayText, consumeHcMessage, type HcMessage } from "./hc-message.ts";

export { detectAgentAdapter, resolveTerminalView, type AgentAdapterId, type ResolvedTerminalView };
export type { HcMessage };

export type ListItem = {
  text: string;
  depth: 0 | 1 | 2;
  ordered: boolean;
  marker: string;
};

export type LiveStep = {
  readonly kind: "ok" | "now" | "wait";
  readonly text: string;
};

export type LiveProgress = {
  readonly phase: "working" | "waiting" | "blocked";
  readonly label: string;
  readonly elapsed: string | null;
  readonly bgCount: number;
  readonly tokens: string | null;
  readonly steps: readonly LiveStep[];
};

export type QueuedEntry = {
  readonly source: "user" | "worker";
  readonly text: string;
  readonly shortcut: string | null;
};

export type EditOp = "Edited" | "Added" | "Deleted" | "Wrote";

export type ActionItem =
  | { kind: "thought"; glyph: "○" | "▸"; label: string }
  | {
      kind: "edit";
      tone: "green" | "red";
      op: EditOp;
      files: string[];
      added: number;
      removed: number;
      label: string;
      meta: string;
      diffLines: string[];
    }
  | { kind: "explore"; tone: "green" | "red"; label: string; meta?: string }
  | { kind: "cmd"; tone: "amber" | "red"; label: string; meta?: string; detail?: string }
  | { kind: "signal"; tone: "dim" | "red"; label: string; meta?: string; count: number }
  | { kind: "running"; label: string }
  | { kind: "rollup"; label: string; hasFail: boolean; hiddenItems: ActionItem[] };

export type TranscriptBlock =
  | { kind: "prompt"; text: string; preview: string; extraLines: number; collapsible: boolean }
  | HcMessage
  | { kind: "burst"; id: string; items: ActionItem[] }
  | { kind: "approval"; prompt: string; allowKey: string }
  | { kind: "list"; items: ListItem[] }
  | { kind: "table"; rows: string[][] }
  | { kind: "code"; lines: string[] }
  | { kind: "text"; text: string };

export type ParsedTranscript = {
  readonly adapter: AgentAdapterId;
  readonly blocks: TranscriptBlock[];
  readonly liveProgress: LiveProgress | null;
  readonly liveStatus: string | null;
  readonly queued: QueuedEntry[];
  readonly needsAttention: string | null;
};

export type ProseToken =
  | { kind: "plain"; text: string }
  | { kind: "link"; text: string; href: string }
  | { kind: "entity"; text: string }
  | { kind: "warn"; text: string };

export interface AgentTranscriptAdapter {
  readonly id: AgentAdapterId;
  matches(app: string | null, raw: string): boolean;
  parse(raw: string): ParsedTranscript;
}

const ANSI_OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC = /\x1b[@-Z\\-_]/g;

/** Strip ANSI CSI/OSC/ESC sequences and normalize line endings without touching printable text. */
export function stripAnsi(raw: string): string {
  const cleaned = raw
    .replace(ANSI_OSC, "")
    .replace(ANSI_CSI, "")
    .replace(ANSI_ESC, "")
    .replace(/\r\n/g, "\n");
  return cleaned
    .split("\n")
    .map((line) => (line.includes("\r") ? line.slice(line.lastIndexOf("\r") + 1) : line))
    .join("\n");
}

const RULE_ONLY = /^[\s─━═╌╍┄┅┈┉\-_=~•·┌┐└┘├┤┬┴┼╭╮╰╯┃│▀▄█░▒▓]+$/;
const CLAUDE_BANNER = /^[▐▝▜█▛▀\s]+(?:Claude Code|Opus|Sonnet|Haiku|~\/|\/)/;
const AGY_BANNER = /^(?:▄▀▀▄|▀▀▀▀▀▀|▀▀▀▀▀▀▀▀|▄▀▀\s+▀▀▄)\s+(?:Antigravity CLI|Gemini\s|Claude\s|~\/|\/|\S+@\S+)/;
const AGY_COMPOSER_HINT = /^>\s+(?:Accept-edits|Plan|Auto|Safe)\s+mode:/i;
const NUMBERED_DIFF = /^\s*\d+\s+[+-]/;
const NUMBERED_LINE = /^\s*\d+\s+\S/;
const PLUS_DIFF = /^\s*(?:\d+\s+)?\+(?:\s|\S|$)/;
const BRAILLE_SPIN = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+(.+)$/;
const UNORDERED_BULLET = /^(\s*)(?:[-*◦▪]|[•●](?=\s))\s+(.+)$/;
const ORDERED_BULLET = /^(\s*)(\d+)[.)]\s+(.+)$/;
const FLEET_SIGNAL_OPEN = /^(?:[›>❯]\s*)?\[fleet-signal\]\s*\{/;
const APPROVAL_PROMPT_RE = /^(?:Allow\s+(?:once|this|command|tool)|Do you want to (?:proceed|run|allow)|Approve\s+command|Proceed\?\s*\([yY]\/[nN]\)|.*\[y\/N\]|.*\[Y\/n\])/i;

// Matches technical entities inside plain English prose for AG-style visual scannability.
const PROSE_ENTITY_RE = new RegExp(
  [
    "https?:\\/\\/[^\\s<)]+",
    "`[^`]+`",
    "(?:~|\\/(?:tmp|mnt|home|Users|var|etc|usr|opt|inbox|settings|reports|t))\\/[\\w./:+-]*",
    "\\/(?:inbox|settings|reports)\\b",
    "\\b(?:origin|upstream|feat|fix|chore|docs|refactor|perf|scripts|src|crates|shared|mods|web|test|tests|server|layouts|reports|local-reports|herdr-mobile|herdr-mods|apps|packages|cmd|internal|pkg|lib|rust|bin)\\/[a-zA-Z0-9_./-]+\\b",
    "\\b[a-zA-Z][a-zA-Z0-9_.-]*\\/[a-zA-Z0-9_.-]+\\/[a-zA-Z0-9_./-]+\\b",
    "\\b[a-zA-Z][a-zA-Z0-9_.-]*\\/[a-zA-Z0-9_.-]+\\.(?:rs|ts|tsx|js|mjs|py|md|csv|json|bin|html|toml|css|sh|yml|yaml|txt)\\b",
    "(?:^|(?<=[\\s(\\[,]))--[a-z][a-z0-9-]+(?:=[^\\s,);]+)?",
    ":\\d{4,5}\\b",
    "\\b(?:ACCEPT|REJECT|PASS|FAIL)\\b",
    "\\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\\b",
    "\\b(?:land|PR|deploy)\\s+#\\d+\\b",
    "#[0-9]{1,5}\\b",
    "\\bt(?=[0-9a-z]*\\d)[0-9a-z]{3}\\b(?=[^a-zA-Z0-9_-]|$)",
    "\\b(?:mini[12]|spark[1-4](?:\\.\\.4)?)\\b",
    "\\b(?=[0-9a-f]*\\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,12}…?(?=[\\s,).:\\]]|$)",
    "\\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\\b(?:\\s*[:=]+\\s*[\\w./-]+)?",
    "\\b[a-z][a-z0-9-]*=[\\w./+-]+\\b",
    "(?:^|(?<=[\\s(\\[,]))\\.[a-z][a-z0-9_-]{2,}\\b",
    "\\b[\\w-]+\\.(?:rs|ts|tsx|js|mjs|py|md|csv|json|bin|html|toml|css|sh)\\b",
    "\\b(?:herdr|repo|sim|fleet|land|agent|clean|sidebar|toast|folio|space|design|test|file|actions)-[a-z0-9-]+\\b",
    "\\b[A-Z][a-z]+[A-Z][A-Za-z0-9]*(?:::[A-Za-z0-9_]+)?\\b",
    "(?<=\\b(?:on|into|from|to|pull|pulled on|branch|checkout)\\s+)(?:main|master)\\b",
  ].join("|"),
  "g",
);

/** Splits an action label into its leading AG-style verb ("Ran", "Explored", "Edited", "Running", etc.) and trailing detail. */
export function splitActionVerb(label: string): { verb: string; rest: string } {
  const s = label.trim();
  const m = s.match(
    /^(Blocked by hook|Fleet wakes?|Waited for terminal|(?:\d+\s+tool calls\s*·\s*)?(?:Running|Ran|Explored|Edited|Editing|Wrote|Writing|Added|Deleted|Updated|Read|Reading|Listed|Checked|Checking|Searched|Searching|Bash|Glob|Grep|Task|WebFetch|Fetch))\b(.*)$/i,
  );
  if (!m) return { verb: "", rest: s };
  return { verb: m[1]!.trim(), rest: m[2]! };
}

/** Splits prose into plain text, clickable URLs, and subtle technical entity spans. */
export function tokenizeProseEntities(text: string): ProseToken[] {
  const tokens: ProseToken[] = [];
  let last = 0;
  for (const m of text.matchAll(PROSE_ENTITY_RE)) {
    const idx = m.index ?? 0;
    if (idx > last) tokens.push({ kind: "plain", text: text.slice(last, idx) });
    const raw = m[0];
    if (/^https?:\/\//.test(raw)) {
      const cleanHref = raw.replace(/[.,;:)\]]+$/, "");
      const trail = raw.slice(cleanHref.length);
      tokens.push({ kind: "link", text: cleanHref, href: cleanHref });
      if (trail) tokens.push({ kind: "plain", text: trail });
    } else if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push({ kind: "entity", text: raw.slice(1, -1) });
    } else if (raw === "REJECT") {
      tokens.push({ kind: "warn", text: raw });
    } else {
      tokens.push({ kind: "entity", text: raw });
    }
    last = idx + raw.length;
  }
  if (last < text.length) tokens.push({ kind: "plain", text: text.slice(last) });
  return tokens;
}

function baseName(p: string): string {
  const clean = p.replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function isRuleLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  return t.length >= 3 && RULE_ONLY.test(t);
}

function isUniversalChrome(line: string, app: AgentAdapterId): boolean {
  const t = line.trim();
  if (!t) return true;
  if (isRuleLine(line)) return true;
  if (/^\[hc\]\s+only its screen:/i.test(t)) return true;
  if (/^\+\s*Show details$/i.test(t) || t === "⋮") return true;
  if (/^[⎿└]\s*Tip:/i.test(t)) return true;
  if (/^Update available!\s*Run:/i.test(t)) return true;
  if (/^0%\s+until auto-compact/i.test(t)) return true;
  if (/^⏵⏵\s*bypass permissions/i.test(t) || /shift\+tab to cycle/i.test(t)) return true;
  if (/^\(esc to interrupt\)$/i.test(t) || /^esc to cancel\b/i.test(t)) return true;
  if (t === "❯" || t === ">" || t === "›") return true;
  if (CLAUDE_BANNER.test(t) || AGY_BANNER.test(t) || AGY_COMPOSER_HINT.test(t)) return true;
  if (/^Resume with -c \(or command below\):$/i.test(t) || /^agy\s+--conversation=/i.test(t)) return true;
  if (/^New activity\s*·\s*(?:↓\s*Back to bottom|enter\/esc latest)/i.test(t)) return true;
  if (
    /^⚠\s*(?:Heads up,.*weekly limit|weekly limit)/i.test(t) ||
    /^⚠\s*\d+\s+warning/i.test(t) ||
    /^[›>❯]\s*(?:Ask Codex to do anything|Press up to edit queued messages)$/i.test(t) ||
    /^Press up to edit queued messages/i.test(t) ||
    /^←\s*for agents\b/i.test(t) ||
    /^\?\s*for shortcuts\b/i.test(t) ||
    /^GPT-[\w.-]+.*(?:·\s*~\/|medium|high|low)/i.test(t) ||
    /^resets at\s+\d/i.test(t) ||
    /^\/\s*status$/i.test(t) ||
    /f2 to view$/i.test(t)
  ) {
    return true;
  }
  if (app === "antigravity" && (/accept-edits\s*·/i.test(t) || /❯\s*(?:antigravity|agy)\s*$/i.test(t))) return true;
  if (app === "opencode" && (/ctrl\+p\s+commands/i.test(t) || /tab\s+switch agent/i.test(t) || /^opencode\s+v?\d/i.test(t))) {
    return true;
  }
  return false;
}

export function formatLiveStatus(live: LiveProgress | null): string | null {
  if (!live) return null;
  const parts = [live.label];
  if (live.elapsed) parts.push(live.elapsed);
  if (live.tokens) parts.push(live.tokens);
  const body = parts.join(" · ");
  return live.bgCount > 0 ? `[${live.bgCount}] ${body}` : body;
}

function parseCodexLive(lines: readonly string[], startIdx: number): { live: LiveProgress; endIdx: number } | null {
  const t = lines[startIdx]!.trim();
  const m = t.match(/^[•●]\s*(Working|Waiting(?:\s+for\s+background\s+terminal)?|Compacting\s+context)\b(.*)$/i);
  if (!m) return null;
  let combined = `${m[1]}${m[2] ?? ""}`;
  let endIdx = startIdx;
  if (!combined.includes(")") && endIdx + 1 < lines.length) {
    const next = lines[endIdx + 1]!.trim();
    if (next && /interrupt|esc|\)|background terminal/i.test(next)) {
      combined = `${combined} ${next}`;
      endIdx++;
    }
  }
  // Absorb live Codex subline (`└ fleet job run...` or `└ Making room to continue.`)
  if (endIdx + 1 < lines.length && /^└\s+/.test(lines[endIdx + 1]!.trim())) {
    endIdx++;
  }
  const bgMatch = combined.match(/(\d+)\s+background\s+terminals?\s+running/i);
  const bgCount = bgMatch ? Number(bgMatch[1]) : 0;
  const durMatch = combined.match(/\(([^)]+)\)/);
  const rawDur = durMatch ? durMatch[1]!.replace(/[•·]?\s*esc to interrupt/gi, "").trim() : null;
  const elapsed = rawDur && /\d/.test(rawDur) ? rawDur : null;
  const rawVerb = m[1]!.toLowerCase();
  const isWaiting = rawVerb.startsWith("waiting");
  const label = isWaiting ? "Waiting" : rawVerb.startsWith("compacting") ? "Compacting context" : "Working";
  return {
    live: {
      phase: isWaiting ? "waiting" : "working",
      label,
      elapsed,
      bgCount,
      tokens: null,
      steps: [],
    },
    endIdx,
  };
}

function parseAgyOrBrailleLive(lines: readonly string[], startIdx: number): { live: LiveProgress; endIdx: number } | null {
  const t = lines[startIdx]!.trim();
  const m = t.match(BRAILLE_SPIN);
  if (!m) return null;
  const body = m[1]!.trim();
  const stepsMatch = body.match(/^(\d+\/\d+\s+steps\s*·\s*.+?)(?:\s+(\d+[smh](?:\s+\d+s)?))?$/);
  if (stepsMatch) {
    const steps: LiveStep[] = [];
    let j = startIdx + 1;
    while (j < lines.length) {
      const s = lines[j]!.trim().replace(/^[⎿└├]\s*/, "");
      if (/^[✓✔●○]\s+/.test(s)) {
        const kind: LiveStep["kind"] = s.startsWith("✓") || s.startsWith("✔") ? "ok" : s.startsWith("●") ? "now" : "wait";
        steps.push({ kind, text: compactDisplayText(s.replace(/^[✓✔●○]\s+/, "").trim()) });
        j++;
        continue;
      }
      break;
    }
    return {
      live: {
        phase: "working",
        label: stepsMatch[1]!.trim().replace(/\.\.\.$/, "…"),
        elapsed: stepsMatch[2]?.trim() ?? null,
        bgCount: 0,
        tokens: null,
        steps,
      },
      endIdx: j - 1,
    };
  }
  const durMatch = body.match(/^(.+?)\s+(\d+[smh](?:\s+\d+s)?)$/);
  const rawLabel = (durMatch ? durMatch[1]! : body).trim().replace(/\.\.\.$/, "…");
  const label = rawLabel.length > 56 ? `${rawLabel.slice(0, 55)}…` : rawLabel;
  return {
    live: {
      phase: "working",
      label,
      elapsed: durMatch ? durMatch[2]!.trim() : null,
      bgCount: 0,
      tokens: null,
      steps: [],
    },
    endIdx: startIdx,
  };
}

function parseClaudeLive(t: string): LiveProgress | null {
  const m = t.match(/^[·✢✳✶✻✽]\s+([A-Z][A-Za-z0-9 -]{1,30}?)[….]+\s*(?:\(([^)]+)\))?$/);
  if (!m) return null;
  const label = m[1]!.trim();
  const meta = (m[2] ?? "").replace(/[•·]?\s*esc to interrupt/gi, "").trim();
  const tokMatch = meta.match(/↓?\s*([\d.]+[km]?)\s*tokens?/i);
  const elapsedMatch = meta.match(/\b(\d+[smh](?:\s+\d+[sm])?)\b/);
  return {
    phase: "working",
    label,
    elapsed: elapsedMatch ? elapsedMatch[1]! : null,
    bgCount: 0,
    tokens: tokMatch ? `${tokMatch[1]!} tok` : null,
    steps: [],
  };
}

function parseFleetSignal(lines: readonly string[], startIdx: number): { item: Extract<ActionItem, { kind: "signal" }>; endIdx: number } | null {
  const first = lines[startIdx]!.trim();
  if (!FLEET_SIGNAL_OPEN.test(first)) return null;
  let combined = first;
  let j = startIdx;
  // Scan up to 80 lines for multi-line fleet-signal JSON (e.g. failed job tracebacks) so they never spill into prose.
  while (!/\}\s*$/.test(combined) && j + 1 < lines.length && j - startIdx < 80) {
    const nxtRaw = lines[j + 1]!;
    const nxt = nxtRaw.trim();
    if (!nxt) {
      // Only break on a blank line if the next non-blank line looks like a new top-level turn/action.
      const after = lines[j + 2]?.trim() ?? "";
      if (!after || /^(?:▸|•|●|›|>|❯|─|✻|※)/.test(after)) break;
      j++;
      continue;
    }
    if (/^(?:▸|•|●|›|>|❯|─|✻|※)/.test(nxt) && !/^\s{2,}/.test(nxtRaw)) break;
    combined = `${combined} ${nxt}`;
    j++;
  }
  const idx = combined.indexOf("{");
  let label = "Fleet wake";
  let meta: string | undefined;
  let failed = false;
  if (idx >= 0) {
    try {
      const obj = JSON.parse(combined.slice(idx)) as { summary?: unknown; kind?: unknown };
      const rawSum = String(obj.summary ?? obj.kind ?? "event").trim();
      const jobMatch = rawSum.match(/\(job:([^)]+)\)\s*->\s*([a-z0-9_=-]+)/i);
      const landMatch = rawSum.match(/land\s+#(\d+)\s+landed\s*\(([0-9a-f]+)\)/i);
      if (jobMatch) {
        label = `Fleet wake (${jobMatch[1]!})`;
        meta = jobMatch[2]!;
        failed = /fail|stalled|timeout|exit=[1-9]/i.test(rawSum);
      } else if (landMatch) {
        label = `Fleet wake (land #${landMatch[1]!} landed ${landMatch[2]!.slice(0, 8)})`;
      } else {
        const short = compactDisplayText(rawSum.replace(/^watch\s+\S+\s*/, ""));
        label = `Fleet wake (${short.slice(0, 56)}${short.length > 56 ? "…" : ""})`;
        failed = /fail|stalled/i.test(short);
      }
    } catch {
      const jobFallback = combined.match(/\(job:([^)]+)\)\s*->\s*([a-z0-9_=-]+)/i);
      if (jobFallback) {
        label = `Fleet wake (${jobFallback[1]!})`;
        meta = jobFallback[2]!;
        failed = /fail|stalled|timeout|exit=[1-9]/i.test(jobFallback[2]!);
      }
    }
  }
  return {
    item: {
      kind: "signal",
      tone: failed ? "red" : "dim",
      label,
      ...(meta ? { meta } : {}),
      count: 1,
    },
    endIdx: j,
  };
}

function parseTableRow(line: string): string[] | null {
  const t = line.trim();
  if (/^[┌├└╭╰╞╠╚][─━═┬┼┴┐┤┘╮╯]+$/.test(t)) return null;
  if (!t.startsWith("│") || !t.endsWith("│")) return null;
  const cells = t.slice(1, -1).split("│").map((c) => compactDisplayText(c.trim()));
  return cells.some(Boolean) ? cells : null;
}

function classifyActionLine(trimmed: string, detail?: string): ActionItem {
  const clean = trimmed.replace(/\s*\(ctrl\+o to expand\)\s*$/i, "").trim();

  if (/^…\s+\d+\s+more actions/i.test(clean)) {
    return {
      kind: "rollup",
      label: clean,
      hasFail: /\bfailed\b/i.test(clean),
      hiddenItems: [],
    };
  }

  if (/^[○▸]\s+Thought\b/i.test(clean)) {
    const glyph: "○" | "▸" = clean.startsWith("▸") ? "▸" : "○";
    const txt = compactDisplayText(clean.replace(/^[○▸]\s+/, ""));
    return {
      kind: "thought",
      glyph,
      label: txt.length > 104 ? `${txt.slice(0, 103)}…` : txt,
    };
  }

  const body = compactDisplayText(clean.replace(/^(?:○|●|▸|►|⚙)\s*/, "").trim());

  if (/^(?:\d+\s+tool calls\s*·\s*)?Running\b/i.test(body)) {
    return { kind: "running", label: body.length > 92 ? `${body.slice(0, 91)}…` : body };
  }

  const exitMatch = body.match(/\(exit\s+(\d+)\)\s*$/i);
  const isWaitPending = Boolean(exitMatch && exitMatch[1] === "3" && /\bagent-tool\s+wait\b/i.test(body));
  const detailFailed = Boolean(detail && /\b(?:failed|error|panic|denied)\b/i.test(detail) && !/\b0\s+fail(?:s|ed|ures?)?\b/i.test(detail));
  const isFailed =
    /\bfailed\s*$/i.test(body) ||
    /\(\d+\s+failed\)/i.test(body) ||
    /:\s*failed\b/i.test(body) ||
    Boolean(exitMatch && exitMatch[1] !== "0" && !isWaitPending) ||
    detailFailed;

  if (/^(?:Edited|Wrote|Added|Deleted|Updated)\b/i.test(body)) {
    return {
      kind: "edit",
      tone: isFailed ? "red" : "green",
      op: "Edited",
      files: [],
      added: 0,
      removed: 0,
      label: body.length > 92 ? `${body.slice(0, 91)}…` : body,
      meta: isFailed ? "failed" : "",
      diffLines: detail ? detail.split("\n") : [],
    };
  }

  if (/^(?:Explored|Read|Reading|Listed|Checked|Searched)\b/i.test(body) && !/\bran\b/i.test(body)) {
    return {
      kind: "explore",
      tone: isFailed ? "red" : "green",
      label: body.length > 92 ? `${body.slice(0, 91)}…` : body,
      ...(isFailed ? { meta: "failed" } : {}),
    };
  }

  const label = body.length > 94 ? `${body.slice(0, 93)}…` : body;
  return {
    kind: "cmd",
    tone: isFailed ? "red" : "amber",
    label,
    ...(isFailed ? { meta: "failed" } : {}),
    ...(detail ? { detail } : {}),
  };
}

function isFailedItem(it: ActionItem): boolean {
  return (
    (it.kind === "edit" && it.tone === "red") ||
    (it.kind === "explore" && it.tone === "red") ||
    (it.kind === "cmd" && it.tone === "red") ||
    (it.kind === "signal" && it.tone === "red")
  );
}

function summarizeMiddle(items: ActionItem[]): Extract<ActionItem, { kind: "rollup" }> {
  let reads = 0;
  let edits = 0;
  let cmds = 0;
  let signals = 0;
  let failed = 0;
  for (const it of items) {
    if (isFailedItem(it)) failed++;
    if (it.kind === "edit") edits += Math.max(1, it.files.length);
    else if (it.kind === "explore") reads++;
    else if (it.kind === "signal") signals += it.count;
    else cmds++;
  }
  const bits: string[] = [];
  if (reads) bits.push(`${reads} read${reads === 1 ? "" : "s"}`);
  if (edits) bits.push(`${edits} edit${edits === 1 ? "" : "s"}`);
  if (cmds) {
    bits.push(`${cmds} command${cmds === 1 ? "" : "s"}${failed ? `: ${failed} failed` : ""}`);
  } else if (failed) {
    bits.push(`${failed} failed`);
  }
  if (signals) bits.push(`${signals} signal${signals === 1 ? "" : "s"}`);
  const n = items.length;
  return {
    kind: "rollup",
    label: `… ${n} more action${n === 1 ? "" : "s"}${bits.length ? ` (${bits.join(", ")})` : ""} …`,
    hasFail: failed > 0,
    hiddenItems: items,
  };
}

function formatEditLabel(op: EditOp, files: string[]): string {
  const shown = files.slice(0, 3).map(baseName).join(", ");
  const extra = files.length > 3 ? `, +${files.length - 3}` : "";
  const verb = files.length === 1 ? op : "Edited";
  return `${verb} ${files.length} file${files.length === 1 ? "" : "s"} (${shown}${extra})`;
}

/**
 * Compacts a tool burst using Antigravity's exact collapsing rules:
 * 1. Leading & trailing thoughts stay 1 dim line each.
 * 2. Consecutive file edits merge into 1 green-dot line with expandable diffLines.
 * 3. Consecutive fleet signals merge into 1 dim line.
 * 4. If > 4 action rows remain (without an existing AG rollup), keep first 2 + expandable middle rollup + red failures + last 2.
 */
function compactBurstItems(rawItems: ActionItem[]): ActionItem[] {
  const firstNonThought = rawItems.findIndex((x) => x.kind !== "thought");
  if (firstNonThought === -1) return rawItems;

  let lastNonThought = rawItems.length - 1;
  while (lastNonThought >= firstNonThought && rawItems[lastNonThought]!.kind === "thought") {
    lastNonThought--;
  }

  const leadingThoughts = rawItems.slice(0, firstNonThought);
  const trailingThoughts = rawItems.slice(lastNonThought + 1);
  const core: ActionItem[] = [];

  for (let i = firstNonThought; i <= lastNonThought; i++) {
    const it = rawItems[i]!;
    const prev = core[core.length - 1];

    if (it.kind === "edit" && it.files.length > 0 && prev && prev.kind === "edit" && prev.files.length > 0) {
      const mergedFiles = [...new Set([...prev.files, ...it.files])];
      const added = prev.added + it.added;
      const removed = prev.removed + it.removed;
      core[core.length - 1] = {
        ...prev,
        tone: prev.tone === "red" || it.tone === "red" ? "red" : "green",
        files: mergedFiles,
        added,
        removed,
        label: formatEditLabel(it.op, mergedFiles),
        meta: added || removed ? `+${added}${removed ? ` -${removed}` : ""}` : prev.meta,
        diffLines: [...prev.diffLines, ...it.diffLines],
      };
      continue;
    }

    if (it.kind === "signal" && prev && prev.kind === "signal") {
      const count = prev.count + it.count;
      core[core.length - 1] = {
        kind: "signal",
        tone: prev.tone === "red" || it.tone === "red" ? "red" : "dim",
        label: `Fleet wakes (${count} events)`,
        ...(prev.meta || it.meta ? { meta: it.meta ?? prev.meta } : {}),
        count,
      };
      continue;
    }

    core.push(it);
  }

  const hasNativeRollup = core.some((x) => x.kind === "rollup");
  let compacted = core;
  if (!hasNativeRollup && core.length > 4) {
    const head = core.slice(0, 2);
    const mid = core.slice(2, -2);
    const tail = core.slice(-2);
    const midFailed = mid.filter(isFailedItem);
    const midRest = mid.filter((x) => !isFailedItem(x));
    compacted = [
      ...head,
      ...(midRest.length ? [summarizeMiddle(midRest)] : []),
      ...midFailed,
      ...tail,
    ];
  }

  return [...leadingThoughts.slice(-1), ...compacted, ...trailingThoughts.slice(-1)];
}

function buildPromptBlock(promptLines: string[]): Extract<TranscriptBlock, { kind: "prompt" }> {
  const cleanLines = promptLines.map((l) => compactDisplayText(l.trim())).filter(Boolean);
  const fullText = cleanLines.join("\n");
  const flatText = cleanLines.join(" ");
  // Fold only genuinely tall briefs (>= 6 lines or > 520 chars); normal 1-4 line user replies stay open.
  const collapsible = cleanLines.length >= 6 || flatText.length > 520;
  const previewSrc = cleanLines.slice(0, 2).join(" ");
  const preview = previewSrc.length > 175 ? `${previewSrc.slice(0, 174)}…` : previewSrc;
  const extraLines = Math.max(0, cleanLines.length - 2);
  return {
    kind: "prompt",
    text: fullText,
    preview,
    extraLines: extraLines || (collapsible ? 1 : 0),
    collapsible,
  };
}

function parseBulletLine(line: string, allowFilledDot: boolean): ListItem | null {
  const ord = line.match(ORDERED_BULLET);
  if (ord) {
    const spaces = ord[1]!.length;
    const depth: 0 | 1 | 2 = spaces >= 4 ? 2 : spaces >= 2 ? 1 : 0;
    return { text: compactDisplayText(ord[3]!.trim()), depth, ordered: true, marker: `${ord[2]!}.` };
  }
  const m = line.match(UNORDERED_BULLET);
  if (!m) return null;
  const marker = line.trim()[0]!;
  const spaces = m[1]!.length;
  // In Codex, column-0 `• ` is a top-level assistant paragraph, while indented `  • ` IS a bullet list item.
  if (!allowFilledDot && (marker === "•" || marker === "●") && spaces < 2) return null;
  const depth: 0 | 1 | 2 = spaces >= 4 ? 2 : spaces >= 2 ? 1 : 0;
  return { text: compactDisplayText(m[2]!.trim()), depth, ordered: false, marker: "•" };
}

function parseUnified(adapter: AgentAdapterId, raw: string): ParsedTranscript {
  const rawLines = stripAnsi(raw).split("\n");
  const lines =
    adapter === "opencode"
      ? rawLines.map((l) => l.replace(/^\s*[│┃]\s?/, "").replace(/\s?[│┃]\s*$/, ""))
      : rawLines;

  const blocks: TranscriptBlock[] = [];
  let pendingBurst: ActionItem[] = [];
  let burstSeq = 0;

  const flushBurst = () => {
    if (!pendingBurst.length) return;
    blocks.push({ kind: "burst", id: `b${burstSeq++}`, items: compactBurstItems(pendingBurst) });
    pendingBurst = [];
  };

  const pushText = (text: string, forceNew = false) => {
    flushBurst();
    const clean = compactDisplayText(text.trim());
    if (!clean) return;
    const prev = blocks[blocks.length - 1];
    if (!forceNew && prev && prev.kind === "text") {
      prev.text = `${prev.text} ${clean}`;
      return;
    }
    blocks.push({ kind: "text", text: clean });
  };

  const pushListItem = (item: ListItem) => {
    flushBurst();
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "list") {
      prev.items.push(item);
      return;
    }
    blocks.push({ kind: "list", items: [item] });
  };

  const pushTableRow = (cells: string[]) => {
    flushBurst();
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "table") {
      prev.rows.push(cells);
      return;
    }
    blocks.push({ kind: "table", rows: [cells] });
  };

  const pushCode = (line: string) => {
    flushBurst();
    const prev = blocks[blocks.length - 1];
    if (prev && prev.kind === "code") {
      prev.lines.push(line);
      return;
    }
    blocks.push({ kind: "code", lines: [line] });
  };

  let liveProgress: LiveProgress | null = null;
  let agyBgTasks = 0;
  let claudeBgTasks = 0;
  const queued: QueuedEntry[] = [];
  let inFence = false;
  let skipCodexFooter = false;

  // Locate Claude Code's bottom composer box (`────` / `❯ ...` / `────`) so unsubmitted drafts or queued <hc>
  // sitting inside the composer do not bounce into the transcript body as fake submitted turns.
  let claudeComposerStart = -1;
  let claudeComposerEnd = -1;
  if (adapter === "claude-code") {
    const scanFrom = Math.max(0, lines.length - 16);
    for (let k = lines.length - 1; k >= scanFrom; k--) {
      if (isRuleLine(lines[k]!) && lines[k]!.trim().length >= 8) {
        if (claudeComposerEnd === -1) {
          claudeComposerEnd = k;
        } else {
          const between = lines.slice(k + 1, claudeComposerEnd).map((x) => x.trim()).filter(Boolean);
          if (between.length > 0 && /^❯(?:\s|$)/.test(between[0]!)) {
            claudeComposerStart = k;
          }
          break;
        }
      }
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const t = line.trim();

    if (t.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      pushCode(line);
      continue;
    }
    if (!t) continue;

    // 1. Live spinners / active status lines
    if (adapter === "codex") {
      const codexLive = parseCodexLive(lines, i);
      if (codexLive) {
        liveProgress = codexLive.live;
        i = codexLive.endIdx;
        skipCodexFooter = true;
        continue;
      }
    }
    if (adapter === "antigravity" || adapter === "opencode") {
      if (adapter === "antigravity" && /^●\s*\[\d{2}:\d{2}:\d{2}\].*(?:running|timer running)$/i.test(t)) {
        agyBgTasks++;
        continue;
      }
      const braille = parseAgyOrBrailleLive(lines, i);
      if (braille) {
        liveProgress = braille.live;
        i = braille.endIdx;
        continue;
      }
    }
    if (adapter === "claude-code") {
      // Composer box at bottom of Claude Code screen: extract queued <hc> or skip empty prompt box.
      if (claudeComposerStart >= 0 && i >= claudeComposerStart && i <= claudeComposerEnd) {
        if (/^❯\s*<hc\b/i.test(t)) {
          const hcBox = consumeHcMessage(lines.slice(0, claudeComposerEnd), i);
          if (hcBox) {
            const who = [hcBox.message.fromId, hcBox.message.fromName].filter(Boolean).join(" ");
            queued.push({
              source: "worker",
              text: `${who}: ${hcBox.message.body}`,
              shortcut: "enter",
            });
            i = claudeComposerEnd;
            continue;
          }
        }
        continue;
      }
      // `※ recap: ... (disable recaps in /config)` ephemeral summary chrome
      if (/^※\s*recap:/i.test(t)) {
        let j = i;
        while (j + 1 < lines.length && j - i < 8) {
          const nxtRaw = lines[j + 1]!;
          const nxt = nxtRaw.trim();
          if (!nxt || /^(?:●|✻|❯|─|Update available|⏵)/.test(nxt)) break;
          if (/^\s{2,}\S/.test(nxtRaw) || /\(disable recaps/i.test(nxt)) {
            j++;
            if (/\(disable recaps/i.test(nxt)) break;
            continue;
          }
          break;
        }
        i = j;
        continue;
      }
      // `● main` / `◯ fork ...` Claude Code background fork footer
      if (/^●\s+main\s*$/.test(t) && i + 1 < lines.length && /^[◯○◐●]\s+fork\b/.test(lines[i + 1]!.trim())) {
        let j = i;
        while (j + 1 < lines.length && /^[◯○◐●]\s+\S/.test(lines[j + 1]!.trim())) {
          claudeBgTasks++;
          j++;
        }
        i = j;
        continue;
      }
      // Standalone transient live status line (`Running 1 shell command…`, `Running 2 bash commands…`)
      const claudeRunning = t.match(/^Running\s+\d+\s+(?:shell|bash|background)?\s*(?:command|tool|agent)s?…$/i);
      if (claudeRunning) {
        if (!liveProgress) {
          liveProgress = {
            phase: "working",
            label: compactDisplayText(t),
            elapsed: null,
            bgCount: claudeBgTasks,
            tokens: null,
            steps: [],
          };
        }
        continue;
      }
      const claudeLive = parseClaudeLive(t);
      if (claudeLive) {
        liveProgress = claudeLive;
        continue;
      }
      const claudeDone = t.match(/^[✻*]\s+[\p{L}]+ed\s+for\s+([^·—]+)(?:[·—]\s*.+)?$/iu);
      if (claudeDone) {
        const shellsStill = t.match(/(\d+)\s+shells?\s+still\s+running/i);
        if (shellsStill) claudeBgTasks = Math.max(claudeBgTasks, Number(shellsStill[1]));
        pendingBurst.push({ kind: "thought", glyph: "○", label: `Worked ${claudeDone[1]!.trim()}` });
        flushBurst();
        continue;
      }
    }
    if (adapter === "codex") {
      // Codex turn duration / context compaction metadata -> calm dim thought item
      const codexWorked = t.match(/^(?:▸\s*)?Worked\s+for\s+([^•·]+?)(?:\s*[•·]\s*\d+:\d+\s*[AP]M)?$/i);
      if (codexWorked) {
        pendingBurst.push({ kind: "thought", glyph: "○", label: `Worked ${codexWorked[1]!.trim()}` });
        flushBurst();
        continue;
      }
      if (/^Context\s+compacted\b/i.test(t)) {
        pendingBurst.push({ kind: "thought", glyph: "○", label: compactDisplayText(t) });
        flushBurst();
        continue;
      }
    }

    // 2. Queued user message lines (`▸ "..." (alt+m to send immediately)`)
    const agyQueued = t.match(/^▸\s+(.+?)\s*\((alt\+m|ctrl\+enter)[^)]*\)$/i);
    if (agyQueued) {
      queued.push({
        source: "user",
        text: compactDisplayText(agyQueued[1]!.replace(/^"|"$/g, "").trim()),
        shortcut: agyQueued[2]!.toLowerCase(),
      });
      continue;
    }

    // 3. Universal chrome & Codex wrapped footer tail
    if (isUniversalChrome(line, adapter)) {
      if (adapter === "antigravity") {
        const taskCount = t.match(/(\d+)\s+task\(s\)/i);
        if (taskCount) agyBgTasks = Math.max(agyBgTasks, Number(taskCount[1]));
      }
      if (adapter === "claude-code") {
        const shellCount = t.match(/(\d+)\s+shells?\b/i);
        if (shellCount) claudeBgTasks = Math.max(claudeBgTasks, Number(shellCount[1]));
      }
      if (adapter === "codex" && /weekly limit|Ask Codex|for agents|GPT-/i.test(t)) {
        skipCodexFooter = true;
      }
      continue;
    }
    if (skipCodexFooter) {
      if (/^(?:~\/|\/home\/|\/Users\/|·\s|resets at|for shortcuts|to view|esc to interrupt)/i.test(t) || /weekly limit|\/status|for agents/i.test(t)) {
        continue;
      }
      skipCodexFooter = false;
    }

    // 4. Multi-line [fleet-signal] JSON
    const sig = parseFleetSignal(lines, i);
    if (sig) {
      pendingBurst.push(sig.item);
      i = sig.endIdx;
      continue;
    }

    // 5. <hc from="..."> inter-agent message (normal or queued)
    const hc = consumeHcMessage(lines, i);
    if (hc) {
      i = hc.endIndex;
      if (hc.isQueued) {
        const who = [hc.message.fromId, hc.message.fromName].filter(Boolean).join(" ");
        queued.push({
          source: "worker",
          text: `${who}: ${hc.message.body}`,
          shortcut: "ctrl+enter",
        });
      } else {
        flushBurst();
        blocks.push(hc.message);
      }
      continue;
    }

    // 6. Codex `• Blocked by hook` (red-dot failure item, never folded away)
    if (/^[•●]\s+Blocked by hook\b/i.test(t)) {
      const parts: string[] = [];
      let j = i;
      while (j + 1 < lines.length) {
        const nxt = lines[j + 1]!.trim();
        if (!nxt || /^(?:▸|•|●|›|>|❯|─)/.test(nxt)) break;
        parts.push(nxt.replace(/^[└⎿]\s*/, ""));
        j++;
      }
      i = j;
      const msg = compactDisplayText(parts.join(" ").replace(/^Blocked:\s*/i, "").trim() || "Blocked by hook");
      pendingBurst.push({
        kind: "cmd",
        tone: "red",
        label: `Blocked by hook (${msg.slice(0, 74)}${msg.length > 74 ? "…" : ""})`,
        meta: "blocked",
        detail: msg,
      });
      continue;
    }

    // 7. Strictly-gated interactive approval prompt (ONLY near end of stream when genuinely waiting)
    if (APPROVAL_PROMPT_RE.test(t) && i >= lines.length - 8) {
      flushBurst();
      blocks.push({ kind: "approval", prompt: compactDisplayText(t), allowKey: "y" });
      continue;
    }

    // 8. Claude Unicode box table rows
    if (adapter === "claude-code" && t.startsWith("│") && t.endsWith("│")) {
      const row = parseTableRow(line);
      if (row) pushTableRow(row);
      continue;
    }

    // 9. Codex `• Edited/Added/Deleted file (+N -M)` + DiffShield
    const codexEdit = t.match(/^[•●]\s+(Edited|Added|Deleted)\s+(.+?)\s*\(\+(\d+)\s+-(\d+)\)\s*$/);
    if (codexEdit) {
      const op = codexEdit[1] as EditOp;
      const rawTarget = codexEdit[2]!.trim();
      const added = Number(codexEdit[3]);
      const removed = Number(codexEdit[4]);
      const files: string[] = [];
      const diffLines: string[] = [];
      const isCountTarget = /^\d+\s+files?$/i.test(rawTarget);
      if (!isCountTarget) files.push(rawTarget);

      let j = i;
      while (j + 1 < lines.length) {
        const nxtRaw = lines[j + 1]!;
        const nxt = nxtRaw.trim();
        if (!nxt) { j++; continue; }
        const subFile = nxt.match(/^└\s+(\S+)\s+\(\+\d+\s+-\d+\)/);
        if (subFile) {
          files.push(subFile[1]!);
          j++;
          continue;
        }
        if (NUMBERED_DIFF.test(nxtRaw) || PLUS_DIFF.test(nxtRaw) || nxt === "⋮" || /^\+\s*Show details$/i.test(nxt)) {
          if (NUMBERED_DIFF.test(nxtRaw) || PLUS_DIFF.test(nxtRaw)) diffLines.push(nxtRaw.trimEnd());
          j++;
          continue;
        }
        break;
      }
      i = j;
      const resolvedFiles = files.length ? files : [rawTarget];
      pendingBurst.push({
        kind: "edit",
        tone: "green",
        op,
        files: resolvedFiles,
        added,
        removed,
        label: isCountTarget && files.length === 0 ? `${op} ${rawTarget}` : formatEditLabel(op, resolvedFiles),
        meta: `+${added}${removed ? ` -${removed}` : ""}`,
        diffLines,
      });
      continue;
    }

    // 10. Claude `● Write(...)` / `Update(...)` / `Edit(...)` + DiffShield
    const claudeEdit = t.match(/^●\s+(Write|Update|Edit)\(([^)]+)\)/);
    if (claudeEdit) {
      const op: EditOp = claudeEdit[1] === "Write" ? "Wrote" : "Edited";
      const file = claudeEdit[2]!.trim();
      let added = 0;
      let removed = 0;
      const diffLines: string[] = [];
      let j = i;
      while (j + 1 < lines.length) {
        const nxtRaw = lines[j + 1]!;
        const nxt = nxtRaw.trim();
        if (!nxt) break;
        const wroteMatch = nxt.match(/^⎿\s+(?:Wrote|Added)\s+(\d+)\s+lines?/i);
        if (wroteMatch) {
          added = Math.max(added, Number(wroteMatch[1]));
          j++;
          continue;
        }
        if (nxt.startsWith("⎿")) {
          j++;
          continue;
        }
        if (PLUS_DIFF.test(nxtRaw) || NUMBERED_DIFF.test(nxtRaw) || (op === "Wrote" && NUMBERED_LINE.test(nxtRaw))) {
          if (/^\s*(?:\d+\s+)?\+/.test(nxtRaw)) added++;
          else if (/^\s*(?:\d+\s+)?-/.test(nxtRaw)) removed++;
          diffLines.push(nxtRaw.trimEnd());
          j++;
          continue;
        }
        break;
      }
      i = j;
      pendingBurst.push({
        kind: "edit",
        tone: "green",
        op,
        files: [file],
        added,
        removed,
        label: formatEditLabel(op, [file]),
        meta: added || removed ? `+${added}${removed ? ` -${removed}` : ""}` : "",
        diffLines,
      });
      continue;
    }

    // 10b. Claude Code generic tool call (`● <Description>\n  ⎿  $ <cmd> / Running… / output`)
    // Keeps in-flight and completed Claude tool calls as compact 1-line burst items instead of leaking
    // wrapped commands into prose and bouncing when Claude collapses them into `Ran N shell commands`.
    if (adapter === "claude-code" && /^●\s+\S/.test(t) && i + 1 < lines.length && /^\s*[⎿└]\s+/.test(lines[i + 1]!)) {
      const desc = compactDisplayText(t.replace(/^●\s+/, "").trim());
      const subDetails: string[] = [];
      let isInFlight = false;
      while (i + 1 < lines.length) {
        const nxtRaw = lines[i + 1]!;
        const nt = nxtRaw.trim();
        if (!nt) break;
        if (/^[⎿└]\s+/.test(nt)) {
          const cleanSub = compactDisplayText(nt.replace(/^[⎿└]\s+/, ""));
          if (/^Running(?:…|\.\.\.)?$/i.test(cleanSub)) isInFlight = true;
          else subDetails.push(cleanSub);
          i++;
          continue;
        }
        // Absorb wrapped continuation lines of a `⎿` tool command/output (indented >= 4 spaces).
        if (/^\s{4,}\S/.test(nxtRaw) && !/^[●•○▸►✻✽·✢✳✶※❯>›─┌│└]/.test(nt)) {
          if (subDetails.length) subDetails[subDetails.length - 1] += ` ${compactDisplayText(nt)}`;
          else subDetails.push(compactDisplayText(nt));
          i++;
          continue;
        }
        break;
      }
      if (isInFlight) {
        pendingBurst.push({ kind: "running", label: `Running ${desc.length > 82 ? `${desc.slice(0, 81)}…` : desc}` });
      } else {
        const detail = subDetails.length ? subDetails.join("\n") : undefined;
        const hasKnownVerb = /^(?:Ran|Running|Explored|Edited|Editing|Read|Reading|Updated|Wrote|Writing|Searched|Searching|Checked|Checking|Bash|Glob|Grep|Task|WebFetch|Fetch)\b/i.test(desc);
        const rawLabel = hasKnownVerb ? desc : `Ran ${desc}`;
        const label = rawLabel.length > 92 ? `${rawLabel.slice(0, 91)}…` : rawLabel;
        pendingBurst.push(classifyActionLine(`● ${label}`, detail));
      }
      continue;
    }

    // 11. User prompts (`› `, `❯ `, `> `)
    const promptPrefix = adapter === "codex" ? /^›\s+(.+)$/ : adapter === "antigravity" ? /^>\s+(.+)$/ : /^[❯>]\s+(.+)$/;
    const pm = t.match(promptPrefix);
    if (pm) {
      flushBurst();
      const promptLines = [pm[1]!.trim()];
      let j = i;
      while (j + 1 < lines.length) {
        const nxtRaw = lines[j + 1]!;
        const nxt = nxtRaw.trim();
        if (!nxt) {
          const after = lines[j + 2];
          if (after && /^\s{2,}\S/.test(after) && !/^(?:Ran |Read |Listed |●|•|○|▸|✻)/.test(after.trim())) {
            j++;
            continue;
          }
          break;
        }
        if (/^(?:●|•|○|▸|✻|❯|>|›|─|Ran \d|Read \d|Listed \d)/.test(nxt) || /^<hc(?:\s+from=|>)/i.test(nxt)) break;
        if (/^\s{2,}\S/.test(nxtRaw)) {
          promptLines.push(nxt);
          j++;
        } else {
          break;
        }
      }
      i = j;
      blocks.push(buildPromptBlock(promptLines));
      continue;
    }

    // 12. Tool calls, thoughts, action rollups, and indented `⎿` / `└` sublines
    const isAction =
      /^[▸►⚙]\s+\S/.test(t) ||
      /^○\s+Thought\b/i.test(t) ||
      /^○\s+(?:Ran|Running|Explored|Edited|Read|Checked)\b/i.test(t) ||
      /^●\s+(?:Ran|Running|Explored|Edited|Editing|Read|Reading|Updated|Wrote|Writing|Searched|Searching|Checked|Checking|Bash|Glob|Grep|Task|WebFetch|Fetch)\b/i.test(t) ||
      /^…\s+\d+\s+more actions/i.test(t) ||
      /^(?:Read|Ran|Listed|Edited|Updated|Searched)\s+\d+\s+(?:file|command|shell|director|match)/i.test(t) ||
      /^(?:Reading|Checking)\s+\S/.test(t) ||
      /^[⎿└]\s+/.test(t);
    if (isAction) {
      const subDetails: string[] = [];
      while (i + 1 < lines.length) {
        const nxtRaw = lines[i + 1]!;
        const nt = nxtRaw.trim();
        if (/^[⎿└]\s+/.test(nt)) {
          subDetails.push(compactDisplayText(nt.replace(/^[⎿└]\s+/, "")));
          i++;
          continue;
        }
        if (subDetails.length > 0 && /^\s{4,}\S/.test(nxtRaw) && !/^[●•○▸►✻✽·✢✳✶※❯>›─┌│└]/.test(nt)) {
          subDetails[subDetails.length - 1] += ` ${compactDisplayText(nt)}`;
          i++;
          continue;
        }
        break;
      }
      if (!/^[⎿└]\s+/.test(t)) {
        pendingBurst.push(classifyActionLine(t, subDetails.length ? subDetails.join("\n") : undefined));
      }
      continue;
    }

    // 13. Loose diff lines in OpenCode -> shield into expandable green edit item
    if (adapter === "opencode" && (PLUS_DIFF.test(line) || /^\s*-\s+\S/.test(line))) {
      const isAdd = PLUS_DIFF.test(line);
      const lastAct = pendingBurst[pendingBurst.length - 1];
      if (lastAct && lastAct.kind === "edit") {
        lastAct.added += isAdd ? 1 : 0;
        lastAct.removed += isAdd ? 0 : 1;
        lastAct.meta = `+${lastAct.added}${lastAct.removed ? ` -${lastAct.removed}` : ""}`;
        lastAct.diffLines.push(line.trimEnd());
      } else {
        pendingBurst.push({
          kind: "edit",
          tone: "green",
          op: "Edited",
          files: ["changes"],
          added: isAdd ? 1 : 0,
          removed: isAdd ? 0 : 1,
          label: "Edited 1 file (changes)",
          meta: isAdd ? "+1" : "+0 -1",
          diffLines: [line.trimEnd()],
        });
      }
      continue;
    }

    // 14. Antigravity stray checklist lines outside active live block
    if (adapter === "antigravity" && (/^[└├]\s*[✓○●]/.test(t) || /^[✓✔]\s+\S/.test(t) || /^○\s+(?!Thought\b)\S/.test(t))) {
      continue;
    }

    // 15. Open prose paragraphs & nested semantic bullet lists (NEVER FOLDED)
    const isAgentPara = (adapter === "codex" && /^•\s+/.test(line)) || (adapter === "claude-code" && /^●\s+/.test(t));
    const listBullet = !isAgentPara ? parseBulletLine(line, adapter !== "codex") : null;
    if (listBullet) {
      const parts = [listBullet.text];
      let j = i;
      while (j + 1 < lines.length) {
        const nxt = lines[j + 1]!;
        const nt = nxt.trim();
        if (!nt || !/^\s{2,}\S/.test(nxt)) break;
        if (/^[●•○▸►✻✽│❯>›]|^<hc\b/i.test(nt) || UNORDERED_BULLET.test(nxt) || ORDERED_BULLET.test(nxt)) break;
        parts.push(compactDisplayText(nt));
        j++;
      }
      i = j;
      pushListItem({ ...listBullet, text: parts.join(" ") });
      continue;
    }

    const cleanProse = t.replace(/^[●•]\s+/, "");
    const prevBlock = blocks[blocks.length - 1];
    const hasBlankBefore = i > 0 && !lines[i - 1]!.trim();
    if (!hasBlankBefore && prevBlock && prevBlock.kind === "list" && /^\s{2,}\S/.test(line) && !/^[●•]/.test(t)) {
      prevBlock.items[prevBlock.items.length - 1]!.text += ` ${compactDisplayText(cleanProse)}`;
      continue;
    }
    const forceNewPara = isAgentPara || hasBlankBefore;
    pushText(cleanProse, forceNewPara);
  }

  flushBurst();

  const bgTasks = Math.max(agyBgTasks, claudeBgTasks);
  if (bgTasks > 0) {
    if (liveProgress) {
      liveProgress = { ...liveProgress, bgCount: Math.max(liveProgress.bgCount, bgTasks) };
    } else if (agyBgTasks > 0) {
      liveProgress = {
        phase: "working",
        label: "Running",
        elapsed: null,
        bgCount: agyBgTasks,
        tokens: null,
        steps: [],
      };
    }
  }

  let needsAttention: string | null = null;
  for (let idx = blocks.length - 1; idx >= 0; idx--) {
    const b = blocks[idx]!;
    if (b.kind === "approval") {
      needsAttention = `Approval needed: ${b.prompt}`;
      break;
    }
    if (b.kind === "burst") {
      const hook = b.items.find((it) => it.kind === "cmd" && it.meta === "blocked");
      if (hook && hook.kind === "cmd") {
        needsAttention = hook.label;
        break;
      }
    }
    if (b.kind === "hc" && (b.badge === "REJECT" || b.badge === "blocked")) {
      needsAttention = `${b.badge} · ${b.fromName}`;
      break;
    }
  }

  return {
    adapter,
    blocks,
    liveProgress,
    liveStatus: formatLiveStatus(liveProgress),
    queued,
    needsAttention,
  };
}

function makeAdapter(id: AgentAdapterId): AgentTranscriptAdapter {
  return {
    id,
    matches: (app) => detectAgentAdapter(app) === id,
    parse: (raw) => parseUnified(id, raw),
  };
}

export const CodexTranscriptAdapter: AgentTranscriptAdapter = makeAdapter("codex");
export const ClaudeTranscriptAdapter: AgentTranscriptAdapter = makeAdapter("claude-code");
export const AgyTranscriptAdapter: AgentTranscriptAdapter = makeAdapter("antigravity");
export const OpenCodeTranscriptAdapter: AgentTranscriptAdapter = makeAdapter("opencode");

const ADAPTERS: Record<AgentAdapterId, AgentTranscriptAdapter> = {
  codex: CodexTranscriptAdapter,
  "claude-code": ClaudeTranscriptAdapter,
  antigravity: AgyTranscriptAdapter,
  opencode: OpenCodeTranscriptAdapter,
};

export function parseTranscript(adapterId: AgentAdapterId, raw: string): ParsedTranscript {
  return ADAPTERS[adapterId].parse(raw);
}
