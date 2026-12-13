// Ports & Adapters for agent CLI catalog discovery.
// Primary adapter queries `fleet clients --json` (honoring `enabled: false` from fleet.toml);
// standalone fallback discovers installed CLIs from PATH + HM_AGENTS when fleet is absent.

export type AgentChoice = {
  label: string;
  cmd: string;
};

export type NonEmptyArgv = readonly [string, ...string[]];

export type ChoiceLaunch =
  | { kind: "shell" }
  | { kind: "executable"; executable: string }
  | { kind: "fleet_argv_ready"; executable: string; argv: NonEmptyArgv }
  | { kind: "fleet_argv_template"; executable: string; template: NonEmptyArgv }
  | { kind: "fleet_model"; executable: string; model: string };

export type CatalogEntry = {
  choice: AgentChoice;
  launch: ChoiceLaunch;
};

export type ChoiceResolution =
  | { kind: "shell"; argv: [] }
  | { kind: "resolved"; argv: NonEmptyArgv }
  | { kind: "missing_cwd"; raw: string }
  | { kind: "invalid_template"; raw: string; reason: string }
  | { kind: "unknown"; raw: string };

export type ResolveArgvOptions = {
  cwd?: string;
};

export type AgentCatalogSource = "fleet" | "path";

export type AgentCatalogPhase =
  | { kind: "uninitialized" }
  | {
      kind: "ready";
      source: AgentCatalogSource;
      agents: readonly AgentChoice[];
      entries: readonly CatalogEntry[];
      updatedAt: number;
    }
  | {
      kind: "degraded";
      source: "path";
      agents: readonly AgentChoice[];
      entries: readonly CatalogEntry[];
      updatedAt: number;
      reason: string;
    };

export interface AgentCatalogProvider {
  readonly source: AgentCatalogSource;
  readonly phase: AgentCatalogPhase;
  agents(): readonly AgentChoice[];
  refresh(): Promise<void>;
  resolveArgv(raw: string, opts?: ResolveArgvOptions): string[];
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
const SHELL_ENTRY: CatalogEntry = { choice: SHELL_CHOICE, launch: { kind: "shell" } };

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

export type FleetClientAvailability = "available" | "disabled" | "not_installed";
export type FleetClientRole = "lead_default" | "standard";

export type FleetClientEntry = {
  id: string;
  executable: string;
  availability: FleetClientAvailability;
  role: FleetClientRole;
  label?: string;
  leadArgv?: NonEmptyArgv;
  leadModel?: string;
  defaultModel?: string;
};

function parseOptionalNonEmptyString(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseNonEmptyStringArray(raw: unknown): NonEmptyArgv | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: string[] = [];
  for (const el of raw) {
    if (typeof el !== "string") return undefined;
    out.push(el);
  }
  const [first, ...rest] = out;
  if (!first || !first.trim()) return undefined;
  return [first, ...rest];
}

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
    const availability: FleetClientAvailability = !enabled
      ? "disabled"
      : !installed
        ? "not_installed"
        : "available";
    const role: FleetClientRole = item.is_lead_default === true ? "lead_default" : "standard";
    const label = parseOptionalNonEmptyString(item.label);
    const leadArgv = parseNonEmptyStringArray(item.lead_argv);
    const leadModel = parseOptionalNonEmptyString(item.lead_model);
    const defaultModel = parseOptionalNonEmptyString(item.default_model);
    entries.push({ id, executable, availability, role, label, leadArgv, leadModel, defaultModel });
  }
  return entries;
}

const CWD_PLACEHOLDER = "{cwd}";

function hasCwdPlaceholder(argv: readonly string[]): boolean {
  return argv.some((arg) => arg.includes(CWD_PLACEHOLDER));
}

function substituteJsonCwd(value: unknown, cwd: string): unknown {
  if (typeof value === "string") {
    return value.includes(CWD_PLACEHOLDER) ? value.replaceAll(CWD_PLACEHOLDER, cwd) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => substituteJsonCwd(item, cwd));
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = substituteJsonCwd(v, cwd);
    }
    return out;
  }
  return value;
}

type SettingsExpandResult =
  | { kind: "ok"; serialized: string }
  | { kind: "err"; reason: string };

function expandSettingsJsonArg(raw: string, cwd: string): SettingsExpandResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { kind: "err", reason: `invalid --settings JSON template: ${detail}` };
  }
  if (!isRecord(parsed)) {
    return { kind: "err", reason: "invalid --settings JSON template: expected object" };
  }
  const expanded = substituteJsonCwd(parsed, cwd);
  if (!isRecord(expanded)) {
    return { kind: "err", reason: "invalid --settings JSON template: expected object" };
  }
  const trustedRaw = expanded.trustedWorkspaces;
  if (Array.isArray(trustedRaw)) {
    const trusted = trustedRaw.filter((v): v is string => typeof v === "string" && v.length > 0);
    if (!trusted.includes(cwd)) trusted.push(cwd);
    expanded.trustedWorkspaces = trusted;
  }
  return { kind: "ok", serialized: JSON.stringify(expanded) };
}

