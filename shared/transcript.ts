// Pure, zero-DOM Ports & Adapters for Level 2 Clean Reader transcripts.
import {
  detectAgentAdapter,
  resolveTerminalView,
  type AgentAdapterId,
  type ResolvedTerminalView,
} from "./terminal-view.ts";
import { consumeHcMessage, type HcMessage } from "./hc-message.ts";

export { detectAgentAdapter, resolveTerminalView, type AgentAdapterId, type ResolvedTerminalView };
export type { HcMessage };

export type ListItem = {
  text: string;
  depth: 0 | 1 | 2;
  ordered: boolean;
};

export type TranscriptBlock =
  | { kind: "prompt"; text: string }
  | HcMessage
  | { kind: "list"; items: ListItem[] }
  | { kind: "tool"; summary: string; detail?: string; tone: "neutral" | "good" | "bad" }
  | { kind: "code"; lines: string[] }
  | { kind: "text"; text: string }
  | { kind: "status"; text: string; working: boolean };

export type ParsedTranscript = {
  adapter: AgentAdapterId;
  blocks: TranscriptBlock[];
  liveStatus: string | null;
};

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
const NUMBERED_CODE = /^\s*\d+\s+[+-]/;
const PLUS_DIFF_LINE = /^\s*(?:\d+\s+)?\+(?:\s|$)/;
const CODE_MINUS_CONTENT = /^(?:return|const|let|var|import|export|function|class|if|else|for|while|switch|case|def|fn|pub|struct|enum|impl|async|await|try|catch|throw)\b|[{}();=<>]|^\S+\(/;
const BRAILLE_SPINNER = /^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣾⣽⣻⢿⡿⣟⣯⣷]\s+(.+)$/;
const UNORDERED_BULLET = /^(\s*)(?:[-*◦▪]|[•●](?=\s))\s+(.+)$/;
const ORDERED_BULLET = /^(\s*)\d+[.)]\s+(.+)$/;

function isRuleLine(line: string): boolean {
  const t = line.trim();
  if (!t) return true;
  if (t.length >= 3 && RULE_ONLY.test(t)) return true;
  return false;
}

function inferToolTone(text: string): "neutral" | "good" | "bad" {
  const s = text.toLowerCase();
  if (/\b0\s+fail(?:s|ed|ures?)?\b|\b0\s+errors?\b/.test(s)) return "good";
  if (/\b(fail|failed|error|reject|rejected|crash|panic|denied|timeout)\b/.test(s)) return "bad";
  if (/\b(pass|passed|ok|landed|success|succeeded|clean)\b/.test(s)) return "good";
  return "neutral";
}

function isDiffLine(lines: readonly string[], idx: number, line: string, prevBlockKind?: TranscriptBlock["kind"]): boolean {
  if (NUMBERED_CODE.test(line)) return true;
  if (PLUS_DIFF_LINE.test(line)) return true;
  const minusMatch = line.match(/^(\s*)-\s+(.+)$/);
  if (!minusMatch) return false;
  if (prevBlockKind === "code") return true;
  const body = minusMatch[2]!.trim();
  // Detect diff removals (`- return foo;` or paired with an adjacent `+ ` line).
  const prevLine = idx > 0 ? lines[idx - 1]! : "";
  const nextLine = idx + 1 < lines.length ? lines[idx + 1]! : "";
  const neighborIsPlus = PLUS_DIFF_LINE.test(prevLine) || PLUS_DIFF_LINE.test(nextLine);
  if (neighborIsPlus) return true;
  if ((minusMatch[1]?.length ?? 0) >= 4 && CODE_MINUS_CONTENT.test(body)) return true;
  return false;
}

function parseBulletLine(line: string, allowFilledDot = true): { text: string; depth: 0 | 1 | 2; ordered: boolean } | null {
  const ord = line.match(ORDERED_BULLET);
  if (ord) {
    const spaces = ord[1]!.length;
    const depth: 0 | 1 | 2 = spaces >= 4 ? 2 : spaces >= 2 ? 1 : 0;
    return { text: ord[2]!.trim(), depth, ordered: true };
  }
  const m = line.match(UNORDERED_BULLET);
  if (!m) return null;
  const marker = line.trim()[0]!;
  if (!allowFilledDot && (marker === "•" || marker === "●")) return null;
  const spaces = m[1]!.length;
  const depth: 0 | 1 | 2 = spaces >= 4 ? 2 : spaces >= 2 ? 1 : 0;
  return { text: m[2]!.trim(), depth, ordered: false };
}

