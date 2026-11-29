import { expect, test } from "bun:test";
import { ActivityScreens, SCREEN_MAX_AGE, effectiveStatus, observeScreen, workingUnits, type Observation } from "../shared/activity.js";
import { activityScreens, screenTarget } from "../server/activity.ts";
import { Core } from "../server/core.ts";
import { slimState } from "../server/state.ts";

const working = "• Working (27s • esc to interrupt)\n\n› Ask Codex to do anything";
const read = (text: string) => ({ how: "screen", complete: true, text });

test("all 5,184 combinations of status, screen, eligibility and fork counts match the activity contract", () => {
  const words = [null, "idle", "done", "working", "blocked", "error"];
  const activities: Observation["activity"][] = ["unknown", "working", "working-composer", "blocked"];
  let checked = 0;
  for (const shown of words) for (const reported of words) for (const activity of activities) {
    const pair = [shown, reported];
    const expectedMain = !pair.includes("error") && {
      unknown: !pair.includes("blocked") && (shown ?? reported) === "working",
      working: !pair.includes("blocked"),
      "working-composer": true,
      blocked: false,
    }[activity];
    for (const live of [true, false]) for (const agent of [true, false]) {
      for (const recordsCount of [0, 1, 2]) for (const forks of [0, 1, 2]) {
        const records = Object.fromEntries([
          ...Array.from({ length: recordsCount }, (_, i) => [i, { state: "working" }]),
          ["A", { state: "done" }], ["B", { state: "error" }], ["C", { state: "blocked" }],
        ]);
        const expected = live && agent ? Number(expectedMain) + Math.max(recordsCount, forks) : 0;
        expect(workingUnits({ live, agent, shown, reported, records }, { activity, app: null, forks })).toBe(expected);
        checked++;
      }
    }
    expect(effectiveStatus(shown, reported, activity) === "working").toBe(expectedMain);
  }
  expect(checked).toBe(5184);
});

test("poll drops clean, expired, replaced and reset screens and keeps other terminals live", async () => {
  let now = 100;
  const clock = () => now;
  const cache = new ActivityScreens();
  const a = { address: "t1", live: true, revision: "one", watch: true };
  const b = { ...a, address: "other/t1" };
  const readWorking = async () => read(working);
  let changes = 0;
  const changed = () => { changes++; };

  await cache.poll([a], readWorking, changed, clock);
  expect(cache.get(a, now)?.activity).toBe("working-composer");
  expect(cache.get({ ...a, revision: "two" }, now)).toBeNull();
  expect(cache.get({ ...a, live: false }, now)).toBeNull();
  await cache.poll([a], async () => null, changed, clock);
  expect(cache.get(a, now)?.activity).toBe("working-composer");
  now += SCREEN_MAX_AGE;
  expect(cache.get(a, now)).toBeNull();
  await cache.poll([a], async () => ({ ...read(working), how: "log" }), changed, clock);
  expect(cache.get(a, now)).toBeNull();
  expect(changes).toBe(2);

  let release: (value: unknown) => void = () => {};
  const slow = new Promise(resolve => { release = resolve; });
  const oldRead = cache.poll([a], () => slow, changed, clock);
  await cache.poll([a, b], async addr => {
    expect(addr).toBe(b.address);
    return read(working);
  }, changed, clock);
  expect(cache.get(b, now)?.activity).toBe("working-composer");
  cache.reset();
  const replacement = { ...a, revision: "two" };
  await cache.poll([replacement], readWorking, changed, clock);
  release(read("Esc to cancel"));
  await oldRead;
  expect(cache.get(replacement, now)?.activity).toBe("working-composer");

  await cache.poll([replacement], async () => read("› Ask Codex to do anything"), changed, clock);
  expect(cache.get(replacement, now)).toBeNull();
  const pending = cache.poll([replacement], async () => {
    now += SCREEN_MAX_AGE;
    return read(working);
  }, changed, clock);
  await pending;
  expect(cache.get(replacement, now)).toBeNull();
});

test("mobile space totals include hidden descendants and fork units under a blocked pane that changed spaces", async () => {
  const core = new Core();
  core.up = true;
  core.hello = { core: { name: "desk" } };
  core.doc = { spaces: [
    { id: "s1", tabs: [] },
    { id: "s2", tabs: [{ root: { type: "block", content: { terminal: "parent" } } }] },
  ] };
  const parent = {
    address: "parent", state: "live", status: { app: "claude-code", state: "blocked" },
    labels: { "herdr.space": "s1" }, records: { a: { state: "working" } },
  };
  const child = { address: "child", parent: "desk/parent", state: "live", status: { state: "working" } };
  const exit = { ...child, address: "exit", state: "finished" };
  core.terminals = new Map([parent, child, exit].map(t => [t.address, t]));
  const footer = "● main\n◯ fork One\n◯ fork Two\n◯ fork Three";

  try {
    await activityScreens.poll([screenTarget(parent)], async () => read(footer), () => {});
    expect(slimState(core).active).toEqual({ s1: 0, s2: 4 });
    core.up = false;
    expect(slimState(core).active).toEqual({ s1: 0, s2: 0 });
  } finally {
    activityScreens.reset();
  }
});

test("a Codex turn waiting for background commands remains active", () => {
  const footer = "• Waiting for background terminal (13m 11s • esc to interrupt) · 2 background terminals running · /ps to view · /stop to close";
  const screen = observeScreen(`${footer}\n  └ python3 - <<'PY'…\n\n› Ask Codex to do anything`);
  expect(screen.app).toBe("codex");
  expect(workingUnits({ live: true, agent: true, reported: "idle" }, screen)).toBe(1);
});
