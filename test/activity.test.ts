import { expect, test } from "bun:test";
import { ActivityScreens, SCREEN_MAX_AGE, displayStatus, observeScreen, tabMarks, threadActivity, workingUnits, type Observation } from "../shared/activity.js";
import { desktopThread, screenTarget as desktopTarget } from "../shared/desktop-activity.js";
import { activityScreens, screenTarget } from "../server/activity.ts";
import { Core, applyEvent } from "../server/core.ts";
import { disconnectedState, kindOf } from "../web/src/model.ts";
import { slimState, slimTerminal } from "../server/state.ts";

const working = "• Working (27s • esc to interrupt)\n\n› Ask Codex to do anything";
const read = (text: string) => ({ how: "screen", complete: true, text });
const rule = "────────────────────────────────────────";
const agComposer = `⠿  3/3 steps · Generating...\n${rule}\n>\n${rule}`;
const agWorking = `${agComposer}\nesc to cancel    accept-edits · Gemini 4 Neon · medium`;
const agIdle = `${agComposer}\n? for shortcuts    accept-edits · Gemini 4 Neon · medium`;

test("all combinations of status, screen, eligibility and fork counts match the activity contract", () => {
  const words = [null, "idle", "done", "working", "blocked", "error"];
  const activities: Observation["activity"][] = ["unknown", "working", "working-composer", "waiting", "waiting-composer", "blocked", "background-only"];
  let checked = 0;
  for (const shown of words) for (const reported of words) for (const activity of activities) {
    const pair = [shown, reported];
    const expectedMain = !pair.includes("error") && {
      unknown: !pair.includes("blocked") && pair.includes("working"),
      working: !pair.includes("blocked"),
      "working-composer": true,
      waiting: !pair.includes("blocked"),
      "waiting-composer": true,
      blocked: false,
      "background-only": false,
    }[activity];
    for (const live of [true, false]) for (const agent of [true, false]) {
      for (const recordsCount of [0, 1, 2]) for (const forks of [0, 1, 2]) {
        const records = Object.fromEntries([
          ...Array.from({ length: recordsCount }, (_, i) => [i, { state: "working" }]),
          ["A", { state: "done" }], ["B", { state: "error" }], ["C", { state: "blocked" }],
        ]);
        const expected = live ? Number(agent && expectedMain) + Math.max(recordsCount, forks) : 0;
        expect(workingUnits(threadActivity({ live, agent, shown, reported, records }, { activity, app: null, forks }))).toBe(expected);
        checked++;
      }
    }
    expect(displayStatus(threadActivity({ live: true, agent: true, shown, reported }, { activity, app: null, forks: 0 }).phase) === "working").toBe(expectedMain);
  }
  expect(checked).toBe(9072);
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
  expect(workingUnits(threadActivity({ live: true, agent: true, reported: "idle" }, screen))).toBe(1);
});

test("Antigravity's composer shows work despite a Claude Code tab label or a completed report", async () => {
  const terminal = {
    address: "t5c7", state: "live", pid: 10, foreground: { name: "antigravity" },
    status: { app: "antigravity", state: "done" }, labels: { "herdr.space": "obsidian" },
  };
  const desktop = { ...terminal, status: "done", report: terminal.status, program: { key: "claude-code" } };
  const target = desktopTarget(desktop);
  const screens = new ActivityScreens();
  expect(desktopTarget({ ...desktop, program: undefined }).watch).toBe(true);
  expect(screenTarget(terminal).watch).toBe(true);

  await screens.poll([target], async () => read(agWorking), () => {});
  const thread = desktopThread(desktop, "idle", screens.get(target));
  expect(displayStatus(thread.phase)).toBe("working");
  expect(workingUnits(thread)).toBe(1);
  const mobile = slimTerminal(terminal, screens.get(target));
  expect(mobile).toMatchObject({ app: "antigravity", active: 1 });
  expect(kindOf(mobile)).toBe("working");

  await screens.poll([target], async () => read(agIdle), () => {});
  expect(workingUnits(desktopThread(desktop, "idle", screens.get(target)))).toBe(0);
});

