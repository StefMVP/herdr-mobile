import type { Core, Terminal } from "./core.ts";
import { branchOf } from "./app.ts";
import type { Bot } from "./bots.ts";
import { activityScreens, screenTarget } from "./activity.ts";
import { countBySpace, displayStatus, interactiveApp, recordStatus, threadActivity, workingRecords, workingUnits } from "../shared/activity.js";
import type { AgentReport, Observation, ThreadPhase } from "../shared/activity.js";

export type SlimTerminal = {
  a: string; name: string | null; title: string; cwd: string; live: boolean;
  st: string | null; msg: string | null; peek?: string; app: string | null; turn: number; seen: number | null; pin: boolean;
  space: string | null; taskSpace: string | null; tab: string | null; role: string | null; parent: string | null; lead: boolean; branch: string | null;
  cols: number; rows: number; created: number; changed: number;
  /** Words of its in-process forks and background agents (core `records`), as the desktop tree reads sub-agents. */
  subs: string[]; active: number; phase: ThreadPhase;
};

/** Words of records, plus the forks on its screen that records do not list as working. */
export function subsOf(t: Terminal, onScreen = 0): string[] {
  const subs = Object.values<AgentReport | null>(t.records ?? {}).map(recordStatus);
  const more = onScreen - workingRecords(t.records);
  return more > 0 ? [...subs, ...Array(more).fill("working")] : subs;
}

export function slimTerminal(t: Terminal, screen: Observation | null = null, connected = true, peek?: string): SlimTerminal {
  const live = screenTarget(t).live;
  const thread = threadActivity({
    live: connected && live, agent: !!(t.status || interactiveApp(t.foreground?.name)),
    reported: t.status?.state, report: t.status, records: t.records,
  }, screen);
  const l = t.labels ?? {};
  const seen = l["herdr.seen"] != null && /^\d+$/.test(l["herdr.seen"]) ? Number(l["herdr.seen"]) : null;
  return {
    a: t.address, name: t.name ?? null, title: t.title ?? "", cwd: t.cwd ?? "", live,
    st: displayStatus(thread.phase), phase: thread.phase,
    msg: t.status?.msg ?? null, ...(peek ? { peek } : {}),
    app: screen?.app ?? interactiveApp(t.foreground?.name) ?? t.status?.app ?? t.foreground?.name ?? null,
    turn: t.turn ?? 0, seen, pin: !!l["herdr.pinned"],
    space: l["herdr.space"] || null,
    taskSpace: l["herdr.task.space"] || l["herdr.lead.space"] || null,
    tab: l["herdr.tab"] || null, role: l["herdr.role"] ?? null, parent: t.parent ?? null,
    lead: l["herdr.role"] === "coordinator" || l["herdr.role"] === "lead" || !!l["herdr.lead.space"], branch: branchOf(t.cwd ?? ""),
    cols: t.cols ?? 80, rows: t.rows ?? 24, created: t.created_ms ?? 0, changed: t.status_ms ?? t.created_ms ?? 0,
    subs: thread.phase === "unavailable" ? [] : subsOf(t, screen?.forks ?? 0),
    active: workingUnits(thread),
  };
}

type Node = { type: string; children?: Node[]; content?: { terminal?: string }; size?: any };
export type SlimNode = { d?: "row" | "column"; c?: SlimNode[]; t?: string; w?: number };

function slimNode(n: Node): SlimNode {
  const w = typeof n.size?.fr === "number" ? n.size.fr : typeof n.size?.pct === "number" ? n.size.pct / 100 : undefined;
  if (n.type === "block") return { t: n.content?.terminal, ...(w ? { w } : {}) };
  return { d: n.type === "column" ? "column" : "row", c: (n.children ?? []).map(slimNode), ...(w ? { w } : {}) };
}

export function slimState(core: Core, peeks?: ReadonlyMap<string, string>, currentBots: readonly Bot[] = []) {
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
    const terminal = t.state === "live" ? slimTerminal(t, core.up ? activityScreens.get(screenTarget(t), at) : null, core.up, peeks?.get(t.address)) : null;
    if (terminal) terminals.push(terminal);
    const address = localAddress(t.address);
    counts.push({
      address, parent: t.parent ? localAddress(t.parent) : null, paneSpace: paneOwners.get(address),
      labelSpace: t.labels?.["herdr.space"] ?? t.labels?.["herdr.task.space"] ?? t.labels?.["herdr.lead.space"],
      units: terminal?.active ?? 0,
    });
  }
  return { up: core.up, core: name, at, spaces, terminals, bots: [...currentBots],
    active: Object.fromEntries(countBySpace(spaces, counts)) };
}
