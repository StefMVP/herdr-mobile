import { cleanHcSnippet, compactDisplayText } from "../shared/hc-message.ts";

// The newest thing an agent said (or a real attention blocker), taken from its screen for 1-line Inbox triage.
const CHROME = [
  /^[\s─━═╌┄\-│┃╭╮╰╯┌┐└┘├┤┬┴┼╪╫▔▁]*$/, // empty lines and box borders
  /^\s*[>›❯?│┃]/, // input box and hints
  /shortcuts|shift\+tab|ctrl\+[a-z] to|esc to interrupt|accept-edits|bypass permissions|Update available!\s*Run:/i,
  /^\s*[●○]\s*\[\d\d:\d\d/, // background task list
  /│.*│/, // table rows
  /^\s*(?:[└⎿]\s*)?Tip:/,
  /^\[hc\]\s+only its screen:/i,
  /^(?:›|>|❯)?\s*\[fleet-signal\]\s*\{/i,
  /^\s*\+\s*Show details$/i,
  /^\s*⋮\s*$/,
  /^\s*\d+\s+[+-]/, // inline diff lines (code + markdown)
  /^\s*⚠\s*(?:weekly limit|\d+\s+warning)/i,
  /^\s*GPT-[\w.-]+.*(?:·\s*~\/|medium|high|low)/i,
  /^\s*←\s*for agents\b|f2 to view$/i,
  /^\s*for\s+\d+s.*still watching"\}$/i,
];
const STATUS = /^\s*[○◐✻✶✢✳✽·…⎿└▸▶\u2800-\u28FF]|^\s*<hc(?:\s+from=|\/|>)/i;
const TOOL = /^\s*[●⏺•]\s*(?:…|\(|(?:Ran|Running|Explored|Read|Reading|Thought|Thinking|Bash|Edit|Edited|Added|Deleted|Write|Wrote|Update|Updated|Search|Searched|Task|Agent|Fetch|List|Grep|Glob|Called|Listed|Killed|Waiting|Working|Cooked|Worked|Brewed|Churned|Sautéed|Baked|Crunched)\b|\w+\()/;
const BULLET = /^\s*[●⏺•]\s+/;

export function lastSaid(screen: string): string {
  const rawLines = screen.split("\n").map((l) => l.replace(/\s+$/, ""));

  // 10x Attention-first triage: surface real blockers right in the Inbox 1-line summary.
  for (let i = rawLines.length - 1; i >= Math.max(0, rawLines.length - 25); i--) {
    const t = rawLines[i]!.trim();
    if (/^[•●]\s+Blocked by hook\b/i.test(t)) return "Blocked by hook";
    if (/^(?:Allow\s+(?:once|this|command)|Do you want to proceed|Proceed\?\s*\([yY]\/[nN]\))/i.test(t)) {
      return `Approval needed: ${t.slice(0, 120)}`;
    }
  }

  const lines = rawLines.filter((l) => !CHROME.some((re) => re.test(l)));
  const prose = (l: string) => !STATUS.test(l) && !TOOL.test(l) && (BULLET.test(l) || /^\s{1,4}\S/.test(l) || /^\S/.test(l));
  let end = lines.length - 1;
  while (end >= 0 && !prose(lines[end])) end--;
  if (end < 0) return "";
  let start = end;
  while (start > 0 && end - start < 5 && prose(lines[start - 1]) && !BULLET.test(lines[start])) start--;
  return compactDisplayText(cleanHcSnippet(lines.slice(start, end + 1).map((l) => l.replace(BULLET, "").trim()).join(" "))).slice(0, 280);
}