function pushListItem(blocks: TranscriptBlock[], item: ListItem) {
  const prev = blocks[blocks.length - 1];
  if (prev && prev.kind === "list") {
    prev.items.push(item);
    return;
  }
  blocks.push({ kind: "list", items: [item] });
}

function pushText(blocks: TranscriptBlock[], line: string) {
  const text = line.trim();
  if (!text) return;
  const prev = blocks[blocks.length - 1];
  if (prev && prev.kind === "text") {
    prev.text = `${prev.text} ${text}`;
    return;
  }
  blocks.push({ kind: "text", text });
}

function pushCode(blocks: TranscriptBlock[], line: string) {
  const prev = blocks[blocks.length - 1];
  if (prev && prev.kind === "code") {
    prev.lines.push(line);
    return;
  }
  blocks.push({ kind: "code", lines: [line] });
}

function isContinuation(line: string): boolean {
  return /^\s{2,}\S/.test(line);
}

function collectBulletItem(
  lines: readonly string[],
  startIdx: number,
  initial: { text: string; depth: 0 | 1 | 2; ordered: boolean },
  stopRe: RegExp,
): { item: ListItem; endIdx: number } {
  const parts = [initial.text];
  let idx = startIdx;
  while (idx + 1 < lines.length) {
    const next = lines[idx + 1]!;
    const nt = next.trim();
    if (!nt || !isContinuation(next)) break;
    if (stopRe.test(nt) || UNORDERED_BULLET.test(next) || ORDERED_BULLET.test(next) || NUMBERED_CODE.test(next) || PLUS_DIFF_LINE.test(next)) break;
    parts.push(nt);
    idx++;
  }
  return { item: { ...initial, text: parts.join(" ") }, endIdx: idx };
}