test("an Antigravity turn and Claude Code workers each count in the same space", async () => {
  const parent = {
    address: "t1", state: "live", pid: 10, foreground: { name: "antigravity" },
    status: { app: "antigravity", state: "done" }, labels: { "herdr.space": "obsidian" },
    records: { fork: { app: "claude-code", state: "working" } },
  };
  const child = {
    address: "t2", parent: parent.address, state: "live", pid: 20,
    status: { app: "claude-code", state: "working" },
  };
  const core = new Core();
  core.up = true;
  core.doc = { spaces: [{ id: "obsidian" }] };
  core.terminals = new Map([parent, child].map(t => [t.address, t]));

  try {
    const target = screenTarget(parent);
    await activityScreens.poll([target], async () => read(agWorking), () => {});
    expect(slimState(core).active).toEqual({ obsidian: 3 });
    await activityScreens.poll([target], async () => read(agIdle), () => {});
    expect(slimState(core).active).toEqual({ obsidian: 2 });
  } finally {
    activityScreens.reset();
  }
});

test("the live Obsidian footer counts Antigravity tasks while its composer accepts input", () => {
  const footer = " · 1 task(s) · /tasks";
  const screen = observeScreen(`${agIdle}${footer}`);
  const terminal = { address: "t5c7", state: "live", pid: 10, foreground: { name: "antigravity" } };
  for (const state of ["done", "working"]) {
    const report = { app: "claude-code", state };
    const desktop = desktopThread({ ...terminal, status: state, report }, state, screen);
    expect(desktop.forks).toBe(1);
    expect(workingUnits(desktop)).toBe(1);
    const mobile = slimTerminal({ ...terminal, status: report }, screen);
    expect(mobile).toMatchObject({ app: "antigravity", active: 1, subs: ["working"] });
    expect(tabMarks([displayStatus(desktop.phase), ...mobile.subs], state === "done")).toEqual(["working"]);
  }
  const busyWithTasks = observeScreen(`${agWorking} · 2 tasks`);
  expect(workingUnits(desktopThread(terminal, null, busyWithTasks))).toBe(3);
  expect(observeScreen(`${agIdle}${footer}\n${agIdle}`).forks).toBe(0);
  expect(observeScreen(`? for shortcuts    accept-edits · Gemini 4 Neon · medium${footer}`).forks).toBe(0);
});

test("a worker's own report counts even before the parent reports an agent", () => {
  const terminal = { address: "t1", state: "live", pid: 10, records: { fork: { app: "claude-code", state: "working" } } };
  expect(workingUnits(desktopThread(terminal, null, null))).toBe(1);
  expect(slimTerminal(terminal).active).toBe(1);
  expect(workingUnits(desktopThread({ ...terminal, state: "finished" }, null, null))).toBe(0);
});

test("tab marks keep the spinner visible when any pane or worker is active", () => {
  expect(tabMarks(["done", "working"], true)).toEqual(["working"]);
  expect(tabMarks([null, "working"], false)).toEqual(["working"]);
  expect(tabMarks(["blocked", "working", "working"], true)).toEqual(["blocked", "working"]);
  expect(tabMarks(["blocked", "done"], true)).toEqual(["blocked"]);
  expect(tabMarks(["done", "idle"], true)).toEqual(["done"]);
  expect(tabMarks(["done", "idle"], false)).toEqual([]);
});

test("Antigravity requires the live composer and preserves approval prompts", () => {
  expect(observeScreen(agIdle).activity).toBe("unknown");
  expect(observeScreen("⠿  3/3 steps · Generating...\nesc to cancel").activity).toBe("unknown");
  expect(observeScreen("Do you want to proceed?\nesc to cancel").activity).toBe("blocked");
});

