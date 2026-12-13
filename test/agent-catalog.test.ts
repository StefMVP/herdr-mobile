import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentCatalogProvider,
  FallbackAgentCatalogProvider,
  FleetAgentCatalogAdapter,
  PathDiscoveryAgentCatalogAdapter,
} from "../server/agent-catalog.ts";

function makeExecutableScript(dir: string, name: string, body: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/usr/bin/env sh\n${body}\n`);
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("FleetAgentCatalogAdapter excludes enabled:false and installed:false entries from real fleet CLI output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-agent-catalog-"));
  try {
    const clientsJson = JSON.stringify([
      { id: "agy", executable: "agy", enabled: true, installed: true },
      { id: "claude", executable: "claude", enabled: true, installed: true },
      { id: "claude-headless", executable: "claude", enabled: true, installed: true },
      { id: "codex", executable: "codex", enabled: false, installed: true },
      { id: "cursor", executable: "cursor-agent", enabled: true, installed: false },
      { id: "opencode", executable: "opencode", enabled: true, installed: true },
    ]);
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-stub",
      `if [ "$1" = "clients" ] && [ "$2" = "--json" ]; then printf '%s' '${clientsJson}'; exit 0; fi; exit 1`,
    );

    const adapter = new FleetAgentCatalogAdapter({
      bin: fleetBin,
      env: {},
      whichFn: (cmd) => (cmd === "agy" || cmd === "claude" || cmd === "opencode" ? `/usr/bin/${cmd}` : null),
    });
    expect(adapter.phase.kind).toBe("uninitialized");

    await adapter.refresh();
    expect(adapter.phase.kind).toBe("ready");
    expect(adapter.agents()).toEqual([
      { label: "Antigravity", cmd: "agy" },
      { label: "Claude Code", cmd: "claude" },
      { label: "OpenCode", cmd: "opencode" },
      { label: "Shell", cmd: "" },
    ]);
    // Disabled agent (codex) must be rejected by resolveArgv even if installed on PATH.
    expect(() => adapter.resolveArgv("codex")).toThrow("unknown agent");
    expect(adapter.resolveArgv("agy")).toEqual(["/usr/bin/agy"]);
    expect(adapter.resolveArgv("shell")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createAgentCatalogProvider falls back to PathDiscoveryAgentCatalogAdapter when fleet is absent", async () => {
  const catalog = createAgentCatalogProvider({
    bin: "fleet",
    env: { HM_AGENTS: "Goose:goose" },
    whichFn: (cmd) => (cmd === "claude" ? "/usr/local/bin/claude" : null),
  });
  expect(catalog.source).toBe("path");
  await catalog.refresh();
  expect(catalog.agents()).toEqual([
    { label: "Goose", cmd: "goose" },
    { label: "Claude Code", cmd: "claude" },
    { label: "Shell", cmd: "" },
  ]);
  expect(catalog.resolveArgv("claude")).toEqual(["/usr/local/bin/claude"]);
});

test("FallbackAgentCatalogProvider degrades to PATH discovery when fleet fails and recovers when fleet succeeds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-agent-fallback-"));
  try {
    const modeFile = join(dir, "mode");
    writeFileSync(modeFile, "fail");
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-flaky",
      `mode=$(cat "${modeFile}")
if [ "$mode" = "fail" ]; then echo "fleet unavailable" >&2; exit 2; fi
printf '[{"id":"agy","executable":"agy","enabled":true,"installed":true},{"id":"pi","executable":"pi","enabled":false,"installed":true}]'`,
    );

    const fallbacks: string[] = [];
    const whichFn = (cmd: string) => (cmd === "pi" || cmd === "agy" ? `/usr/bin/${cmd}` : null);
    const primary = new FleetAgentCatalogAdapter({ bin: fleetBin, env: {}, whichFn });
    const fallback = new PathDiscoveryAgentCatalogAdapter({ env: {}, whichFn });
    const provider = new FallbackAgentCatalogProvider(primary, fallback, (reason) => fallbacks.push(reason));

    await provider.refresh();
    expect(provider.phase.kind).toBe("degraded");
    expect(provider.source).toBe("path");
    expect(provider.agents().map((a) => a.cmd)).toEqual(["agy", "pi", ""]);
    expect(fallbacks.length).toBe(1);

    // Second failure while already degraded should not spam fallback notifications.
    await provider.refresh();
    expect(fallbacks.length).toBe(1);

    // Fleet recovers with pi disabled -> provider switches back to fleet and hides pi.
    writeFileSync(modeFile, "ok");
    await provider.refresh();
    expect(provider.phase.kind).toBe("ready");
    expect(provider.source).toBe("fleet");
    expect(provider.agents().map((a) => a.cmd)).toEqual(["agy", ""]);
    expect(() => provider.resolveArgv("pi")).toThrow("unknown agent");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetAgentCatalogAdapter preserves lead_argv flags and orders is_lead_default first", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-agent-lead-argv-"));
  try {
    const clientsJson = JSON.stringify([
      {
        id: "claude",
        executable: "claude",
        enabled: true,
        installed: true,
        is_lead_default: false,
        default_model: "claude-opus-5-5",
        lead_model: null,
        lead_argv: ["claude", "--model", "claude-opus-5-5"],
      },
      {
        id: "opencode",
        executable: "opencode",
        enabled: true,
        installed: true,
        is_lead_default: false,
        lead_argv: ["/opt/opencode/bin/opencode", "--prompt", "hi"],
      },
      {
        id: "agy",
        executable: "agy",
        enabled: true,
        installed: true,
        is_lead_default: true,
        default_model: "gemini-4-neon-medium",
        lead_model: "gemini-4-neon-xhigh",
        lead_argv: ["agy", "--model", "gemini-4-neon-xhigh", "--dangerously-skip-permissions"],
      },
    ]);
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-lead-stub",
      `if [ "$1" = "clients" ] && [ "$2" = "--json" ]; then printf '%s' '${clientsJson}'; exit 0; fi; exit 1`,
    );

    const adapter = new FleetAgentCatalogAdapter({
      bin: fleetBin,
      env: {},
      whichFn: (cmd) => (cmd === "agy" || cmd === "claude" || cmd === "opencode" ? `/usr/bin/${cmd}` : null),
    });
    await adapter.refresh();

    expect(adapter.agents().map((a) => a.cmd)).toEqual(["agy", "claude", "opencode", ""]);
    expect(adapter.resolveArgv("agy")).toEqual([
      "/usr/bin/agy",
      "--model",
      "gemini-4-neon-xhigh",
      "--dangerously-skip-permissions",
    ]);
    expect(adapter.resolveArgv("claude")).toEqual(["/usr/bin/claude", "--model", "claude-opus-5-5"]);
    // Already-absolute argv[0] is preserved without clobbering.
    expect(adapter.resolveArgv("opencode")).toEqual(["/opt/opencode/bin/opencode", "--prompt", "hi"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetAgentCatalogAdapter falls back to agy --model (lead_model ?? default_model) when lead_argv is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-agent-model-fallback-"));
  try {
    const modeFile = join(dir, "mode");
    const withLeadModel = JSON.stringify([
      {
        id: "claude",
        executable: "claude",
        enabled: true,
        installed: true,
        is_lead_default: false,
        default_model: "claude-opus-5-5",
        lead_model: null,
      },
      {
        id: "agy",
        executable: "agy",
        enabled: true,
        installed: true,
        is_lead_default: true,
        default_model: "gemini-4-neon-medium",
        lead_model: "gemini-4-neon-xhigh",
      },
    ]);
    const withDefaultOnly = JSON.stringify([
      {
        id: "agy",
        executable: "agy",
        enabled: true,
        installed: true,
        is_lead_default: true,
        default_model: "gemini-4-neon-medium",
        lead_model: null,
      },
    ]);
    writeFileSync(modeFile, "lead");
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-model-stub",
      `mode=$(cat "${modeFile}")
if [ "$mode" = "lead" ]; then printf '%s' '${withLeadModel}'; else printf '%s' '${withDefaultOnly}'; fi`,
    );

    const adapter = new FleetAgentCatalogAdapter({
      bin: fleetBin,
      env: {},
      whichFn: (cmd) => (cmd === "agy" || cmd === "claude" ? `/usr/bin/${cmd}` : null),
    });
    await adapter.refresh();
    expect(adapter.agents().map((a) => a.cmd)).toEqual(["agy", "claude", ""]);
    expect(adapter.resolveArgv("agy")).toEqual(["/usr/bin/agy", "--model", "gemini-4-neon-xhigh"]);
    expect(adapter.resolveArgv("claude")).toEqual(["/usr/bin/claude"]);

    writeFileSync(modeFile, "default");
    await adapter.refresh();
    expect(adapter.resolveArgv("agy")).toEqual(["/usr/bin/agy", "--model", "gemini-4-neon-medium"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetAgentCatalogAdapter expands {cwd} template safely in --settings JSON and rejects missing cwd", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-agent-cwd-template-"));
  try {
    const clientsJson = JSON.stringify([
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
    ]);
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-cwd-stub",
      `if [ "$1" = "clients" ] && [ "$2" = "--json" ]; then printf '%s' '${clientsJson}'; exit 0; fi; exit 1`,
    );

    const adapter = new FleetAgentCatalogAdapter({
      bin: fleetBin,
      env: {},
      whichFn: (cmd) => (cmd === "agy" ? "/usr/bin/agy" : null),
    });
    await adapter.refresh();

    expect(() => adapter.resolveArgv("agy")).toThrow("folder is required");

    const folder = '/tmp/my "quoted" dir/repo';
    const argv = adapter.resolveArgv("agy", { cwd: folder });
    expect(argv.every((a) => !a.includes("{cwd}"))).toBe(true);
    const settingsIdx = argv.indexOf("--settings");
    expect(settingsIdx).toBeGreaterThan(0);
    const parsed: unknown = JSON.parse(argv[settingsIdx + 1]!);
    expect(parsed).toEqual({ trustedWorkspaces: [folder] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetAgentCatalogAdapter materializes real fleet CLI agy lead_argv without leaking {cwd}", async () => {
  const realFleet = Bun.which("fleet");
  if (!realFleet) return;
  const adapter = new FleetAgentCatalogAdapter({ bin: realFleet });
  await adapter.refresh();
  const hasAgy = adapter.agents().some((a) => a.cmd === "agy");
  if (!hasAgy) return;
  const folder = "/tmp/herdr-mobile-live-contract";
  const argv = adapter.resolveArgv("agy", { cwd: folder });
  expect(argv.every((a) => !a.includes("{cwd}"))).toBe(true);
  const idx = argv.indexOf("--settings");
  if (idx >= 0) {
    const parsed: unknown = JSON.parse(argv[idx + 1]!);
    expect(
      parsed && typeof parsed === "object" && !Array.isArray(parsed) && "trustedWorkspaces" in parsed
        ? parsed.trustedWorkspaces
        : null,
    ).toContain(folder);
  }
});