/** Codex CLI adapter: strips wrapped status/limit/model/shortcut footers and groups edits, tools, diffs, hc notes, lists, and prose. */
export const CodexTranscriptAdapter: AgentTranscriptAdapter = {
  id: "codex",
  matches(app: string | null, raw: string): boolean {
    if (app && /codex/i.test(app)) return true;
    return /Ask Codex to do anything|← for agents · \? for shortcuts/i.test(raw);
  },
  parse(raw: string): ParsedTranscript {
    const lines = stripAnsi(raw).split("\n");
    const blocks: TranscriptBlock[] = [];
    let liveStatus: string | null = null;
    let skipFooterRun = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const t = line.trim();

      if (!t) continue;
      if (/^\[hc\]\s+only its screen:/i.test(t)) continue;
      if (/^\+\s*Show details$/i.test(t) || t === "⋮") continue;

      const hc = consumeHcMessage(lines, i);
      if (hc) {
        blocks.push(hc.message);
        i = hc.endIndex;
        continue;
      }

      const workMatch = t.match(/^[•●]\s*Working\b(.*)$/i);
      if (workMatch) {
        let combined = `Working${workMatch[1] ?? ""}`;
        if (!combined.includes(")") && i + 1 < lines.length) {
          const next = lines[i + 1]!.trim();
          if (next && /interrupt|esc|\)/i.test(next)) {
            combined = `${combined} ${next}`;
            i++;
          }
        }
        const cleanedStatus = combined
          .replace(/[•·]?\s*esc to interrupt/gi, "")
          .replace(/\(\s*\)/g, "")
          .replace(/\(\s*/g, "· ")
          .replace(/\s*\)/g, "")
          .replace(/\s+/g, " ")
          .trim();
        liveStatus = cleanedStatus || "Working";
        skipFooterRun = true;
        continue;
      }

      if (
        /^⚠\s*weekly limit/i.test(t) ||
        /^⚠\s*\d+\s+warning/i.test(t) ||
        /^›\s*Ask Codex to do anything$/i.test(t) ||
        /^←\s*for agents\b/i.test(t) ||
        /^\?\s*for shortcuts\b/i.test(t) ||
        /^GPT-[\w.-]+/i.test(t) ||
        /^resets at\s+\d/i.test(t) ||
        /^\/\s*status$/i.test(t) ||
        /f2 to view$/i.test(t)
      ) {
        skipFooterRun = true;
        continue;
      }

      if (skipFooterRun) {
        if (
          /^(?:~\/|\/home\/|·\s|resets at|for shortcuts|to view|esc to interrupt)/i.test(t) ||
          /weekly limit|\/status|for agents/i.test(t)
        ) {
          continue;
        }
        skipFooterRun = false;
      }

      if (isRuleLine(line)) continue;

      const promptMatch = t.match(/^›\s+(.+)$/);
      if (promptMatch) {
        const parts = [promptMatch[1]!.trim()];
        while (i + 1 < lines.length && isContinuation(lines[i + 1]!)) {
          const cont = lines[i + 1]!.trim();
          if (!cont || /^[▸•└]|^<hc\b/i.test(cont)) break;
          parts.push(cont);
          i++;
        }
        blocks.push({ kind: "prompt", text: parts.join(" ") });
        continue;
      }

      const toolMatch = t.match(/^(?:[•●]\s*(Edited\b.*)|[▸►]\s*(.+))$/);
      if (toolMatch) {
        const summary = (toolMatch[1] ?? toolMatch[2] ?? "").trim();
        const details: string[] = [];
        while (i + 1 < lines.length) {
          const nt = lines[i + 1]!.trim();
          if (!nt) break;
          if (/^└\s+(.+)$/.test(nt)) {
            details.push(nt.replace(/^└\s+/, ""));
            i++;
            continue;
          }
          break;
        }
        const detail = details.length ? details.join("\n") : undefined;
        blocks.push({
          kind: "tool",
          summary,
          ...(detail ? { detail } : {}),
          tone: inferToolTone(detail ? `${summary} ${detail}` : summary),
        });
        continue;
      }

      if (isDiffLine(lines, i, line, blocks[blocks.length - 1]?.kind)) {
        pushCode(blocks, line.trimEnd());
        continue;
      }

      if (/^└\s+(.+)$/.test(t)) {
        blocks.push({ kind: "tool", summary: t.replace(/^└\s+/, ""), tone: "neutral" });
        continue;
      }

      // Codex prose bullets (`• ...`) remain prose paragraphs; `- ` / `* ` / numbered bullets render as semantic lists.
      const bulletMatch = t.match(/^[•●]\s+(.+)$/);
      if (bulletMatch) {
        const parts = [bulletMatch[1]!.trim()];
        while (i + 1 < lines.length && isContinuation(lines[i + 1]!)) {
          const cont = lines[i + 1]!.trim();
          if (!cont || /^[▸•└›\-*]|^<hc\b/i.test(cont) || NUMBERED_CODE.test(lines[i + 1]!)) break;
          parts.push(cont);
          i++;
        }
        blocks.push({ kind: "text", text: parts.join(" ") });
        continue;
      }

      const listBullet = parseBulletLine(line, false);
      if (listBullet) {
        const { item, endIdx } = collectBulletItem(lines, i, listBullet, /^[▸•●└›]|^<hc\b/i);
        pushListItem(blocks, item);
        i = endIdx;
        continue;
      }

      if (i > 0 && !lines[i - 1]!.trim()) {
        blocks.push({ kind: "text", text: t });
      } else {
        pushText(blocks, t);
      }
    }

    return { adapter: "codex", blocks, liveStatus };
  },
};

function cleanBoxTableRow(line: string): string | null {
  const t = line.trim();
  if (/^[┌├└╭╰╞╠╚][─━═┬┼┴┐┤┘╮╯]+$/.test(t)) return null;
  if (!t.startsWith("│") || !t.endsWith("│")) return null;
  const cells = t
    .slice(1, -1)
    .split("│")
    .map((c) => c.trim())
    .filter(Boolean);
  return cells.length ? cells.join(" · ") : null;
}