type TemplateMaterializeResult =
  | { kind: "ok"; argv: NonEmptyArgv }
  | { kind: "err"; reason: string };

function materializeTemplateArgs(
  head: string,
  rest: readonly string[],
  cwd: string,
): TemplateMaterializeResult {
  const out: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--settings" && i + 1 < rest.length) {
      const val = rest[i + 1]!;
      if (val.includes(CWD_PLACEHOLDER)) {
        const expanded = expandSettingsJsonArg(val, cwd);
        if (expanded.kind === "err") return expanded;
        out.push(arg, expanded.serialized);
      } else {
        out.push(arg, val);
      }
      i += 1;
      continue;
    }
    if (arg.startsWith("--settings=")) {
      const val = arg.slice("--settings=".length);
      if (val.includes(CWD_PLACEHOLDER)) {
        const expanded = expandSettingsJsonArg(val, cwd);
        if (expanded.kind === "err") return expanded;
        out.push(`--settings=${expanded.serialized}`);
      } else {
        out.push(arg);
      }
      continue;
    }
    out.push(arg.includes(CWD_PLACEHOLDER) ? arg.replaceAll(CWD_PLACEHOLDER, cwd) : arg);
  }
  const materializedHead = head.includes(CWD_PLACEHOLDER)
    ? head.replaceAll(CWD_PLACEHOLDER, cwd)
    : head;
  if (materializedHead.includes(CWD_PLACEHOLDER) || out.some((a) => a.includes(CWD_PLACEHOLDER))) {
    return { kind: "err", reason: "unexpanded {cwd} placeholder remains in argv" };
  }
  return { kind: "ok", argv: [materializedHead, ...out] };
}

function launchForFleetClient(entry: FleetClientEntry): ChoiceLaunch {
  if (entry.leadArgv) {
    if (hasCwdPlaceholder(entry.leadArgv)) {
      return { kind: "fleet_argv_template", executable: entry.executable, template: entry.leadArgv };
    }
    return { kind: "fleet_argv_ready", executable: entry.executable, argv: entry.leadArgv };
  }
  if (entry.id === "agy" || entry.executable === "agy") {
    const model = entry.leadModel ?? entry.defaultModel;
    if (model) {
      return { kind: "fleet_model", executable: entry.executable, model };
    }
  }
  return { kind: "executable", executable: entry.executable };
}

export function buildCatalogEntriesFromFleet(
  entries: readonly FleetClientEntry[],
  custom: readonly AgentChoice[] = [],
): CatalogEntry[] {
  const seen = new Set<string>();
  const out: CatalogEntry[] = [];
  for (const item of custom) {
    if (seen.has(item.cmd)) continue;
    seen.add(item.cmd);
    out.push({ choice: item, launch: { kind: "executable", executable: item.cmd } });
  }
  const available = entries.filter((entry) => entry.availability === "available");
  const ordered = [
    ...available.filter((entry) => entry.role === "lead_default"),
    ...available.filter((entry) => entry.role === "standard"),
  ];
  for (const entry of ordered) {
    if (seen.has(entry.executable)) continue;
    seen.add(entry.executable);
    out.push({
      choice: {
        label: labelForFleetClient(entry.id, entry.executable, entry.label),
        cmd: entry.executable,
      },
      launch: launchForFleetClient(entry),
    });
  }
  out.push(SHELL_ENTRY);
  return out;
}

export function buildAgentChoicesFromFleet(
  entries: readonly FleetClientEntry[],
  custom: readonly AgentChoice[] = [],
): AgentChoice[] {
  return buildCatalogEntriesFromFleet(entries, custom).map((entry) => entry.choice);
}

export function resolveChoice(
  raw: string,
  entries: readonly CatalogEntry[],
  whichFn: WhichFn,
  cwd?: string,
): ChoiceResolution {
  const cmd = raw.trim();
  if (cmd === "" || cmd === "shell") return { kind: "shell", argv: [] };
  const entry = entries.find((item) => item.choice.cmd === cmd);
  if (!entry) return { kind: "unknown", raw };
  switch (entry.launch.kind) {
    case "shell":
      return { kind: "shell", argv: [] };
    case "executable":
      return { kind: "resolved", argv: [whichFn(entry.launch.executable) ?? entry.launch.executable] };
    case "fleet_argv_ready": {
      const [head, ...rest] = entry.launch.argv;
      const resolvedHead = head.includes("/")
        ? head
        : (whichFn(head) ?? whichFn(entry.launch.executable) ?? head);
      return { kind: "resolved", argv: [resolvedHead, ...rest] };
    }
    case "fleet_argv_template": {
      const dir = typeof cwd === "string" ? cwd.trim() : "";
      if (!dir) return { kind: "missing_cwd", raw };
      const [head, ...rest] = entry.launch.template;
      const resolvedHead = head.includes("/")
        ? head
        : (whichFn(head) ?? whichFn(entry.launch.executable) ?? head);
      const materialized = materializeTemplateArgs(resolvedHead, rest, dir);
      if (materialized.kind === "err") {
        return { kind: "invalid_template", raw, reason: materialized.reason };
      }
      return { kind: "resolved", argv: materialized.argv };
    }
    case "fleet_model": {
      const exe = whichFn(entry.launch.executable) ?? entry.launch.executable;
      return { kind: "resolved", argv: [exe, "--model", entry.launch.model] };
    }
    default: {
      const _exhaustive: never = entry.launch;
      return _exhaustive;
    }
  }
}

