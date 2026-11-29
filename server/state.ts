import type { Core, Terminal } from "./core.ts";
import { branchOf } from "./app.ts";
import { bots } from "./bots.ts";
import { activityScreens, screenTarget } from "./activity.ts";
import { countBySpace, effectiveStatus, interactiveApp, workingRecords, workingUnits } from "../shared/activity.js";
import type { Observation } from "../shared/activity.js";

export type SlimTerminal = {
  a: string; name: string | null; title: string; cwd: string; live: boolean;
  st: string | null; msg: string | null; app: string | null; turn: number; seen: number | null; pin: boolean;
  space: string | null; tab: string | null; role: string | null; parent: string | null; lead: boolean; branch: string | null;
  cols: number; rows: number; created: number; changed: number;
  /** Words of its in-process forks and background agents (core `records`), as the desktop tree reads sub-agents. */
  subs: string[]; active: number;
};

/** A sub-agent's word, as the desktop's kidStatus: error needs you; done is news only from its parent. */
export const subWord = (s: unknown) => (s === "error" ? "blocked" : s === "done" ? "idle" : String(s ?? "idle"));

/** Words of records, plus the forks on its screen that records do not list as working. */
export function subsOf(t: Terminal, onScreen = 0): string[] {
  const subs = Object.values<{ state?: unknown } | null>(t.records ?? {}).map(r => subWord(r?.state));
  const more = onScreen - workingRecords(t.records);
  return more > 0 ? [...subs, ...Array(more).fill("working")] : subs;
}

export function slimTerminal(t: Terminal, screen: Observation | null = null): SlimTerminal {
  const l = t.labels ?? {};
  const seen = l["herdr.seen"] != null && /^\d+$/.test(l["herdr.seen"]) ? Number(l["herdr.seen"]) : null;
  return {
    a: t.address, name: t.name ?? null, title: t.title ?? "", cwd: t.cwd ?? "", live: t.state === "live",
    st: effectiveStatus(null, t.status?.state, screen?.activity ?? "unknown"),
    msg: t.status?.msg ?? null,
    app: screen?.app ?? interactiveApp(t.foreground?.name) ?? t.status?.app ?? t.foreground?.name ?? null,
    turn: t.turn ?? 0, seen, pin: !!l["herdr.pinned"],
    space: l["herdr.space"] || null, tab: l["herdr.tab"] || null, role: l["herdr.role"] ?? null, parent: t.parent ?? null,
    lead: l["herdr.role"] === "coordinator" || l["herdr.role"] === "lead" || !!l["herdr.lead.space"], branch: branchOf(t.cwd ?? ""),
    cols: t.cols ?? 80, rows: t.rows ?? 24, created: t.created_ms ?? 0, changed: t.status_ms ?? t.created_ms ?? 0,
    subs: subsOf(t, screen?.forks ?? 0),
    active: workingUnits({
      live: t.state === "live", agent: !!(t.status || screen?.app || interactiveApp(t.foreground?.name)),
      reported: t.status?.state, records: t.records,
    }, screen),
  };
}

type Node = { type: string; children?: Node[]; content?: { terminal?: string }; size?: any };
export type SlimNode = { d?: "row" | "column"; c?: SlimNode[]; t?: string; w?: number };

function slimNode(n: Node): SlimNode {
  const w = typeof n.size?.fr === "number" ? n.size.fr : typeof n.size?.pct === "number" ? n.size.pct / 100 : undefined;
  if (n.type === "block") return { t: n.content?.terminal, ...(w ? { w } : {}) };
  return { d: n.type === "column" ? "column" : "row", c: (n.children ?? []).map(slimNode), ...(w ? { w } : {}) };
}

export function slimState(core: Core) {
  const spaces = (core.doc?.spaces ?? []).map((s: any) => ({
    id: s.id, name: s.name || s.folder?.split("/").pop() || "space", folder: s.folder ?? "",
    tabs: (s.tabs ?? []).map((t: any, i: number) => ({ id: t.id, name: t.name || String(i + 1), root: slimNode(t.root ?? { type: "row" }) })),
  }));
  const name: string | null = core.hello?.core?.name ?? null;
  const localAddress = (address: string) => name && address.startsWith(`${name}/`) ? address.slice(name.length + 1) : address;
  const paneOwners = new Map<string, string>();
  const addPanes = (node: SlimNode, space: string) => {
    if (node.t) paneOwners.set(localAddress(node.t), space);
    for (const child of node.c ?? []) addPanes(child, space);
  };
  for (const space of spaces) for (const tab of space.tabs) addPanes(tab.root, space.id);

  const counts = [];
  const terminals = [];
  const at = Date.now();
  for (const t of core.terminals.values()) {
    const terminal = t.state === "live" ? slimTerminal(t, core.up ? activityScreens.get(screenTarget(t), at) : null) : null;
    if (terminal) terminals.push(core.up ? terminal : { ...terminal, active: 0 });
    const address = localAddress(t.address);
    counts.push({
      address, parent: t.parent ? localAddress(t.parent) : null, paneSpace: paneOwners.get(address),
      labelSpace: t.labels?.["herdr.space"] ?? t.labels?.["herdr.task.space"] ?? t.labels?.["herdr.lead.space"],
      units: core.up ? terminal?.active ?? 0 : 0,
    });
  }
  return { up: core.up, core: name, at, spaces, terminals, bots: bots(),
    active: Object.fromEntries(countBySpace(spaces, counts)) };
}