/** Claude Code adapter: strips composer rules, empty prompt, permission footer, cleans tables, hc notes, and bullet lists. */
export const ClaudeTranscriptAdapter: AgentTranscriptAdapter = {
  id: "claude-code",
  matches(app: string | null, raw: string): boolean {
    if (app && /claude/i.test(app)) return true;
    return /bypass permissions|shift\+tab to cycle|Update available!\s*Run:\s*mise upgrade claude/i.test(raw);
  },
  parse(raw: string): ParsedTranscript {
    const lines = stripAnsi(raw).split("\n");
    const blocks: TranscriptBlock[] = [];
    let liveStatus: string | null = null;
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const t = line.trim();

      if (t.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        pushCode(blocks, line);
        continue;
      }
      if (!t) continue;

      if (
        isRuleLine(line) ||
        t === "❯" ||
        t === ">" ||
        /bypass permissions/i.test(t) ||
        /shift\+tab to cycle/i.test(t) ||
        /^Update available!\s*Run:/i.test(t) ||
        /^\(esc to interrupt\)$/i.test(t) ||
        /^\[hc\]\s+only its screen:/i.test(t)
      ) {
        continue;
      }

      const hc = consumeHcMessage(lines, i);
      if (hc) {
        blocks.push(hc.message);
        i = hc.endIndex;
        continue;
      }

      const statusMatch = t.match(/^[✻✽✶✳*]\s+(.+)$/);
      if (statusMatch) {
        const text = statusMatch[1]!.replace(/[•·]?\s*esc to interrupt/gi, "").trim();
        const isDone = /\bdone\b|\bcooked for\b|\bbrewed for\b|\bcogitated for\b|\bchurned for\b|\bbaked for\b|\bworked for\b/i.test(text);
        if (isDone) {
          blocks.push({ kind: "status", text, working: false });
        } else if (!t.startsWith("* ")) {
          liveStatus = text;
        }
        if (isDone || !t.startsWith("* ")) continue;
      }

      if (/^[┌├└╭╰╞╠╚]/.test(t) && /[─━═]/.test(t)) continue;
      if (t.startsWith("│") && t.endsWith("│")) {
        const row = cleanBoxTableRow(line);
        if (row) blocks.push({ kind: "text", text: row });
        continue;
      }

      const promptMatch = t.match(/^[❯>]\s+(.+)$/);
      if (promptMatch) {
        const parts = [promptMatch[1]!.trim()];
        while (i + 1 < lines.length && isContinuation(lines[i + 1]!)) {
          const cont = lines[i + 1]!.trim();
          if (!cont || /^[●❯✻✽│]|^<hc\b/i.test(cont)) break;
          parts.push(cont);
          i++;
        }
        blocks.push({ kind: "prompt", text: parts.join(" ") });
        continue;
      }

      const callMatch = t.match(/^●\s+((?:Update|Bash|Read|Edit|Write|Glob|Grep|Search|Task|WebFetch|Fetch)\([^)]*\).*)$/);
      const summaryToolMatch = /^(?:Read|Ran|Edited|Updated|Searched)\s+\d+\s+(?:file|command|shell|match)/i.test(t);
      if (callMatch || summaryToolMatch) {
        const summary = (callMatch ? callMatch[1]! : t).trim();
        const details: string[] = [];
        while (i + 1 < lines.length) {
          const nt = lines[i + 1]!.trim();
          if (nt.startsWith("⎿")) {
            details.push(nt.replace(/^⎿\s*/, "").trim());
            i++;
            continue;
          }
          break;
        }
        const detail = details.length ? details.join("\n") : undefined;
        blocks.push({
          kind: "tool",
          summary,
          ...(detail ? { detail } : {}),
          tone: inferToolTone(detail ? `${summary} ${detail}` : summary),
        });
        continue;
      }

      if (isDiffLine(lines, i, line, blocks[blocks.length - 1]?.kind)) {
        pushCode(blocks, line.trimEnd());
        continue;
      }

      const bulletMatch = t.match(/^●\s+(.+)$/);
      if (bulletMatch) {
        const parts = [bulletMatch[1]!.trim()];
        while (i + 1 < lines.length && isContinuation(lines[i + 1]!)) {
          const next = lines[i + 1]!;
          const nt = next.trim();
          if (!nt || /^[●❯✻✽│\-\d+\.]|^<hc\b/i.test(nt) || PLUS_DIFF_LINE.test(next)) break;
          parts.push(nt);
          i++;
        }
        blocks.push({ kind: "text", text: parts.join(" ") });
        continue;
      }

      const listBullet = parseBulletLine(line, true);
      if (listBullet) {
        const { item, endIdx } = collectBulletItem(lines, i, listBullet, /^[●❯✻✽│]|^<hc\b/i);
        pushListItem(blocks, item);
        i = endIdx;
        continue;
      }

      if (i > 0 && !lines[i - 1]!.trim()) {
        blocks.push({ kind: "text", text: t });
      } else {
        pushText(blocks, t);
      }
    }

    return { adapter: "claude-code", blocks, liveStatus };
  },
};

