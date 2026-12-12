import { test, expect } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyBotStatus,
  createBotProvider,
  FallbackBotProvider,
  FleetSnapshotBotAdapter,
  StateFileBotAdapter,
} from "../server/bots.ts";
import { botStatusLabel } from "../web/src/model.ts";

function makeExecutableScript(dir: string, name: string, body: string): string {
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/usr/bin/env sh\n${body}\n`);
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

test("classifyBotStatus and botStatusLabel cover closed BotStatus variants", () => {
  expect(classifyBotStatus(null, 0, false)).toEqual({ kind: "never_run" });
  expect(classifyBotStatus("quiet", 100, false)).toEqual({ kind: "quiet", at: 100 });
  expect(classifyBotStatus("notify", 200, true)).toEqual({ kind: "notified", at: 200, unread: true });
  expect(classifyBotStatus("error", 300, true)).toEqual({ kind: "error", at: 300, unread: true });
  expect(classifyBotStatus("skipped", 400, false)).toEqual({ kind: "other", outcome: "skipped", at: 400, unread: false });

  expect(botStatusLabel({ name: "a", space: "s1", unread: false, summary: "", at: 0, outcome: null, status: { kind: "never_run" } })).toBe("Not run yet");
  expect(botStatusLabel({ name: "a", space: "s1", unread: false, summary: "", at: 1, outcome: "quiet", status: { kind: "quiet", at: 1 } })).toBe("Quiet");
  expect(botStatusLabel({ name: "a", space: "s1", unread: true, summary: "", at: 1, outcome: "notify", status: { kind: "notified", at: 1, unread: true } })).toBe("Notified");
  expect(botStatusLabel({ name: "a", space: "s1", unread: true, summary: "", at: 1, outcome: "error", status: { kind: "error", at: 1, unread: true } })).toBe("Failed");
  expect(botStatusLabel({ name: "a", space: "s1", unread: false, summary: "", at: 1, outcome: "custom", status: { kind: "other", outcome: "custom", at: 1, unread: false } })).toBe("custom");
});

test("StateFileBotAdapter reads real state.json, caches by mtime, and tracks updates", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-bots-file-"));
  try {
    const statePath = join(dir, "state.json");
    const adapter = new StateFileBotAdapter(statePath);

    // Missing file returns empty list cleanly.
    expect(await adapter.refresh()).toBe(false);
    expect(adapter.list()).toEqual([]);

    const ts = "2026-12-01T10:00:00Z";
    writeFileSync(
      statePath,
      JSON.stringify({
        bots: {
          "ops-watch": {
            space_id: "sp-ops",
            unread: true,
            summary: "1 alert",
            last_run_at: ts,
            last_outcome: "notify",
          },
          "no-space": { unread: false },
        },
      }),
    );

    expect(await adapter.refresh()).toBe(true);
    expect(adapter.phase.kind).toBe("ready");
    expect(adapter.source).toBe("state_file");
    expect(adapter.list()).toEqual([
      {
        name: "ops-watch",
        space: "sp-ops",
        unread: true,
        summary: "1 alert",
        at: Date.parse(ts),
        outcome: "notify",
        status: { kind: "notified", at: Date.parse(ts), unread: true },
      },
    ]);

    // Unchanged mtime skips re-read.
    expect(await adapter.refresh()).toBe(false);

    // Update file and bump mtime.
    writeFileSync(
      statePath,
      JSON.stringify({
        bots: {
          "ops-watch": {
            space_id: "sp-ops",
            unread: false,
            summary: "All clear",
            last_run_at: ts,
            last_outcome: "quiet",
          },
        },
      }),
    );
    const future = new Date(Date.now() + 2000);
    utimesSync(statePath, future, future);

    expect(await adapter.refresh()).toBe(true);
    expect(adapter.list()[0].status).toEqual({ kind: "quiet", at: Date.parse(ts) });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FleetSnapshotBotAdapter reads bots from real fleet snapshot --json output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-bots-fleet-"));
  try {
    const payload = JSON.stringify({
      schema: 1,
      bots: [
        {
          name: "triage",
          space_id: "sp-triage",
          unread: true,
          summary: "2 items need review",
          last_run_at: "2026-12-01T12:00:00Z",
          last_outcome: "notify",
        },
      ],
    });
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-snap",
      `if [ "$1" = "snapshot" ] && [ "$2" = "--json" ]; then printf '%s' '${payload}'; exit 0; fi; exit 1`,
    );

    const adapter = new FleetSnapshotBotAdapter({ bin: fleetBin });
    expect(await adapter.refresh()).toBe(true);
    expect(adapter.source).toBe("fleet_snapshot");
    expect(adapter.phase.kind).toBe("ready");
    expect(adapter.list()).toEqual([
      {
        name: "triage",
        space: "sp-triage",
        unread: true,
        summary: "2 items need review",
        at: Date.parse("2026-12-01T12:00:00Z"),
        outcome: "notify",
        status: { kind: "notified", at: Date.parse("2026-12-01T12:00:00Z"), unread: true },
      },
    ]);
    // Same snapshot -> unchanged.
    expect(await adapter.refresh()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FallbackBotProvider falls back to state.json when fleet snapshot omits bots, respects backoff, and recovers", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-bots-fallback-"));
  try {
    const statePath = join(dir, "state.json");
    writeFileSync(
      statePath,
      JSON.stringify({
        bots: {
          "daily-check": {
            space_id: "sp-daily",
            unread: false,
            summary: "Quiet run",
            last_run_at: "2026-12-01T08:00:00Z",
            last_outcome: "quiet",
          },
        },
      }),
    );

    const modeFile = join(dir, "mode");
    writeFileSync(modeFile, "no-bots");
    const fleetBin = makeExecutableScript(
      dir,
      "fleet-snap-mode",
      `mode=$(cat "${modeFile}")
if [ "$mode" = "no-bots" ]; then printf '{"schema":1,"nodes":[]}'; exit 0; fi
printf '{"schema":1,"bots":{"from-fleet":{"space_id":"sp-fleet","unread":true,"summary":"Fleet bot","last_run_at":"2026-12-01T09:00:00Z","last_outcome":"notify"}}}'`,
    );

    let now = 10_000;
    const fallbacks: string[] = [];
    const primary = new FleetSnapshotBotAdapter({ bin: fleetBin });
    const fallback = new StateFileBotAdapter(statePath);
    const provider = new FallbackBotProvider(primary, fallback, 60_000, () => now, (reason) => fallbacks.push(reason));

    // Initial refresh: snapshot omits bots -> degrades to state_file.
    expect(await provider.refresh()).toBe(true);
    expect(provider.phase.kind).toBe("degraded");
    expect(provider.source).toBe("state_file");
    expect(provider.list().map((b) => b.name)).toEqual(["daily-check"]);
    expect(fallbacks).toEqual(["fleet snapshot does not include bots"]);

    // Enable bots in fleet snapshot, but within backoff window provider stays on fast state_file.
    writeFileSync(modeFile, "with-bots");
    now += 5_000;
    expect(await provider.refresh()).toBe(false);
    expect(provider.source).toBe("state_file");

    // Advance past backoff window -> re-probes fleet snapshot and upgrades to fleet_snapshot.
    now += 60_000;
    expect(await provider.refresh()).toBe(true);
    expect(provider.phase.kind).toBe("ready");
    expect(provider.source).toBe("fleet_snapshot");
    expect(provider.list().map((b) => b.name)).toEqual(["from-fleet"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createBotProvider returns StateFileBotAdapter directly when fleet is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-bots-standalone-"));
  try {
    const statePath = join(dir, "state.json");
    writeFileSync(statePath, JSON.stringify({ bots: {} }));
    const provider = createBotProvider({
      bin: "fleet",
      statePath,
      whichFn: () => null,
    });
    expect(provider.source).toBe("state_file");
    await provider.refresh();
    expect(provider.list()).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