test("A thread keeps its background wait visible as working on mobile", async () => {
  const core = new Core();
  core.up = true;
  core.doc = { spaces: [{ id: "project" }] };
  const worker = {
    address: "t9", state: "live", foreground: { name: "codex" },
    status: { app: "codex", state: "idle" }, labels: { "herdr.space": "project" },
  };
  core.terminals.set(worker.address, worker);
  const screen = [
    "• Waiting for background terminal (1h 08m 02s • esc to interrupt) · 2 background terminals running · /ps to view · /stop to close",
    "  └ python3 watch.py",
    "",
    "     ⚠ weekly limit: 22% left · resets at 7:05 AM on 5 Dec · /status",
    "",
    "› Ask Codex to do anything",
    "",
    "  Codex · ~/Work/project · Run checks",
    "  ← for agents · ? for shortcuts     Pursuing goal (1h 7m) · ⚠ 1 warning · f2 to view",
  ].join("\n");
  try {
    await activityScreens.poll([screenTarget(worker)], async () => read(screen), () => {});
    const state = slimState(core);
    expect(state.active["project"]).toBe(1);
    expect(state.terminals[0]).toMatchObject({ st: "working", phase: "waiting" });
    expect(kindOf(state.terminals[0])).toBe("working");
    const disconnected = disconnectedState(state);
    expect(disconnected.active).toEqual({});
    expect(disconnected.terminals[0]).toMatchObject({ st: null, phase: "unavailable", active: 0 });

    applyEvent(core.terminals, { type: "lost", terminal: worker.address });
    expect(slimState(core).active["project"]).toBe(0);
    expect(slimState(core).terminals[0]).toMatchObject({ st: null, phase: "unavailable", active: 0 });
    core.up = false;
    expect(slimState(core).terminals[0]).toMatchObject({ st: null, phase: "unavailable", active: 0 });
  } finally {
    activityScreens.reset();
  }
});


test("an artifact review and auto-resolved hooks do not mark a terminal as needing input", () => {
  const terminal = { address: "t1", state: "live", pid: 10 };
  const artifact = { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" };
  const review = observeScreen("The report is ready.\n1 artifact · /artifact to review\n────────────────────\n>");
  expect(kindOf(slimTerminal({ ...terminal, status: artifact }, review))).toBe("idle");
  expect(desktopThread({ ...terminal, status: "blocked", report: artifact }, "blocked", review).phase).toBe("idle");

  for (const app of ["codex", "claude-code"]) {
    for (const kind of ["permission", "question"]) {
      const status = { app, state: "blocked", kind };
      const desktop = { ...terminal, status: "blocked", report: status };
      expect(kindOf(slimTerminal({ ...terminal, status }))).toBe("idle");
      expect(kindOf(slimTerminal({ ...terminal, status }, observeScreen(working)))).toBe("working");
      expect(desktopThread(desktop, "blocked", null).phase).toBe("idle");
      expect(desktopThread(desktop, "blocked", observeScreen(working)).phase).toBe("working");
    }
  }
  const parent = { ...terminal, status: { app: "codex", state: "idle" }, records: { a: artifact } };
  expect(kindOf(slimTerminal(parent))).toBe("idle");
});

test("an active prompt, sign-in requirement, or exhausted quota still needs input", () => {
  const terminal = { address: "t1", state: "live", pid: 10 };
  const question = observeScreen("Which option should I use?\nEnter to submit answer");
  expect(kindOf(slimTerminal({ ...terminal, status: { app: "codex", state: "blocked", kind: "question" } }, question))).toBe("needs");
  const approval = observeScreen("Allow command?\nPress enter to confirm or esc to cancel");
  expect(kindOf(slimTerminal({ ...terminal, status: { app: "codex", state: "blocked", kind: "permission" } }, approval))).toBe("needs");

  const artifact = { ...terminal, status: { app: "antigravity", state: "blocked", kind: "permission", msg: "Approve plan" } };
  const desktop = { ...terminal, status: "blocked", report: artifact.status };
  expect(screenTarget(artifact).watch).toBe(true);
  expect(desktopTarget(desktop).watch).toBe(true);
  const plan = observeScreen("Approve plan?\n› 1. Approve\n  2. Reject");
  expect(kindOf(slimTerminal(artifact, plan))).toBe("needs");
  expect(desktopThread(desktop, "blocked", plan).phase).toBe("blocked");
  expect(kindOf(slimTerminal({ ...terminal, status: { app: "codex", state: "blocked", kind: "auth" } }))).toBe("needs");
  expect(kindOf(slimTerminal({ ...terminal, status: { app: "codex", state: "error", msg: "Usage limit reached" } }))).toBe("needs");
});
