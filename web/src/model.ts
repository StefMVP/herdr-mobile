// Pure view-model helpers (unit-tested).
import { threadKind, type ThreadPhase } from "../../shared/activity.js";
export type T = {
  a: string; name: string | null; title: string; cwd: string; live: boolean;
  st: string | null; msg: string | null; peek?: string; app: string | null; turn: number; seen: number | null; pin: boolean;
  space: string | null; taskSpace?: string | null; tab: string | null; role: string | null; parent: string | null; lead?: boolean; branch?: string | null;
  cols: number; rows: number; created: number; changed: number; subs?: string[]; active?: number; phase?: ThreadPhase;
};
export type Node = { d?: "row" | "column"; c?: Node[]; t?: string; w?: number };
export type Space = { id: string; name: string; folder: string; tabs: { id: string; name: string; root: Node }[] };
export type BotStatus =
  | { kind: "never_run" }
  | { kind: "quiet"; at: number }
  | { kind: "notified"; at: number; unread: boolean }
  | { kind: "error"; at: number; unread: boolean }
  | { kind: "other"; outcome: string; at: number; unread: boolean };

export type Bot = {
  name: string;
  space: string;
  unread: boolean;
  summary: string;
  at: number;
  outcome: string | null;
  status?: BotStatus;
};