/** Antigravity (AGY) CLI adapter: strips rules, shortcut/model footers, banner art, and groups thoughts, tools, hc notes, and lists. */
export const AgyTranscriptAdapter: AgentTranscriptAdapter = {
  id: "antigravity",
  matches(app: string | null, raw: string): boolean {
    if (app && /^(?:antigravity|agy)$/i.test(app.trim())) return true;
    if (app && /antigravity|agy/i.test(app)) return true;
    return /accept-edits\s*·\s*Gemini|Press up to edit queued messages/i.test(raw);
  },
  parse(raw: string): ParsedTranscript {
    const lines = stripAnsi(raw).split("\n");
    const blocks: TranscriptBlock[] = [];
    let liveStatus: string | null = null;
    let inFence = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const t = line.trim();

      if (t.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        pushCode(blocks, line);
        continue;
      }
      if (!t) continue;

      if (
        isRuleLine(line) ||
        t === ">" ||
        /^\?\s*for shortcuts/i.test(t) ||
        /accept-edits\s*·\s*Gemini/i.test(t) ||
        /Press up to edit queued messages/i.test(t) ||
        /^└\s*Tip:\s*/i.test(t) ||
        /^●\s*\[\d{2}:\d{2}:\d{2}\].*timer running/i.test(t) ||
        /^\[hc\]\s+only its screen:/i.test(t) ||
        /^[└├]\s*[✓○●]/.test(t) ||
        /^✓\s+\S/.test(t) ||
        /^○\s+(?!Thought\b)\S/.test(t)
      ) {
        continue;
      }

      const hc = consumeHcMessage(lines, i);
      if (hc) {
        blocks.push(hc.message);
        i = hc.endIndex;
        continue;
      }

      const spinMatch = t.match(BRAILLE_SPINNER);
      if (spinMatch) {
        liveStatus = spinMatch[1]!.trim();
        continue;
      }

      const promptMatch = t.match(/^>\s+(.+)$/);
      if (promptMatch) {
        const parts = [promptMatch[1]!.trim()];
        while (i + 1 < lines.length && isContinuation(lines[i + 1]!)) {
          const cont = lines[i + 1]!.trim();
          if (!cont || /^[○●▸>]|^<hc\b/i.test(cont)) break;
          parts.push(cont);
          i++;
        }
        blocks.push({ kind: "prompt", text: parts.join(" ") });
        continue;
      }

      const agyToolMatch = t.match(/^(?:[▸○]\s*(Thought for\b.*)|●\s*((?:Explored|Ran|Running|Edited|Editing|Read|Reading|Updated|Wrote|Writing|Searched|Searching|Checked|Checking)\b.*)|▸\s*(.+))$/);
      if (agyToolMatch) {
        const summary = (agyToolMatch[1] ?? agyToolMatch[2] ?? agyToolMatch[3] ?? "")
          .replace(/\s*\(ctrl\+o to expand\)\s*$/i, "")
          .replace(/\s*\(alt\+m to send immediately\)\s*$/i, "")
          .trim();
        blocks.push({ kind: "tool", summary, tone: inferToolTone(summary) });
        continue;
      }

      if (isDiffLine(lines, i, line, blocks[blocks.length - 1]?.kind)) {
        pushCode(blocks, line.trimEnd());
        continue;
      }

      const listBullet = parseBulletLine(line, true);
      if (listBullet) {
        const { item, endIdx } = collectBulletItem(lines, i, listBullet, /^[○●▸>]|^<hc\b/i);
        pushListItem(blocks, item);
        i = endIdx;
        continue;
      }

      if (i > 0 && !lines[i - 1]!.trim()) {
        blocks.push({ kind: "text", text: t });
      } else {
        pushText(blocks, t);
      }
    }

    return { adapter: "antigravity", blocks, liveStatus };
  },
};