export function resolveChoiceArgv(
  raw: string,
  entries: readonly CatalogEntry[],
  whichFn: WhichFn,
  cwd?: string,
): string[] {
  const resolution = resolveChoice(raw, entries, whichFn, cwd);
  switch (resolution.kind) {
    case "shell":
      return resolution.argv;
    case "resolved":
      return [...resolution.argv];
    case "missing_cwd":
      throw new Error(`folder is required to launch agent "${resolution.raw}"`);
    case "invalid_template":
      throw new Error(`invalid agent launch template for "${resolution.raw}": ${resolution.reason}`);
    case "unknown":
      throw new Error("unknown agent");
    default: {
      const _exhaustive: never = resolution;
      return _exhaustive;
    }
  }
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

  private compute(): CatalogEntry[] {
    const custom = parseCustomAgents(this.env);
    const seen = new Set<string>();
    const out: CatalogEntry[] = [];
    for (const item of [...custom, ...STANDALONE_CANDIDATES]) {
      if (seen.has(item.cmd)) continue;
      if (custom.some((c) => c.cmd === item.cmd) || this.whichFn(item.cmd)) {
        seen.add(item.cmd);
        out.push({ choice: item, launch: { kind: "executable", executable: item.cmd } });
      }
    }
    if (!out.length) {
      for (const item of STANDALONE_CANDIDATES.slice(0, 4)) {
        out.push({ choice: item, launch: { kind: "executable", executable: item.cmd } });
      }
    }
    out.push(SHELL_ENTRY);
    return out;
  }

  private ensureEntries(): readonly CatalogEntry[] {
    if (this.phase.kind === "uninitialized") {
      const entries = this.compute();
      const agents = entries.map((entry) => entry.choice);
      this.phase = { kind: "ready", source: "path", agents, entries, updatedAt: Date.now() };
      return entries;
    }
    return this.phase.entries;
  }

  agents(): readonly AgentChoice[] {
    this.ensureEntries();
    return this.phase.kind === "uninitialized" ? [SHELL_CHOICE] : this.phase.agents;
  }

  async refresh(): Promise<void> {
    const entries = this.compute();
    const agents = entries.map((entry) => entry.choice);
    this.phase = { kind: "ready", source: "path", agents, entries, updatedAt: Date.now() };
  }

  resolveArgv(raw: string, opts?: ResolveArgvOptions): string[] {
    return resolveChoiceArgv(raw, this.ensureEntries(), this.whichFn, opts?.cwd);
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
    const catalogEntries = buildCatalogEntriesFromFleet(entries, custom);
    const list = catalogEntries.map((entry) => entry.choice);
    this.phase = {
      kind: "ready",
      source: "fleet",
      agents: list,
      entries: catalogEntries,
      updatedAt: Date.now(),
    };
  }

  resolveArgv(raw: string, opts?: ResolveArgvOptions): string[] {
    const entries = this.phase.kind === "uninitialized" ? [SHELL_ENTRY] : this.phase.entries;
    return resolveChoiceArgv(raw, entries, this.whichFn, opts?.cwd);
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
      const entries =
        this.primary.phase.kind === "uninitialized" ? [SHELL_ENTRY] : this.primary.phase.entries;
      this.phase = {
        kind: "ready",
        source: this.primary.source,
        agents: this.primary.agents(),
        entries,
        updatedAt: Date.now(),
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const wasDegraded = this.phase.kind === "degraded";
      await this.fallback.refresh();
      const entries =
        this.fallback.phase.kind === "uninitialized" ? [SHELL_ENTRY] : this.fallback.phase.entries;
      this.phase = {
        kind: "degraded",
        source: "path",
        agents: this.fallback.agents(),
        entries,
        updatedAt: Date.now(),
        reason,
      };
      if (!wasDegraded) {
        this.onFallback?.(reason);
      }
    }
  }

  resolveArgv(raw: string, opts?: ResolveArgvOptions): string[] {
    switch (this.phase.kind) {
      case "ready":
        return this.phase.source === this.primary.source
          ? this.primary.resolveArgv(raw, opts)
          : this.fallback.resolveArgv(raw, opts);
      case "degraded":
      case "uninitialized":
        return this.fallback.resolveArgv(raw, opts);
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