export function botStatusLabel(bot: Bot): string {
  const status: BotStatus = bot.status ?? (
    !bot.outcome ? { kind: "never_run" }
      : bot.outcome === "quiet" ? { kind: "quiet", at: bot.at }
      : bot.outcome === "notify" ? { kind: "notified", at: bot.at, unread: bot.unread }
      : bot.outcome === "error" || bot.outcome === "failed" ? { kind: "error", at: bot.at, unread: bot.unread }
      : { kind: "other", outcome: bot.outcome, at: bot.at, unread: bot.unread }
  );
  switch (status.kind) {
    case "never_run": return "Not run yet";
    case "quiet": return "Quiet";
    case "notified": return "Notified";
    case "error": return "Failed";
    case "other": return status.outcome;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}
export type State = { up: boolean; core: string | null; at: number; spaces: Space[]; terminals: T[]; bots?: Bot[]; active?: Record<string, number> };
export type Kind = "needs" | "done" | "working" | "idle";

/**
 * Herdr status labels, with forks and background agents (subs) read as the desktop's treeStatus:
 * blocked anywhere needs you; then its own unread reply; then working, its own or a sub's.
 */
export function kindOf(t: T): Kind {
  const done = t.seen == null ? t.st === "done" : t.turn > t.seen;
  const own = t.st === "idle" || t.st === "done" ? (done ? "done" : "idle") : t.st;
  const kind = threadKind(own, t.subs ?? []);
  return kind === "blocked" ? "needs" : kind ?? "idle";
}

export function disconnectedState(state: State): State {
  const terminals = state.terminals.map(t => ({
    ...t, st: null, active: 0, subs: [], phase: "unavailable" as const,
  }));
  return { ...state, up: false, active: {}, terminals };
}

export function isAgent(t: T) { return t.st != null; }

/** Bot spaces (herdr-bot) stay out of the inbox and the spaces list; the Bots tab shows them. */
export function botSpaceIds(s: State): Set<string> { return new Set((s.bots ?? []).map((b) => b.space)); }
export function userSpaces(s: State): Space[] { const b = botSpaceIds(s); return s.spaces.filter((sp) => !b.has(sp.id)); }
/** Terminals outside bot spaces. */
export function userTerminals(s: State): T[] {
  const b = botSpaceIds(s);
  if (!b.size) return s.terminals;
  const out = new Set(s.spaces.filter((sp) => b.has(sp.id)).flatMap((sp) => spaceTerminals(s, sp).map((t) => t.a)));
  return s.terminals.filter((t) => !out.has(t.a));
}

export function terminalsIn(n: Node, out: string[] = []): string[] {
  if (n.t) out.push(n.t);
  for (const c of n.c ?? []) terminalsIn(c, out);
  return out;
}

function localAddr(addr: string | null | undefined): string | null {
  if (!addr) return null;
  const i = addr.lastIndexOf("/");
  return i >= 0 ? addr.slice(i + 1) : addr;
}

/** Resolve which space owns each terminal: layout pane > herdr.space > taskSpace > ancestor parent chain. */
function terminalSpaceMap(s: State): Map<string, string> {
  const byAddr = new Map(s.terminals.map((t) => [t.a, t]));
  const spaceIds = new Set(s.spaces.map((sp) => sp.id));
  const owner = new Map<string, string>();
  for (const sp of s.spaces) {
    for (const tab of sp.tabs) {
      for (const addr of terminalsIn(tab.root)) owner.set(localAddr(addr) ?? addr, sp.id);
    }
  }
  for (const t of s.terminals) {
    if (owner.has(t.a)) continue;
    const direct = t.space ?? t.taskSpace ?? null;
    if (direct && spaceIds.has(direct)) owner.set(t.a, direct);
  }
  for (const t of s.terminals) {
    if (owner.has(t.a)) continue;
    const seen = new Set<string>();
    let cur: string | null = t.a;
    let found: string | undefined;
    while (cur && !seen.has(cur)) {
      if (owner.has(cur)) { found = owner.get(cur); break; }
      seen.add(cur);
      const node = byAddr.get(cur);
      cur = localAddr(node?.parent);
    }
    if (found) for (const addr of seen) owner.set(addr, found);
  }
  return owner;
}

/** Where a terminal sits: its space and tab, by layout first, then label or ancestor space. */
export function placeOf(s: State, t: T): { space?: Space; tab?: { id: string; name: string } } {
  for (const sp of s.spaces) {
    for (const tab of sp.tabs) if (terminalsIn(tab.root).includes(t.a)) return { space: sp, tab };
  }
  const resolved = t.space ?? t.taskSpace ?? terminalSpaceMap(s).get(t.a);
  const space = resolved ? s.spaces.find((x) => x.id === resolved) : undefined;
  return { space, tab: space?.tabs.find((x) => x.id === t.tab) };
}

/** True when a terminal belongs to a space (via parent or task label) without being mounted as a tab/pane. */
export function isUnattachedChild(s: State, t: T): boolean {
  if (t.space) return false;
  for (const sp of s.spaces) {
    for (const tab of sp.tabs) if (terminalsIn(tab.root).includes(t.a)) return false;
  }
  return terminalSpaceMap(s).has(t.a);
}

export function labelOf(s: State, t: T): string {
  const { space, tab } = placeOf(s, t);
  const tabName = tab && !/^\d+$/.test(tab.name) ? tab.name.replace(/^Brief:\s*/, "").replace(/`/g, "") : "";
  if (space) return tabName ? `${space.name} · ${tabName}` : space.name;
  return t.name ?? t.title ?? t.cwd.split("/").pop() ?? t.a;
}

export type Row = { t: T; kind: Kind; kids: T[] };
const URGENT: Kind[] = ["needs", "done", "working", "idle"];

/** The main terminal of a space: a lead by label, else the first pane of the first tab, else the oldest. */
export function leadOf(s: State, sp: Space): T | undefined {
  const members = spaceTerminals(s, sp);
  const byAddr = new Map(members.map((t) => [t.a, t]));
  return members.find((t) => t.lead)
    ?? sp.tabs.flatMap((tab) => terminalsIn(tab.root)).map((a) => byAddr.get(a)).find((t) => t && isAgent(t))
    ?? [...members].sort((a, b) => a.created - b.created)[0];
}

/**
 * Inbox rows. "all": every top-level agent; helpers fold into their parent.
 * "leads": one row per space (its lead), and the other agents of the space count as its helpers.
 * A row takes the most urgent kind of its group.
 */
export function inbox(s: State, q = "", mode: "all" | "leads" = "all"): Row[] {
  const agents = userTerminals(s).filter(isAgent);
  const ql = q.trim().toLowerCase();
  const match = (t: T) => !ql || [labelOf(s, t), t.msg, t.app, t.cwd, t.a, t.title, t.name, t.branch].some((x) => x?.toLowerCase().includes(ql));
  const byAddr = new Map(agents.map((t) => [t.a, t]));
  const parentOf = (t: T) => { const p = t.parent?.split("/").pop(); return p && byAddr.has(p) && p !== t.a ? p : null; };
  const groups: { t: T; kids: T[] }[] = [];
  const taken = new Set<string>();
  if (mode === "leads") {
    for (const sp of userSpaces(s)) {
      const lead = leadOf(s, sp);
      const members = spaceTerminals(s, sp).filter(isAgent);
      if (!lead || !members.length) continue;
      const head = isAgent(lead) ? lead : members[0];
      const kids = members.filter((t) => t.a !== head.a);
      groups.push({ t: head, kids });
      for (const t of members) taken.add(t.a);
    }
  }
  for (const t of agents) {
    if (taken.has(t.a) || parentOf(t)) continue;
    groups.push({ t, kids: agents.filter((k) => parentOf(k) === t.a && !taken.has(k.a)) });
  }
  if (mode === "leads") for (const g of groups) {
    // helpers of members also count for the lead
    const inGroup = new Set([g.t.a, ...g.kids.map((k) => k.a)]);
    for (const t of agents) if (!inGroup.has(t.a) && parentOf(t) && inGroup.has(parentOf(t)!) && !taken.has(t.a)) { g.kids.push(t); inGroup.add(t.a); }
  }
  const rows: Row[] = [];
  for (const { t, kids } of groups) {
    if (!match(t) && !kids.some(match)) continue;
    rows.push({ t, kind: URGENT.find((k) => [t, ...kids].some((x) => kindOf(x) === k))!, kids });
  }
  const rank = (r: Row) => URGENT.indexOf(r.kind);
  return rows.sort((a, b) => Number(b.t.pin) - Number(a.t.pin) || rank(a) - rank(b) || b.t.changed - a.t.changed);
}

/** Two-part row title like the Herdr app: project (space or repo) and what it is doing. */
export function rowTitle(s: State, t: T): { project: string; task: string } {
  const { space, tab } = placeOf(s, t);
  const parts = t.cwd.split("/");
  const wt = parts.indexOf(".worktrees");
  const project = space?.name ?? (wt > 0 ? parts[wt - 1] : parts.pop() || t.a);
  const tabName = tab && !/^\d+$/.test(tab.name) ? tab.name.replace(/^Brief:\s*/, "").replace(/`/g, "") : "";
  const title = t.title && !/^\S+@\S+:/.test(t.title) && t.title.toLowerCase() !== (t.app ?? "").toLowerCase() ? t.title : "";
  const msg = (t.msg ?? "").replace(/\*\*|__|`/g, "").split(/(?<=[.!?])\s/)[0];
  return { project, task: tabName || title || (wt > 0 ? parts[wt + 1] ?? "" : "") || msg };
}

export const activeInSpace = (state: State, id: string) => state.active?.[id] ?? 0;

export function counts(s: State, ts = s.terminals) {
  const c: Record<Kind, number> = { needs: 0, done: 0, working: 0, idle: 0 };
  for (const t of ts) if (isAgent(t)) c[kindOf(t)]++;
  return c;
}

export function spaceTerminals(s: State, sp: Space): T[] {
  const owners = terminalSpaceMap(s);
  return s.terminals.filter((t) => owners.get(t.a) === sp.id);
}

export function ago(ms: number, now = Date.now()): string {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export type AgentOption = { label: string; cmd: string };
export type Me = { home: string | null; links: string[]; agents?: AgentOption[] };

/** Links an agent prints: home paths and the configured URL prefixes, as a path below home. */
export function homeLink(text: string, me: Me): string | null {
  if (!me.home) return null;
  const starts = [`file://${me.home}/`, `${me.home}/`, "~/", ...me.links];
  const m = text.match(new RegExp(`^(?:${starts.map(reEsc).join("|")})([^\\s"'<>)]+)$`));
  return m ? m[1] : null;
}

/** Finds links in terminal text: URLs, and files below home with a type the viewer opens. */
export function linkPattern(me: Me): RegExp {
  const files = me.home ? `|(?:file://)?${reEsc(me.home)}/[^\\s"'<>]+\\.(?:html?|md|png|jpe?g|pdf|webp|gif|svg)` : "";
  return new RegExp(`(https?://[^\\s"'<>]+${files})`, "g");
}

/** A route may name a terminal by address or by name; state may arrive after the view opens. */
export function findTerm(s: State, key: string): T | undefined {
  return s.terminals.find((x) => x.a === key || x.name === key);
}
export const AGENTS: readonly AgentOption[] = [
  { label: "Antigravity", cmd: "agy" },
  { label: "Claude Code", cmd: "claude" },
  { label: "Codex", cmd: "codex" },
  { label: "OpenCode", cmd: "opencode" },
  { label: "Cursor", cmd: "cursor-agent" },
  { label: "Pi", cmd: "pi" },
  { label: "Shell", cmd: "" },
] as const;

export type FolderList = {
  recent: { path: string; name: string }[];
  projects: { path: string; name: string }[];
};

export function matchFolders(list: FolderList, query: string) {
  const normalize = (value: string) => value.toLowerCase().replace(/[\s_-]+/g, "");
  const q = normalize(query);
  if (!q) return list.recent.length ? list.recent : list.projects;
  const seen = new Set<string>();
  return [...list.recent, ...list.projects].filter(({ path, name }) => {
    if (seen.has(path)) return false;
    seen.add(path);
    return normalize(name).includes(q) || (query.includes("/") && normalize(path).includes(q.replace(/^~/, "")));
  });
}