/** OpenCode CLI adapter: strips box-drawing borders and status footer chrome into clean blocks, hc notes, and lists. */
export const OpenCodeTranscriptAdapter: AgentTranscriptAdapter = {
  id: "opencode",
  matches(app: string | null, raw: string): boolean {
    if (app && /opencode/i.test(app)) return true;
    return /opencode\s+v?\d|ctrl\+p\s+commands|tab\s+switch agent/i.test(raw);
  },
  parse(raw: string): ParsedTranscript {
    const rawLines = stripAnsi(raw).split("\n");
    const unwrappedLines = rawLines.map((l) => l.replace(/^\s*[│┃]\s?/, "").replace(/\s?[│┃]\s*$/, ""));
    const blocks: TranscriptBlock[] = [];
    let liveStatus: string | null = null;
    let inFence = false;

    for (let i = 0; i < unwrappedLines.length; i++) {
      const unwrapped = unwrappedLines[i]!;
      const t = unwrapped.trim();

      if (t.startsWith("```")) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        pushCode(blocks, unwrapped);
        continue;
      }
      if (!t) continue;

      if (
        isRuleLine(unwrapped) ||
        t === ">" ||
        t === "❯" ||
        /ctrl\+p\s+commands/i.test(t) ||
        /tab\s+switch agent/i.test(t) ||
        /esc\s+(?:to\s+)?interrupt/i.test(t) ||
        /^opencode\s+v?\d/i.test(t) ||
        /^\[hc\]\s+only its screen:/i.test(t)
      ) {
        continue;
      }

      const hc = consumeHcMessage(unwrappedLines, i);
      if (hc) {
        blocks.push(hc.message);
        i = hc.endIndex;
        continue;
      }

      const spinMatch = t.match(BRAILLE_SPINNER);
      if (spinMatch) {
        liveStatus = spinMatch[1]!.trim();
        continue;
      }

      const promptMatch = t.match(/^[>❯]\s+(.+)$/);
      if (promptMatch) {
        blocks.push({ kind: "prompt", text: promptMatch[1]!.trim() });
        continue;
      }

      const toolMatch = t.match(/^(?:[▸►⚙]\s*(.+)|((?:Tool|Bash|Read|Edit|Write|Glob|Grep)\b[:(].*))$/);
      if (toolMatch) {
        const summary = (toolMatch[1] ?? toolMatch[2] ?? "").trim();
        blocks.push({ kind: "tool", summary, tone: inferToolTone(summary) });
        continue;
      }

      if (isDiffLine(unwrappedLines, i, unwrapped, blocks[blocks.length - 1]?.kind)) {
        pushCode(blocks, unwrapped.trimEnd());
        continue;
      }

      const listBullet = parseBulletLine(unwrapped, true);
      if (listBullet) {
        const { item, endIdx } = collectBulletItem(unwrappedLines, i, listBullet, /^[▸►⚙>❯]|^<hc\b/i);
        pushListItem(blocks, item);
        i = endIdx;
        continue;
      }

      if (i > 0 && !unwrappedLines[i - 1]!.trim()) {
        blocks.push({ kind: "text", text: t });
      } else {
        pushText(blocks, t);
      }
    }

    return { adapter: "opencode", blocks, liveStatus };
  },
};

export const TRANSCRIPT_ADAPTERS: readonly AgentTranscriptAdapter[] = [
  CodexTranscriptAdapter,
  ClaudeTranscriptAdapter,
  AgyTranscriptAdapter,
  OpenCodeTranscriptAdapter,
];

export function getTranscriptAdapter(id: AgentAdapterId): AgentTranscriptAdapter {
  switch (id) {
    case "codex":
      return CodexTranscriptAdapter;
    case "claude-code":
      return ClaudeTranscriptAdapter;
    case "antigravity":
      return AgyTranscriptAdapter;
    case "opencode":
      return OpenCodeTranscriptAdapter;
    default: {
      const _exhaustive: never = id;
      return _exhaustive;
    }
  }
}

export function parseTranscript(adapterId: AgentAdapterId, raw: string): ParsedTranscript {
  return getTranscriptAdapter(adapterId).parse(raw);
}
