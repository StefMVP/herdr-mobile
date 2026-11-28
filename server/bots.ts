// Herdr Bot spaces (herdr-bot state.json). The desktop app shows them apart from other spaces; so does this app.
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type Bot = { name: string; space: string; unread: boolean; summary: string; at: number; outcome: string | null };

export const BOTS_STATE = process.env.HM_BOTS_STATE ?? join(homedir(), ".local/share/herdr-bots/state.json");

/** Bots with a space, by name. A missing or broken file gives no bots. */
export function parseBots(text: string): Bot[] {
  let j: any;
  try { j = JSON.parse(text); } catch { return []; }
  return Object.entries(j?.bots ?? {}).flatMap(([name, b]: [string, any]) => typeof b?.space_id === "string" && b.space_id
    ? [{ name, space: b.space_id, unread: !!b.unread, summary: String(b.summary ?? ""), at: Date.parse(b.last_run_at ?? "") || 0, outcome: b.last_outcome ?? null }]
    : []).sort((a, b) => a.name.localeCompare(b.name));
}

let cache: { m: number; bots: Bot[] } = { m: -1, bots: [] };
/** Reads the file again only when it changed. Returns true when it changed. */
export function refreshBots(path = BOTS_STATE): boolean {
  const m = (() => { try { return statSync(path).mtimeMs; } catch { return 0; } })();
  if (m === cache.m) return false;
  cache = { m, bots: m ? parseBots(readFileSync(path, "utf8")) : [] };
  return true;
}
export const bots = () => cache.bots;
