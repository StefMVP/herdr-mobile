// Shared by the T3 desktop thread views.
import { shared } from "herdr";
import { displayStatus, recordStatus, threadKind } from "./activity.js";
import { desktopObservation, desktopThread, SCREEN_KEY } from "./desktop-activity.js";

function activity(t, shown) {
  const screen = desktopObservation(t, shared(SCREEN_KEY)?.[t.address], Date.now());
  return desktopThread(t, shown, screen);
}

export function ownStatus(word, address, all) {
  const t = all.find(k => k.address === address);
  if (!t) return word;
  const status = displayStatus(activity(t, word).phase);
  return status === "error" ? "blocked" : status;
}

// A child reports completion to its parent. Only the parent's reply needs to be read.
export function kidStatus(k, listed) {
  const status = displayStatus(activity(k, listed.get(k.address)).phase);
  return status === "error" ? "blocked" : status === "done" ? "idle" : status;
}

export function descendants(all, address) {
  const seen = new Set([address]);
  const found = [];
  function visit(parent) {
    for (const t of all) {
      if (t.parent !== parent || t.state !== "live" || seen.has(t.address)) continue;
      seen.add(t.address);
      found.push(t);
      visit(t.address);
    }
  }
  visit(address);
  return found;
}

export const treeStatus = threadKind;

export function forkWords(t) {
  if (!t) return [];
  const state = activity(t, undefined);
  if (state.phase === "unavailable" || state.phase === "not-agent") return [];
  const words = Object.values(t.records ?? {}).map(recordStatus);
  const more = state.forks - words.filter(word => word === "working").length;
  return more > 0 ? [...words, ...Array(more).fill("working")] : words;
}

export function subWords(all, listed, address) {
  const kids = descendants(all, address);
  return [...kids.map(k => kidStatus(k, listed)), ...[all.find(t => t.address === address), ...kids].flatMap(forkWords)];
}

export function subAgents(agentList, all) {
  const listed = new Map(agentList.map(a => [a.address, a.status]));
  return address => subWords(all, listed, address);
}
