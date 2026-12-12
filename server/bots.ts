// Ports & Adapters for Herdr Bot spaces.
// Primary adapter reads `fleet snapshot --json` when bots are present in the snapshot;
// fallback adapter reads `~/.local/share/herdr-bots/state.json` (`HM_BOTS_STATE`).
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExecFn, ExecResult, WhichFn } from "./agent-catalog.ts";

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
  status: BotStatus;
};

export type BotSource = "fleet_snapshot" | "state_file";

export type BotProviderPhase =
  | { kind: "uninitialized" }
  | { kind: "ready"; source: BotSource; bots: readonly Bot[]; updatedAt: number }
  | {
      kind: "degraded";
      source: "state_file";
      bots: readonly Bot[];
      updatedAt: number;
      reason: string;
      retryPrimaryAt: number;
    };

export interface BotProvider {
  readonly source: BotSource;
  readonly phase: BotProviderPhase;
  list(): readonly Bot[];
  refresh(): Promise<boolean>;
}

export const BOTS_STATE = process.env.HM_BOTS_STATE ?? join(homedir(), ".local/share/herdr-bots/state.json");

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function classifyBotStatus(outcome: string | null, at: number, unread: boolean): BotStatus {
  if (!outcome) return { kind: "never_run" };
  switch (outcome) {
    case "quiet":
      return { kind: "quiet", at };
    case "notify":
      return { kind: "notified", at, unread };
    case "error":
    case "failed":
      return { kind: "error", at, unread };
    default:
      return { kind: "other", outcome, at, unread };
  }
}

function parseTimestamp(raw: unknown): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw) return Date.parse(raw) || 0;
  return 0;
}

function parseBotEntry(name: string, raw: unknown): Bot | null {
  if (!isRecord(raw)) return null;
  const spaceRaw = typeof raw.space_id === "string" ? raw.space_id : typeof raw.space === "string" ? raw.space : "";
  if (!spaceRaw) return null;
  const unread = Boolean(raw.unread);
  const summary = typeof raw.summary === "string" ? raw.summary : "";
  const at = parseTimestamp(raw.last_run_at ?? raw.at);
  const outcomeRaw = raw.last_outcome ?? raw.outcome;
  const outcome = typeof outcomeRaw === "string" && outcomeRaw.length > 0 ? outcomeRaw : null;
  return {
    name,
    space: spaceRaw,
    unread,
    summary,
    at,
    outcome,
    status: classifyBotStatus(outcome, at, unread),
  };
}

