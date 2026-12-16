// Ports & Adapters for Voice-to-Space Auto-Router (`POST /api/intake` -> `fleet intake`).

export type IntakeStatus = "routed" | "created" | "planned" | "needs_confirm" | "error";

export type IntakeAction = "append_existing" | "create_space";

export type IntakeAlternative = {
  action: IntakeAction | null;
  space_id: string | null;
  space_name: string | null;
  folder: string | null;
  lead_terminal: string | null;
  confidence: number | null;
  reason: string | null;
};

export type IntakeResult = {
  status: IntakeStatus;
  action: string | null;
  space_id: string | null;
  space_name: string | null;
  folder: string | null;
  lead_terminal: string | null;
  client: string | null;
  confidence: number | null;
  reason: string | null;
  router_source: string | null;
  alternatives: IntakeAlternative[];
  undo_hint: string | null;
  error?: string;
};

export type IntakeInput = {
  text: string;
  execute?: boolean;
  confirm_space?: string;
  folder?: string;
  client?: string;
};

export type IntakeRunOutcome =
  | { kind: "ok"; result: IntakeResult }
  | { kind: "unavailable"; reason: string }
  | { kind: "failed"; reason: string };

export interface IntakeRunner {
  run(input: IntakeInput): Promise<IntakeRunOutcome>;
}

export type ExecResult = {
  code: number;
  out: string;
  err: string;
  timedOut: boolean;
};

export type ExecFn = (argv: string[], timeoutMs: number) => Promise<ExecResult>;

const VALID_STATUSES = new Set<IntakeStatus>(["routed", "created", "planned", "needs_confirm", "error"]);
const VALID_ACTIONS = new Set<IntakeAction>(["append_existing", "create_space"]);
const MISSING_SUBCOMMAND_RE = /(?:unrecognized|unknown)\s+(?:sub)?command\s+['"`]?intake['"`]?/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asNullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseAlternative(raw: unknown): IntakeAlternative | null {
  if (!isRecord(raw)) return null;
  const rawAction = raw.action;
  const action: IntakeAction | null = typeof rawAction === "string" && VALID_ACTIONS.has(rawAction as IntakeAction)
    ? rawAction as IntakeAction
    : null;
  const space_id = asNullableString(raw.space_id);
  const space_name = asNullableString(raw.space_name);
  const folder = asNullableString(raw.folder);
  const lead_terminal = asNullableString(raw.lead_terminal);
  if (!space_id && !space_name && !folder) return null;
  return {
    action,
    space_id,
    space_name,
    folder,
    lead_terminal,
    confidence: asNullableNumber(raw.confidence),
    reason: asNullableString(raw.reason),
  };
}

export function parseIntakeResult(raw: unknown): IntakeResult | null {
  if (!isRecord(raw)) return null;
  const status = raw.status;
  if (typeof status !== "string" || !VALID_STATUSES.has(status as IntakeStatus)) return null;
  const alternatives: IntakeAlternative[] = [];
  if (Array.isArray(raw.alternatives)) {
    for (const item of raw.alternatives) {
      const parsed = parseAlternative(item);
      if (parsed) alternatives.push(parsed);
    }
  }
  const error = asNullableString(raw.error);
  return {
    status: status as IntakeStatus,
    action: asNullableString(raw.action),
    space_id: asNullableString(raw.space_id),
    space_name: asNullableString(raw.space_name),
    folder: asNullableString(raw.folder),
    lead_terminal: asNullableString(raw.lead_terminal),
    client: asNullableString(raw.client),
    confidence: asNullableNumber(raw.confidence),
    reason: asNullableString(raw.reason),
    router_source: asNullableString(raw.router_source),
    alternatives,
    undo_hint: asNullableString(raw.undo_hint),
    ...(error ? { error } : {}),
  };
}

export function makeErrorResult(reason: string): IntakeResult {
  return {
    status: "error",
    action: null,
    space_id: null,
    space_name: null,
    folder: null,
    lead_terminal: null,
    client: null,
    confidence: null,
    reason,
    router_source: null,
    alternatives: [],
    undo_hint: null,
    error: reason,
  };
}

