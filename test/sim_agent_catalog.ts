// Hermetic seeded simulation of agent-catalog launch argv template materialization (`server/agent-catalog.ts`).
import {
  buildCatalogEntriesFromFleet,
  parseFleetClientsJson,
  resolveChoice,
} from "../server/agent-catalog.ts";

function parseSeed(argv: readonly string[]): number {
  const idx = argv.indexOf("--seed");
  const raw = idx >= 0 ? argv[idx + 1] : argv[2];
  const n = Number(raw ?? "1");
  return Number.isFinite(n) ? (Math.trunc(n) >>> 0) || 1 : 1;
}

function makeRng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

function failInvariant(seed: number, step: number, name: string, detail: Record<string, unknown>): never {
  console.log(JSON.stringify({ event: "invariant", seed, step, name, ...detail }));
  process.exit(1);
}

const seed = parseSeed(process.argv);
const rng = makeRng(seed);

const FOLDERS = [
  "/tmp/ws-alpha",
  "/tmp/ws with spaces/repo",
  '/tmp/ws "quoted"/wt-1',
  "/tmp/ws\\backslash/repo",
  "/tmp/repo/.worktrees/feature-a",
  "",
  "   ",
] as const;

const RAW_CLIENTS = [
  {
    id: "agy",
    executable: "agy",
    enabled: true,
    installed: true,
    is_lead_default: true,
    lead_argv: [
      "agy",
      "--dangerously-skip-permissions",
      "--settings",
      '{"trustedWorkspaces":["{cwd}"]}',
      "--model",
      "gemini-4-neon-xhigh",
    ],
  },
  {
    id: "agy",
    executable: "agy",
    enabled: true,
    installed: true,
    is_lead_default: true,
    lead_argv: [
      "agy",
      '--settings={"agentMode":"auto","trustedWorkspaces":["{cwd}"]}',
      "--model",
      "gemini-4-neon-medium",
    ],
  },
  {
    id: "claude",
    executable: "claude",
    enabled: true,
    installed: true,
    lead_argv: ["claude", "--dangerously-skip-permissions"],
  },
] as const;

const whichFn = (cmd: string) => `/usr/bin/${cmd}`;

console.log(JSON.stringify({ event: "start", seed }));

for (let step = 0; step < 40; step += 1) {
  const raw = RAW_CLIENTS[Math.floor(rng() * RAW_CLIENTS.length)]!;
  const folder = FOLDERS[Math.floor(rng() * FOLDERS.length)]!;
  const parsed = parseFleetClientsJson([raw]);
  if (!parsed || parsed.length !== 1) {
    failInvariant(seed, step, "parse_fleet_client", { raw });
  }
  const entries = buildCatalogEntriesFromFleet(parsed);
  const target = entries[0];
  if (!target) {
    failInvariant(seed, step, "catalog_entry_exists", { raw });
  }
  const expectsTemplate = raw.lead_argv.some((a) => a.includes("{cwd}"));
  const expectedKind = expectsTemplate ? "fleet_argv_template" : "fleet_argv_ready";
  if (target.launch.kind !== expectedKind) {
    failInvariant(seed, step, "explicit_launch_variant", {
      got: target.launch.kind,
      expected: expectedKind,
    });
  }

  const res = resolveChoice(raw.executable, entries, whichFn, folder);
  if (expectsTemplate && !folder.trim()) {
    if (res.kind !== "missing_cwd") {
      failInvariant(seed, step, "reject_missing_cwd", { res });
    }
    continue;
  }
  if (res.kind !== "resolved") {
    failInvariant(seed, step, "resolve_valid_folder", { folder, res });
  }
  if (res.argv.some((a) => a.includes("{cwd}"))) {
    failInvariant(seed, step, "no_unexpanded_cwd", { folder, argv: res.argv });
  }
  if (raw.id === "agy") {
    const idx = res.argv.indexOf("--settings");
    const inline = res.argv.find((a) => a.startsWith("--settings="));
    const rawJson = idx >= 0 ? res.argv[idx + 1] : inline ? inline.slice("--settings=".length) : undefined;
    if (!rawJson) {
      failInvariant(seed, step, "agy_settings_present", { argv: res.argv });
    }
    let settingsObj: unknown;
    try {
      settingsObj = JSON.parse(rawJson);
    } catch (err) {
      failInvariant(seed, step, "agy_settings_valid_json", { folder, rawJson, err: String(err) });
    }
    const trusted =
      settingsObj && typeof settingsObj === "object" && !Array.isArray(settingsObj) && "trustedWorkspaces" in settingsObj
        ? settingsObj.trustedWorkspaces
        : null;
    if (!Array.isArray(trusted) || !trusted.includes(folder.trim())) {
      failInvariant(seed, step, "agy_settings_trusts_folder", { folder, settingsObj });
    }
  }
}

console.log(JSON.stringify({ event: "done", seed, steps: 40 }));