function parseBotCollection(botsRaw: unknown): Bot[] | null {
  if (Array.isArray(botsRaw)) {
    const out: Bot[] = [];
    for (const item of botsRaw) {
      if (!isRecord(item) || typeof item.name !== "string" || !item.name) continue;
      const bot = parseBotEntry(item.name, item);
      if (bot) out.push(bot);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  if (isRecord(botsRaw)) {
    const out: Bot[] = [];
    for (const [name, entry] of Object.entries(botsRaw)) {
      const bot = parseBotEntry(name, entry);
      if (bot) out.push(bot);
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  return null;
}

/** Bots with a space, by name. A missing or broken file gives no bots. */
export function parseBots(text: string): Bot[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  return parseBotCollection(parsed.bots) ?? [];
}

/** Parse bots from a `fleet snapshot --json` object. Returns null if `bots` is not present. */
export function parseBotsFromSnapshot(raw: unknown): Bot[] | null {
  if (!isRecord(raw) || !("bots" in raw) || raw.bots == null) return null;
  return parseBotCollection(raw.bots);
}

function botsDigest(list: readonly Bot[]): string {
  return JSON.stringify(list);
}

async function defaultExec(argv: string[], timeoutMs: number): Promise<ExecResult> {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill("SIGKILL");
  }, timeoutMs);
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, out, err, timedOut };
}

/** Reads bot spaces from `~/.local/share/herdr-bots/state.json` when mtime changes. */
export class StateFileBotAdapter implements BotProvider {
  readonly source: BotSource = "state_file";
  phase: BotProviderPhase = { kind: "uninitialized" };

  private readonly path: string;
  private lastMtime = -1;
  private lastDigest = "";

  constructor(path = BOTS_STATE) {
    this.path = path;
  }

  list(): readonly Bot[] {
    return this.phase.kind === "uninitialized" ? [] : this.phase.bots;
  }

  async refresh(): Promise<boolean> {
    const mtime = await stat(this.path).then((s) => s.mtimeMs, () => 0);
    if (mtime === this.lastMtime && this.phase.kind !== "uninitialized") {
      return false;
    }
    this.lastMtime = mtime;
    const text = mtime ? await readFile(this.path, "utf8").catch(() => "") : "";
    const next = text ? parseBots(text) : [];
    const digest = botsDigest(next);
    const changed = this.phase.kind === "uninitialized" ? next.length > 0 : digest !== this.lastDigest;
    this.lastDigest = digest;
    this.phase = { kind: "ready", source: "state_file", bots: next, updatedAt: Date.now() };
    return changed;
  }
}

/** Reads bot spaces from `fleet snapshot --json` when the snapshot includes a `bots` field. */
export class FleetSnapshotBotAdapter implements BotProvider {
  readonly source: BotSource = "fleet_snapshot";
  phase: BotProviderPhase = { kind: "uninitialized" };

  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly execFn: ExecFn;
  private readonly whichFn: WhichFn;
  private lastDigest = "";

  constructor({
    bin = process.env.HM_FLEET ?? "fleet",
    timeoutMs = 10_000,
    execFn = defaultExec,
    whichFn = (cmd) => Bun.which(cmd),
  }: {
    bin?: string;
    timeoutMs?: number;
    execFn?: ExecFn;
    whichFn?: WhichFn;
  } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.execFn = execFn;
    this.whichFn = whichFn;
  }

  list(): readonly Bot[] {
    return this.phase.kind === "uninitialized" ? [] : this.phase.bots;
  }

  async refresh(): Promise<boolean> {
    const resolved = this.bin.includes("/") ? this.bin : this.whichFn(this.bin);
    if (!resolved) {
      throw new Error("fleet CLI is not installed");
    }
    const res = await this.execFn([resolved, "snapshot", "--json"], this.timeoutMs);
    if (res.timedOut) {
      throw new Error("fleet snapshot --json timed out");
    }
    if (res.code !== 0) {
      const detail = (res.err || res.out).trim().slice(0, 200);
      throw new Error(detail || `fleet snapshot exited with status ${res.code}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(res.out);
    } catch {
      throw new Error("fleet snapshot --json returned invalid JSON");
    }
    const next = parseBotsFromSnapshot(parsedJson);
    if (!next) {
      throw new Error("fleet snapshot does not include bots");
    }
    const digest = botsDigest(next);
    const changed = this.phase.kind === "uninitialized" ? next.length > 0 : digest !== this.lastDigest;
    this.lastDigest = digest;
    this.phase = { kind: "ready", source: "fleet_snapshot", bots: next, updatedAt: Date.now() };
    return changed;
  }
}

/** Composite BotProvider: prefers fleet snapshot when bots are present, else state.json fallback. */
export class FallbackBotProvider implements BotProvider {
  phase: BotProviderPhase = { kind: "uninitialized" };
  private refreshing: Promise<boolean> | null = null;
  private lastDigest = "";

  constructor(
    private readonly primary: BotProvider,
    private readonly fallback: BotProvider,
    private readonly probeBackoffMs = 60_000,
    private readonly nowFn: () => number = () => Date.now(),
    private readonly onFallback?: (reason: string) => void,
  ) {}

  get source(): BotSource {
    switch (this.phase.kind) {
      case "ready":
        return this.phase.source;
      case "degraded":
        return "state_file";
      case "uninitialized":
        return this.fallback.source;
      default: {
        const _exhaustive: never = this.phase;
        return _exhaustive;
      }
    }
  }

  list(): readonly Bot[] {
    switch (this.phase.kind) {
      case "ready":
      case "degraded":
        return this.phase.bots;
      case "uninitialized":
        return [];
      default: {
        const _exhaustive: never = this.phase;
        return _exhaustive;
      }
    }
  }

  refresh(): Promise<boolean> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<boolean> {
    const now = this.nowFn();
    if (this.phase.kind === "degraded" && now < this.phase.retryPrimaryAt) {
      await this.fallback.refresh();
      const next = this.fallback.list();
      const digest = botsDigest(next);
      const changed = digest !== this.lastDigest;
      this.lastDigest = digest;
      this.phase = {
        ...this.phase,
        bots: next,
        updatedAt: now,
      };
      return changed;
    }

    try {
      await this.primary.refresh();
      const next = this.primary.list();
      const digest = botsDigest(next);
      const changed = this.phase.kind === "uninitialized" ? next.length > 0 : digest !== this.lastDigest;
      this.lastDigest = digest;
      this.phase = { kind: "ready", source: this.primary.source, bots: next, updatedAt: now };
      return changed;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const wasDegraded = this.phase.kind === "degraded";
      await this.fallback.refresh();
      const next = this.fallback.list();
      const digest = botsDigest(next);
      const changed = this.phase.kind === "uninitialized" ? next.length > 0 : digest !== this.lastDigest;
      this.lastDigest = digest;
      this.phase = {
        kind: "degraded",
        source: "state_file",
        bots: next,
        updatedAt: now,
        reason,
        retryPrimaryAt: now + this.probeBackoffMs,
      };
      if (!wasDegraded) {
        this.onFallback?.(reason);
      }
      return changed;
    }
  }
}

export function createBotProvider({
  bin = process.env.HM_FLEET ?? "fleet",
  statePath = BOTS_STATE,
  timeoutMs = 10_000,
  probeBackoffMs = 60_000,
  execFn,
  whichFn = (cmd) => Bun.which(cmd),
  nowFn,
  onFallback,
}: {
  bin?: string;
  statePath?: string;
  timeoutMs?: number;
  probeBackoffMs?: number;
  execFn?: ExecFn;
  whichFn?: WhichFn;
  nowFn?: () => number;
  onFallback?: (reason: string) => void;
} = {}): BotProvider {
  const stateAdapter = new StateFileBotAdapter(statePath);
  const hasFleet = bin.includes("/") ? true : !!whichFn(bin);
  if (!hasFleet) return stateAdapter;
  const fleetAdapter = new FleetSnapshotBotAdapter({ bin, timeoutMs, execFn, whichFn });
  return new FallbackBotProvider(fleetAdapter, stateAdapter, probeBackoffMs, nowFn, onFallback);
}
