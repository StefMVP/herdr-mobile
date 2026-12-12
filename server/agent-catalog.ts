// Ports & Adapters for agent CLI catalog discovery.
// Primary adapter queries `fleet clients --json` (honoring `enabled: false` from fleet.toml);
// standalone fallback discovers installed CLIs from PATH + HM_AGENTS when fleet is absent.

export type AgentChoice = {
  label: string;
  cmd: string;
};

export type AgentCatalogSource = "fleet" | "path";

export type AgentCatalogPhase =
  | { kind: "uninitialized" }
  | { kind: "ready"; source: AgentCatalogSource; agents: readonly AgentChoice[]; updatedAt: number }
  | { kind: "degraded"; source: "path"; agents: readonly AgentChoice[]; updatedAt: number; reason: string };

export interface AgentCatalogProvider {
  readonly source: AgentCatalogSource;
  readonly phase: AgentCatalogPhase;
  agents(): readonly AgentChoice[];
  refresh(): Promise<void>;
  resolveArgv(raw: string): string[];
}

export type ExecResult = {
  code: number;
  out: string;
  err: string;
  timedOut: boolean;
};

export type ExecFn = (argv: string[], timeoutMs: number) => Promise<ExecResult>;
export type WhichFn = (cmd: string) => string | null;

const SHELL_CHOICE: AgentChoice = { label: "Shell", cmd: "" };

const DISPLAY_LABELS: Readonly<Record<string, string>> = {
  agy: "Antigravity",
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  "cursor-agent": "Cursor",
  pi: "Pi",
};

const STANDALONE_CANDIDATES: readonly AgentChoice[] = [
  { label: "Antigravity", cmd: "agy" },
  { label: "Claude Code", cmd: "claude" },
  { label: "Codex", cmd: "codex" },
  { label: "OpenCode", cmd: "opencode" },
  { label: "Cursor", cmd: "cursor-agent" },
  { label: "Pi", cmd: "pi" },
];

const SAFE_CMD_RE = /^[\w.-]+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseCustomAgents(env: NodeJS.ProcessEnv = process.env): AgentChoice[] {
  const custom: AgentChoice[] = [];
  for (const raw of (env.HM_AGENTS ?? "").split(",")) {
    const item = raw.trim();
    if (!item) continue;
    const sep = item.indexOf(":");
    const label = (sep >= 0 ? item.slice(0, sep) : item).trim();
    const cmd = (sep >= 0 ? item.slice(sep + 1) : item).trim();
    if (cmd && SAFE_CMD_RE.test(cmd)) {
      custom.push({ label: label || cmd, cmd });
    }
  }
  return custom;
}

function labelForFleetClient(id: string, executable: string, explicitLabel?: string): string {
  if (explicitLabel && explicitLabel.trim()) return explicitLabel.trim();
  const known = DISPLAY_LABELS[id] ?? DISPLAY_LABELS[executable];
  if (known) return known;
  return id.charAt(0).toUpperCase() + id.slice(1);
}

export type FleetClientEntry = {
  id: string;
  executable: string;
  enabled: boolean;
  installed: boolean;
  label?: string;
};

export function parseFleetClientsJson(raw: unknown): FleetClientEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: FleetClientEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const executable = typeof item.executable === "string" ? item.executable.trim() : "";
    if (!id || !executable || !SAFE_CMD_RE.test(executable)) continue;
    const enabled = typeof item.enabled === "boolean" ? item.enabled : true;
    const installed = typeof item.installed === "boolean" ? item.installed : true;
    const label = typeof item.label === "string" ? item.label : undefined;
    entries.push({ id, executable, enabled, installed, label });
  }
  return entries;
}