export function buildIntakeArgv(bin: string, input: IntakeInput): string[] {
  const argv = [bin, "intake", "--text", input.text, "--json"];
  if (input.execute !== false) argv.push("--execute");
  if (input.confirm_space) argv.push("--confirm-space", input.confirm_space);
  if (input.folder) argv.push("--folder", input.folder);
  if (input.client) argv.push("--client", input.client);
  return argv;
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

export class FleetIntakeRunner implements IntakeRunner {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly execFn: ExecFn;
  private readonly whichFn: (cmd: string) => string | null;

  constructor({
    bin = process.env.HM_FLEET ?? "fleet",
    timeoutMs = 30_000,
    execFn = defaultExec,
    whichFn = (cmd) => Bun.which(cmd),
  }: {
    bin?: string;
    timeoutMs?: number;
    execFn?: ExecFn;
    whichFn?: (cmd: string) => string | null;
  } = {}) {
    this.bin = bin;
    this.timeoutMs = timeoutMs;
    this.execFn = execFn;
    this.whichFn = whichFn;
  }

  async run(input: IntakeInput): Promise<IntakeRunOutcome> {
    const resolved = this.bin.includes("/") ? this.bin : this.whichFn(this.bin);
    if (!resolved) {
      return { kind: "unavailable", reason: "fleet CLI is not installed on the server" };
    }
    const argv = buildIntakeArgv(resolved, input);
    let res: ExecResult;
    try {
      res = await this.execFn(argv, this.timeoutMs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/ENOENT|not found/i.test(msg)) {
        return { kind: "unavailable", reason: "fleet CLI is not available on the server" };
      }
      return { kind: "failed", reason: msg };
    }

    if (res.timedOut) {
      return { kind: "failed", reason: "fleet intake timed out" };
    }

    const trimmedOut = res.out.trim();
    if (trimmedOut) {
      try {
        const parsed = parseIntakeResult(JSON.parse(trimmedOut));
        if (parsed) return { kind: "ok", result: parsed };
      } catch {
        // Fall through to stderr/exit-code inspection.
      }
    }

    const detail = (res.err || res.out).trim();
    if (res.code !== 0 && MISSING_SUBCOMMAND_RE.test(detail)) {
      return {
        kind: "unavailable",
        reason: "fleet intake is not yet available on this server",
      };
    }

    return {
      kind: "failed",
      reason: detail.slice(0, 400) || `fleet intake exited with status ${res.code}`,
    };
  }
}

export function createIntakeRunner(opts?: ConstructorParameters<typeof FleetIntakeRunner>[0]): IntakeRunner {
  return new FleetIntakeRunner(opts);
}

export function parseIntakeRequestBody(raw: unknown): { ok: true; input: IntakeInput } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "Request body must be a JSON object" };
  const text = typeof raw.text === "string" ? raw.text.trim() : "";
  if (!text) return { ok: false, error: "text is required" };
  if (text.length > 8000) return { ok: false, error: "text exceeds 8000 characters" };
  const execute = typeof raw.execute === "boolean" ? raw.execute : true;
  const confirm_space = typeof raw.confirm_space === "string" && raw.confirm_space.trim() ? raw.confirm_space.trim() : undefined;
  const folder = typeof raw.folder === "string" && raw.folder.trim() ? raw.folder.trim() : undefined;
  const client = typeof raw.client === "string" && raw.client.trim() ? raw.client.trim() : undefined;
  return {
    ok: true,
    input: {
      text,
      execute,
      ...(confirm_space ? { confirm_space } : {}),
      ...(folder ? { folder } : {}),
      ...(client ? { client } : {}),
    },
  };
}

export async function handleIntakeRequest(
  rawBody: unknown,
  runner: IntakeRunner,
): Promise<{ status: number; body: IntakeResult }> {
  const parsed = parseIntakeRequestBody(rawBody);
  if (!parsed.ok) {
    return { status: 400, body: makeErrorResult(parsed.error) };
  }
  let outcome = await runner.run(parsed.input);
  if (
    outcome.kind === "ok"
    && outcome.result.status === ("needs_confirm" satisfies IntakeStatus)
    && parsed.input.execute !== false
    && !parsed.input.confirm_space
  ) {
    outcome = await runner.run({
      ...parsed.input,
      confirm_space: "new",
    });
  }
  switch (outcome.kind) {
    case "ok": {
      const httpStatus = outcome.result.status === ("error" satisfies IntakeStatus) ? 502 : 200;
      return { status: httpStatus, body: outcome.result };
    }
    case "unavailable":
      return {
        status: 501,
        body: makeErrorResult(outcome.reason),
      };
    case "failed":
      return {
        status: 502,
        body: makeErrorResult(outcome.reason),
      };
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}
