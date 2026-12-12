// Pure Port & Adapter for parsing <hc from="...">...</hc> inter-agent messages.

export type HcMessageTone = "neutral" | "good" | "bad";

export type HcMessage = {
  readonly kind: "hc";
  readonly fromId: string | null;
  readonly fromName: string;
  readonly body: string;
  readonly paths: string[];
  readonly tone: HcMessageTone;
  readonly badge: "REJECT" | "blocked" | "done" | "question" | "";
};

export interface HcMessageParserPort {
  parseTag(raw: string): HcMessage | null;
  consumeLines(lines: readonly string[], startIndex: number): { message: HcMessage; endIndex: number } | null;
}

const HC_OPEN_RE = /^(?:[❯>›]\s*)?<hc(?:\s+from=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?\s*>(.*)$/i;
const HC_CLOSE_RE = /<\/hc>/i;
const REPORT_PATH_RE = /(?:~|\/(?:home|Users)\/[^\s"'<>|]+|\/[^\s"'<>|]+\/reports)\/[^\s"'<>|]+\.(?:md|html|htm|png|pdf|csv)\b/gi;
const LONG_HASH_RE = /\b([0-9a-f]{8})[0-9a-f]{32,56}\b/g;
const HOME_PREFIX_RE = /\/(?:home|Users)\/[a-zA-Z0-9._-]+\//g;

/** Shortens bare 40–64 char Git/SHA-256 hashes and home-dir prefixes for clean single-column reading. */
export function compactDisplayText(text: string): string {
  return text.replace(LONG_HASH_RE, "$1…").replace(HOME_PREFIX_RE, "~/");
}

function inferHcToneAndBadge(text: string): { tone: HcMessageTone; badge: HcMessage["badge"] } {
  const s = text.toLowerCase();
  if (/\breject(?:ed)?\b/.test(s)) return { tone: "bad", badge: "REJECT" };
  if (/\b(?:blocked|failed|failure|error|crashed|panic|timed?\s*out)\b/.test(s)) {
    return { tone: "bad", badge: "blocked" };
  }
  if (/\b(?:accept(?:ed)?|cleared|done|landed|completed|passed|pass\b|deployed|green|merged|verified|ready)\b/.test(s)) {
    return { tone: "good", badge: "done" };
  }
  if (/\?\s*$/.test(text.trim())) return { tone: "neutral", badge: "question" };
  return { tone: "neutral", badge: "" };
}

function splitSender(rawFrom: string | undefined): { fromId: string | null; fromName: string } {
  const trimmed = (rawFrom ?? "").trim();
  if (!trimmed) return { fromId: null, fromName: "herdr" };
  const match = trimmed.match(/^((?:[a-z0-9_-]+\/)?t[a-z0-9]+)\s+(.+)$/i);
  if (match) {
    return { fromId: match[1]!.trim(), fromName: match[2]!.trim() };
  }
  return { fromId: null, fromName: trimmed };
}

function extractPathsAndBody(rawBody: string): { body: string; paths: string[] } {
  const paths: string[] = [];
  const seen = new Set<string>();
  const cleaned = rawBody
    .replace(REPORT_PATH_RE, (m) => {
      const normalized = m.replace(/[.,;:)\]]+$/, "");
      if (!seen.has(normalized)) {
        seen.add(normalized);
        paths.push(normalized);
      }
      return "";
    })
    .replace(/\s*\|\s*(?:Report|Public review)\s*:\s*(?=$|\|)/gi, "")
    .replace(/(?:^|\s)(?:Report|Public review)\s*:\s*$/gi, "")
    .replace(/\s*\|\s*$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return { body: compactDisplayText(cleaned || rawBody.trim()), paths };
}

export function isLikelyHcOpeningLine(line: string): boolean {
  const trimmed = line.trim();
  if (!HC_OPEN_RE.test(trimmed)) return false;
  return /\bfrom=/i.test(trimmed) || HC_CLOSE_RE.test(trimmed) || /^(?:[❯>›]\s*)?<hc>\s*(?:t[a-z0-9]+\b|\S+\s+is\s+blocked)/i.test(trimmed);
}

export function parseHcTag(raw: string): HcMessage | null {
  const trimmed = raw.trim();
  const open = trimmed.match(HC_OPEN_RE);
  if (!open) return null;
  const fromAttr = open[1] ?? open[2] ?? open[3];
  const rest = open[4] ?? "";
  const closeIdx = rest.search(HC_CLOSE_RE);
  const inner = closeIdx >= 0 ? rest.slice(0, closeIdx) : rest;
  const { fromId, fromName } = splitSender(fromAttr);
  const { body, paths } = extractPathsAndBody(inner);
  if (!body && !paths.length) return null;
  const { tone, badge } = inferHcToneAndBadge(`${fromName} ${body}`);
  return {
    kind: "hc",
    fromId,
    fromName,
    body,
    paths,
    tone,
    badge,
  };
}

/**
 * Consumes a single-line or multi-line `<hc ...>...</hc>` message starting at `startIndex`.
 * Handles wrapped terminal lines cleanly and stops at `</hc>` (or bounded fallback).
 */
export function consumeHcMessage(
  lines: readonly string[],
  startIndex: number,
  maxSpan = 20,
): { message: HcMessage; endIndex: number; isQueued: boolean } | null {
  const first = (lines[startIndex] ?? "").trim();
  if (!isLikelyHcOpeningLine(first)) return null;

  let combined = first;
  let endIndex = startIndex;
  if (!HC_CLOSE_RE.test(first)) {
    const limit = Math.min(lines.length - 1, startIndex + maxSpan);
    for (let i = startIndex + 1; i <= limit; i++) {
      const next = (lines[i] ?? "").trim();
      if (!next) continue;
      if (isLikelyHcOpeningLine(next)) break;
      combined = `${combined} ${next}`;
      endIndex = i;
      if (HC_CLOSE_RE.test(next)) break;
    }
  }

  let isQueued = false;
  if (endIndex + 1 < lines.length && /\bctrl\+enter\s+to\s+send\s+now\b/i.test(lines[endIndex + 1] ?? "")) {
    isQueued = true;
    endIndex += 1;
  }

  const message = parseHcTag(combined);
  if (!message) return null;
  return { message, endIndex, isQueued };
}

/** Formats an `<hc ...>` line cleanly for single-line previews (e.g. Inbox peek). */
export function cleanHcSnippet(text: string): string {
  const parsed = parseHcTag(text);
  if (parsed) {
    const tag = parsed.badge === "REJECT" || parsed.badge === "blocked" ? `${parsed.badge} · ` : "";
    return `${tag}${parsed.fromName}: ${parsed.body}`.trim();
  }
  return compactDisplayText(text.replace(/<\/?hc(?:\s+[^>]*)?>/gi, "").replace(/\s+/g, " ").trim());
}

export const DefaultHcMessageAdapter: HcMessageParserPort = {
  parseTag: parseHcTag,
  consumeLines: consumeHcMessage,
};