export function buildAgentChoicesFromFleet(
  entries: readonly FleetClientEntry[],
  custom: readonly AgentChoice[] = [],
): AgentChoice[] {
  const seen = new Set<string>();
  const out: AgentChoice[] = [];
  for (const item of custom) {
    if (seen.has(item.cmd)) continue;
    seen.add(item.cmd);
    out.push(item);
  }
  for (const entry of entries) {
    if (!entry.enabled || !entry.installed) continue;
    if (seen.has(entry.executable)) continue;
    seen.add(entry.executable);
    out.push({
      label: labelForFleetClient(entry.id, entry.executable, entry.label),
      cmd: entry.executable,
    });
  }
  out.push(SHELL_CHOICE);
  return out;
}

function resolveChoiceArgv(raw: string, choices: readonly AgentChoice[], whichFn: WhichFn): string[] {
  const cmd = raw.trim();
  if (cmd === "" || cmd === "shell") return [];
  if (!choices.some((a) => a.cmd === cmd)) throw new Error("unknown agent");
  return [whichFn(cmd) ?? cmd];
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

/** Standalone PATH discovery adapter used when `fleet` is absent or unreachable. */
export class PathDiscoveryAgentCatalogAdapter implements AgentCatalogProvider {
  readonly source: AgentCatalogSource = "path";
  phase: AgentCatalogPhase = { kind: "uninitialized" };

  private readonly env: NodeJS.ProcessEnv;
  private readonly whichFn: WhichFn;

  constructor({
    env = process.env,
    whichFn = (cmd) => Bun.which(cmd),
  }: {
    env?: NodeJS.ProcessEnv;
    whichFn?: WhichFn;
  } = {}) {
    this.env = env;
    this.whichFn = whichFn;
  }

  private compute(): AgentChoice[] {
    const custom = parseCustomAgents(this.env);
    const seen = new Set<string>();
    const out: AgentChoice[] = [];
    for (const item of [...custom, ...STANDALONE_CANDIDATES]) {
      if (seen.has(item.cmd)) continue;
      if (custom.some((c) => c.cmd === item.cmd) || this.whichFn(item.cmd)) {
        seen.add(item.cmd);
        out.push(item);
      }
    }
    if (!out.length) out.push(...STANDALONE_CANDIDATES.slice(0, 4));
    out.push(SHELL_CHOICE);
    return out;
  }

  agents(): readonly AgentChoice[] {
    if (this.phase.kind === "uninitialized") {
      const list = this.compute();
      this.phase = { kind: "ready", source: "path", agents: list, updatedAt: Date.now() };
      return list;
    }
    return this.phase.agents;
  }

  async refresh(): Promise<void> {
    const list = this.compute();
    this.phase = { kind: "ready", source: "path", agents: list, updatedAt: Date.now() };
  }

  resolveArgv(raw: string): string[] {
    return resolveChoiceArgv(raw, this.agents(), this.whichFn);
  }
}

/** Fleet CLI adapter querying `fleet clients --json` and honoring `enabled: false`. */
export class FleetAgentCatalogAdapter implements AgentCatalogProvider {
  readonly source: AgentCatalogSource = "fleet";
  phase: AgentCatalogPhase = { kind: "uninitialized" };

  private readonly bin: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeoutMs: number;
  private readonly execFn: ExecFn;
  private readonly whichFn: WhichFn;

  constructor({
    bin = process.env.HM_FLEET ?? "fleet",
    env = process.env,
    timeoutMs = 10_000,
    execFn = defaultExec,
    whichFn = (cmd) => Bun.which(cmd),
  }: {
    bin?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    execFn?: ExecFn;
    whichFn?: WhichFn;
  } = {}) {
    this.bin = bin;
    this.env = env;
    this.timeoutMs = timeoutMs;
    this.execFn = execFn;
    this.whichFn = whichFn;
  }

  agents(): readonly AgentChoice[] {
    return this.phase.kind === "uninitialized" ? [SHELL_CHOICE] : this.phase.agents;
  }

  async refresh(): Promise<void> {
    const resolved = this.bin.includes("/") ? this.bin : this.whichFn(this.bin);
    if (!resolved) {
      throw new Error("fleet CLI is not installed");
    }
    const res = await this.execFn([resolved, "clients", "--json"], this.timeoutMs);
    if (res.timedOut) {
      throw new Error("fleet clients --json timed out");
    }
    if (res.code !== 0) {
      const detail = (res.err || res.out).trim().slice(0, 200);
      throw new Error(detail || `fleet clients exited with status ${res.code}`);
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(res.out);
    } catch {
      throw new Error("fleet clients --json returned invalid JSON");
    }
    const entries = parseFleetClientsJson(parsedJson);
    if (!entries) {
      throw new Error("fleet clients --json returned an unexpected payload");
    }
    const custom = parseCustomAgents(this.env);
    const list = buildAgentChoicesFromFleet(entries, custom);
    this.phase = { kind: "ready", source: "fleet", agents: list, updatedAt: Date.now() };
  }

  resolveArgv(raw: string): string[] {
    return resolveChoiceArgv(raw, this.agents(), this.whichFn);
  }
}

/** Composite provider: uses fleet when available, falling back to PATH discovery on error. */
export class FallbackAgentCatalogProvider implements AgentCatalogProvider {
  phase: AgentCatalogPhase = { kind: "uninitialized" };
  private refreshing: Promise<void> | null = null;

  constructor(
    private readonly primary: AgentCatalogProvider,
    private readonly fallback: AgentCatalogProvider,
    private readonly onFallback?: (reason: string) => void,
  ) {}

  get source(): AgentCatalogSource {
    switch (this.phase.kind) {
      case "ready":
        return this.phase.source;
      case "degraded":
        return "path";
      case "uninitialized":
        return this.fallback.source;
      default: {
        const _exhaustive: never = this.phase;
        return _exhaustive;
      }
    }
  }

  agents(): readonly AgentChoice[] {
    switch (this.phase.kind) {
      case "ready":
      case "degraded":
        return this.phase.agents;
      case "uninitialized":
        return this.fallback.agents();
      default: {
        const _exhaustive: never = this.phase;
        return _exhaustive;
      }
    }
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    try {
      await this.primary.refresh();
      this.phase = {
        kind: "ready",
        source: this.primary.source,
        agents: this.primary.agents(),
        updatedAt: Date.now(),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const wasDegraded = this.phase.kind === "degraded";
      await this.fallback.refresh();
      this.phase = {
        kind: "degraded",
        source: "path",
        agents: this.fallback.agents(),
        updatedAt: Date.now(),
        reason,
      };
      if (!wasDegraded) {
        this.onFallback?.(reason);
      }
    }
  }

  resolveArgv(raw: string): string[] {
    switch (this.phase.kind) {
      case "ready":
        return this.phase.source === this.primary.source
          ? this.primary.resolveArgv(raw)
          : this.fallback.resolveArgv(raw);
      case "degraded":
      case "uninitialized":
        return this.fallback.resolveArgv(raw);
      default: {
        const _exhaustive: never = this.phase;
        return _exhaustive;
      }
    }
  }
}

export function createAgentCatalogProvider({
  bin = process.env.HM_FLEET ?? "fleet",
  env = process.env,
  timeoutMs = 10_000,
  execFn,
  whichFn = (cmd) => Bun.which(cmd),
  onFallback,
}: {
  bin?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFn?: ExecFn;
  whichFn?: WhichFn;
  onFallback?: (reason: string) => void;
} = {}): AgentCatalogProvider {
  const pathAdapter = new PathDiscoveryAgentCatalogAdapter({ env, whichFn });
  const hasFleet = bin.includes("/") ? true : !!whichFn(bin);
  if (!hasFleet) return pathAdapter;
  const fleetAdapter = new FleetAgentCatalogAdapter({ bin, env, timeoutMs, execFn, whichFn });
  return new FallbackAgentCatalogProvider(fleetAdapter, pathAdapter, onFallback);
}
