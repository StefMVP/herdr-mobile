// Claude Code forks and background agents as its footer lists them under "● main".
// The core's records drop a fork while it waits on its own shell commands; the footer keeps it,
// so the screen is the source both Herdr apps read (the desktop's spaces-working mod has the same parser).
import type { Core } from "./core.ts";

export function screenForks(text: string): number {
  const lines = text.split("\n");
  let i = -1;
  for (let j = lines.length - 1; j >= 0; j--) if (/^\s*●\s+main\s*$/.test(lines[j])) { i = j; break; }
  if (i < 0) return 0;
  let n = 0;
  for (const l of lines.slice(i + 1)) {
    if (/^\s*[◯○◐●]\s+\S/.test(l)) n++;
    else if (l.trim()) break;
  }
  return n;
}

/** address -> forks on its screen, for live Claude Code terminals. */
export const forks = new Map<string, number>();

export async function pollForks(core: Core): Promise<boolean> {
  const want = [...core.terminals.values()].filter((t) => t.state === "live" && t.status?.app === "claude-code");
  const seen = new Set<string>();
  let changed = false;
  await Promise.all(want.map(async (t) => {
    seen.add(t.address);
    try {
      const r: any = await core.call("terminal.read", { terminal: t.address, lines: 0 }, 5000);
      const n = screenForks(String(r?.text ?? ""));
      if ((forks.get(t.address) ?? 0) !== n) { changed = true; n ? forks.set(t.address, n) : forks.delete(t.address); }
    } catch {}
  }));
  for (const a of [...forks.keys()]) if (!seen.has(a)) { forks.delete(a); changed = true; }
  return changed;
}
