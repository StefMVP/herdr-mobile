import { test, expect } from "bun:test";
import { Core, CLOSE, DATA, encode, FrameReader, applyEvent, type Terminal } from "../server/core.ts";
import { check, authConfig, whois, clearWhoisCache, type AuthConfig } from "../server/auth.ts";
import { EventLog } from "../server/log.ts";
import { accumulateWheelLines, captureScroll, drainScrollBatch, findRestoredViewportY, inertiaStep, mouseWheelCell, reattachHistoryLines, type ScrollBufferLike } from "../shared/scroll.ts";
import { BgStreamBuffer } from "../server/bg-buffer.ts";
import { prepareHtml, renderMarkdownPage } from "../server/render.ts";
import { resolveUnder, pickMain, titleOf, rootsFromEnv, labelRoots, ReportIndex } from "../server/reports.ts";
import { encodeMuxFrame, decodeMuxFrame, formatPastePayload } from "../shared/mux.ts";
import { lastSaid } from "../server/peek.ts";
import { slimTerminal, subsOf } from "../server/state.ts";
import { observeScreen, screenForks } from "../shared/activity.js";
import { renameSpace } from "../server/app.ts";
import { PathDiscoveryAgentCatalogAdapter } from "../server/agent-catalog.ts";
import { AGENTS, kindOf, inbox, leadOf, spaceTerminals, isUnattachedChild, placeOf, userSpaces, userTerminals, homeLink, linkPattern, findTerm, type State, type T } from "../web/src/model.ts";
import { countBySpace } from "../shared/activity.js";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, utimesSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("frames survive arbitrary chunk boundaries", () => {
  const a = encode(0, 0, new TextEncoder().encode('{"id":1}'));
  const b = encode(7, 2, new Uint8Array([1, 2, 3]));
  const all = new Uint8Array([...a, ...b]);
  for (let cut = 0; cut <= all.length; cut++) {
    const r = new FrameReader();
    const got = [...r.push(all.slice(0, cut)), ...r.push(all.slice(cut))];
    expect(got.map(([c, k, p]) => [c, k, p.length])).toEqual([[0, 0, 8], [7, 2, 3]]);
  }
});

test("events update, replace and remove terminal records", () => {
  const m = new Map<string, Terminal>([["t1", { address: "t1", turn: 1, labels: {}, state: "live" }]]);
  expect(applyEvent(m, { type: "turn", terminal: "t1", data: { turn: 2 } })).toBe(true);
  expect(m.get("t1")!.turn).toBe(2);
  applyEvent(m, { type: "labels", terminal: "t1", data: { labels: { "herdr.seen": "2" } } });
  expect(m.get("t1")!.labels["herdr.seen"]).toBe("2");
  applyEvent(m, { type: "created", terminal: "t2", data: { address: "t2", state: "live" } });
  expect(m.has("t2")).toBe(true);
  applyEvent(m, { type: "removed", terminal: "t2", data: {} });
  expect(m.has("t2")).toBe(false);
  expect(applyEvent(m, { type: "turn", terminal: "nope", data: { turn: 1 } })).toBe(false);
});

const cfg: AuthConfig = { logins: new Set(["ana@example.com"]), devices: new Set(["desk", "ana-phone"]) };
const req = (h: Record<string, string>) => new Request("https://desk.example/", { headers: h });
const who = (map: Record<string, [string, string]>) => async (ip: string) => map[ip] ? { Node: { ComputedName: map[ip][0] }, UserProfile: { LoginName: map[ip][1] } } : null;
test("only the allowed login on allowed devices gets in", async () => {
  const run = who({ "100.1.1.1": ["ana-phone", "ana@example.com"], "100.2.2.2": ["mini1", "ana@example.com"], "100.3.3.3": ["bos-laptop", "bo@example.com"] });
  const ok = await check(req({ "tailscale-user-login": "ana@example.com", "x-forwarded-for": "100.1.1.1" }), "127.0.0.1", cfg, run);
  expect(ok.ok).toBe(true);
  expect((await check(req({ "tailscale-user-login": "ana@example.com", "x-forwarded-for": "100.2.2.2" }), "127.0.0.1", cfg, run)).ok).toBe(false);
  expect((await check(req({ "tailscale-user-login": "bo@example.com", "x-forwarded-for": "100.3.3.3" }), "127.0.0.1", cfg, run)).ok).toBe(false);
  // A spoofed login header from another person's device fails the whois match.
  expect((await check(req({ "tailscale-user-login": "ana@example.com", "x-forwarded-for": "100.3.3.3" }), "127.0.0.1", cfg, run)).ok).toBe(false);
  expect((await check(req({}), "127.0.0.1", cfg, run)).ok).toBe(false);
  expect((await check(req({ "tailscale-user-login": "ana@example.com", "x-forwarded-for": "100.1.1.1" }), "100.1.1.1", cfg, run)).ok).toBe(false);
});

const t = (o: Partial<T>): T => ({ a: "t1", name: null, title: "", cwd: "/x", live: true, st: "idle", msg: null, app: "claude", turn: 0, seen: null, pin: false, space: null, tab: null, role: null, parent: null, cols: 80, rows: 24, created: 0, changed: 0, ...o });
test("inbox kinds follow docs/labels.md", () => {
  expect(kindOf(t({ st: "blocked" }))).toBe("needs");
  expect(kindOf(t({ st: "working", turn: 5, seen: 1 }))).toBe("working");
  expect(kindOf(t({ st: "idle", turn: 5, seen: 4 }))).toBe("done");
  expect(kindOf(t({ st: "done", turn: 5, seen: 5 }))).toBe("idle");
  expect(kindOf(t({ st: "done", seen: null }))).toBe("done");
});
test("inbox puts pinned first, then needs/done/working/idle; helpers fold into the parent", () => {
  const s: State = { up: true, core: "desk", at: 0, spaces: [], terminals: [
    t({ a: "w", st: "working", changed: 5 }), t({ a: "n", st: "blocked", changed: 1 }), t({ a: "p", st: "idle", pin: true }),
    t({ a: "d", st: "idle", turn: 3, seen: 2 }), t({ a: "k", st: "working", parent: "desk/w" }), t({ a: "sh", st: null }),
  ] };
  expect(inbox(s).map((r) => r.t.a)).toEqual(["p", "n", "d", "w"]);
  expect(inbox(s).find((r) => r.t.a === "w")!.kids.map((k) => k.a)).toEqual(["k"]);
  // A helper that needs you lifts its parent's row.
  s.terminals.find((x) => x.a === "k")!.st = "blocked";
  expect(inbox(s).find((r) => r.t.a === "w")!.kind).toBe("needs");
});

test("leads mode: one row per space; the lead label wins, else the first pane; others count as helpers", () => {
  const tab = (...ts: string[]) => ({ id: "tb", name: "1", root: { d: "row" as const, c: ts.map((x) => ({ t: x })) } });
  const s: State = { up: true, core: "desk", at: 0, terminals: [
    t({ a: "first", st: "idle", created: 1 }), t({ a: "boss", st: "idle", lead: true, created: 2 }), t({ a: "w", st: "working" }),
    t({ a: "h", st: "blocked", parent: "desk/w" }), t({ a: "solo", st: "working", changed: 9 }),
    t({ a: "x1", st: "working", created: 5 }), t({ a: "x2", st: "idle", created: 6 }),
  ], spaces: [
    { id: "A", name: "A", folder: "/a", tabs: [tab("first", "boss"), { ...tab("w"), id: "tb2" }] },
    { id: "B", name: "B", folder: "/b", tabs: [tab("x2", "x1")] },
  ] };
  expect(leadOf(s, s.spaces[0])!.a).toBe("boss");
  expect(leadOf(s, s.spaces[1])!.a).toBe("x2");
  const rows = inbox(s, "", "leads");
  expect(rows.map((r) => r.t.a)).toEqual(["boss", "solo", "x2"]);
  const a = rows.find((r) => r.t.a === "boss")!;
  expect(a.kids.map((k) => k.a).sort()).toEqual(["first", "h", "w"]);
  expect(a.kind).toBe("needs"); // its helper h is blocked
  expect(inbox(s).length).toBe(6); // "all" keeps every top-level agent
});

test("lastSaid takes the newest prose paragraph above the input box", () => {
  const agy = [
    "● Explored 2 files (a.md, b.md)",
    "  Started the gateway and launched the replay of",
    "  tape.json. Waiting for the render to finish.",
    "○ Thought for 6.1s (Conditional check on gate...)",
    "○ Running (python3 -c ' import socket...) (ctrl+o to expand)",
    "  Restarted the gateway and started the replay of",
    "  tape.json. Waiting for completion (~11 min).",
    "  └ Tip: Use /diff to view uncommitted changes in your",
    "  ▸ <hc from=\"t4sj x\">x done: PR #160</hc>",
    "────────────────────────────",
    "> Accept-edits mode: file edits auto-approved (shift+tab to cycle)",
    "────────────────────────────",
    "  ● [16:09:44] python3 -c ' import socket ... running",
    "? for shortcuts                       accept-edits · Gemini",
  ].join("\n");
  expect(lastSaid(agy)).toBe("Restarted the gateway and started the replay of tape.json. Waiting for completion (~11 min).");
  const claude = ["● I fixed the flaky test.", "  It passed 5 runs.", "● Bash(bun test)", "  ⎿  10 pass", "", "✻ Cooked for 15s", "╭────╮", "│ >  │", "╰────╯"].join("\n");
  expect(lastSaid(claude)).toBe("I fixed the flaky test. It passed 5 runs.");
  expect(lastSaid("────\n> \n")).toBe("");
});

test("printed links map to the home route", () => {
  const me = { home: "/home/user", links: ["http://localhost:8766/files/"] };
  expect(homeLink("http://localhost:8766/files/code/reports/a/index.html", me)).toBe("code/reports/a/index.html");
  expect(homeLink("file:///home/user/code/x.md", me)).toBe("code/x.md");
  expect(homeLink("/srv/other/x.md", me)).toBe(null);
  expect(homeLink("https://example.com", me)).toBe(null);
  expect(homeLink("/home/user/x.md", { home: null, links: [] })).toBe(null); // home files off
  expect("see /home/user/r/a.html and https://x.dev/p".match(linkPattern(me))).toEqual(["/home/user/r/a.html", "https://x.dev/p"]);
  expect("see /home/user/r/a.html".match(linkPattern({ home: null, links: [] }))).toBe(null);
});

test("report roots: ~ and * expand; labels drop the shared folder and /reports", () => {
  const h = mkdtempSync(join(tmpdir(), "hm-home-"));
  for (const d of ["code/app-a/reports", "code/tools/reports", "code/empty", "notes"]) mkdirSync(join(h, d), { recursive: true });
  const roots = rootsFromEnv({ HM_REPORT_ROOTS: "~/code/*/reports:~/notes:~/missing" }, h);
  expect(roots.map((r) => [r.path.slice(h.length), r.label])).toEqual([["/code/app-a/reports", "code/app-a"], ["/code/tools/reports", "code/tools"], ["/notes", "notes"]]);
  expect(rootsFromEnv({ HM_REPORT_ROOTS: "~/code/*/reports" }, h).map((r) => r.label)).toEqual(["app-a", "tools"]);
  expect(labelRoots([join(h, "w/a/reports"), join(h, "w/z/b/reports"), "/srv/data/lake/reports"], h).map((r) => r.label)).toEqual(["a", "z/b", "lake"]);
  expect(rootsFromEnv({}, h)).toEqual([]); // ~/reports is the default, and it is missing here
});

test("access needs explicit logins and devices", () => {
  const c = authConfig({});
  expect(c.logins.size + c.devices.size).toBe(0);
  expect([...authConfig({ HM_ALLOWED_LOGINS: "A@x.com, b@x.com", HM_ALLOWED_DEVICES: "phone" }).logins]).toEqual(["a@x.com", "b@x.com"]);
});

test("html gets a viewport and local paths are rewritten", () => {
  const out = prepareHtml('<html><head><title>x</title></head><img src="file:///home/user/Work/a.png"><a href="/home/user/Work/b.md">', "/home/user");
  expect(out).toContain('name="viewport"');
  expect(out).toContain('src="/f/h/Work/a.png"');
  expect(out).toContain('href="/f/h/Work/b.md"');
  expect(prepareHtml('<head><meta name="viewport" content="width=device-width">').match(/viewport/g)!.length).toBe(1);
  expect(renderMarkdownPage("# T\n\n|a|b|\n|-|-|\n|1|2|", "x.md")).toContain('<div class="tw"><table>');
});

test("files cannot leave their root", async () => {
  const d = mkdtempSync(join(tmpdir(), "hm-"));
  mkdirSync(join(d, "root/sub"), { recursive: true });
  writeFileSync(join(d, "root/sub/a.md"), "# A");
  writeFileSync(join(d, "secret"), "x");
  symlinkSync(join(d, "secret"), join(d, "root/link"));
  const root = { id: "0", label: "r", path: join(d, "root") };
  expect(await resolveUnder(root, "sub/a.md")).toBe(join(d, "root/sub/a.md"));
  expect(await resolveUnder(root, "../secret")).toBe(null);
  expect(await resolveUnder(root, "link")).toBe(null);
});

test("main document prefers a shallow index", () => {
  const f = (p: string, kind: any, mtime = 0) => ({ p, kind, size: 1, mtime });
  expect(pickMain([f("g/deep/x/report.md", "md", 9), f("g/index.html", "html", 1)])!.p).toBe("g/index.html");
  expect(pickMain([f("g/a.md", "md", 1), f("g/b.html", "html", 0)])!.p).toBe("g/b.html");
  expect(titleOf("html", "<title>A &amp; B</title>")).toBe("A & B");
  expect(titleOf("md", "intro\n# Heading *x*\n")).toBe("Heading x");
});

test("a terminal route finds its terminal by address or by name", () => {
  const s: State = { up: true, core: "desk", at: 0, spaces: [], terminals: [t({ a: "t9", name: "hm-e2e" })] };
  expect(findTerm(s, "t9")?.a).toBe("t9");
  expect(findTerm(s, "hm-e2e")?.a).toBe("t9");
  expect(findTerm(s, "nope")).toBeUndefined();
});

test("bot spaces stay out of the inbox and the spaces list", () => {
  const mk = (a: string, space: string) => ({ a, name: null, title: "", cwd: "/x", live: true, st: "done", msg: null, app: "codex", turn: 2, seen: 1, pin: false,
    space, tab: null, role: null, parent: null, cols: 80, rows: 24, created: 1, changed: 1 }) as T;
  const node = (t: string) => ({ d: "row" as const, c: [{ t }] });
  const s: State = { up: true, core: "c", at: 0, terminals: [mk("u1", "s1"), mk("b1", "s2")],
    spaces: [{ id: "s1", name: "work", folder: "/x", tabs: [{ id: "a", name: "1", root: node("u1") }] }, { id: "s2", name: "bot", folder: "/x", tabs: [{ id: "b", name: "1", root: node("b1") }] }],
    bots: [{ name: "bot", space: "s2", unread: true, summary: "", at: 0, outcome: null }] };
  for (const mode of ["leads", "all"] as const) expect(inbox(s, "", mode).map((r) => r.t.a)).toEqual(["u1"]);
  expect(userSpaces(s).map((x) => x.id)).toEqual(["s1"]);
  expect(userTerminals(s).map((t) => t.a)).toEqual(["u1"]);
  expect(inbox({ ...s, bots: [] }, "", "leads").map((r) => r.t.a).sort()).toEqual(["b1", "u1"]);
});

test("bots come from herdr-bot state; a broken file gives none", async () => {
  const { parseBots } = await import("../server/bots.ts");
  expect(parseBots("{")).toEqual([]);
  const at = Date.parse("2026-11-28T16:00:00Z");
  expect(parseBots(JSON.stringify({ bots: { z: { space_id: "s2", unread: true, summary: "hi", last_run_at: "2026-11-28T10:00:00-06:00", last_outcome: "notify" }, a: { unread: false } } })))
    .toEqual([{ name: "z", space: "s2", unread: true, summary: "hi", at, outcome: "notify", status: { kind: "notified", at, unread: true } }]);
});

test("forks and background agents (core records) count as the desktop tree counts sub-agents", () => {
  const base = { address: "t9", state: "live", turn: 7, labels: { "herdr.seen": "7" } };
  const rec = (...states: string[]) => Object.fromEntries(states.map((state, i) => [`a${i}`, { app: "claude-code", state }]));
  const kind = (st: string, records: any, seen = "7") => kindOf(slimTerminal({ ...base, labels: { "herdr.seen": seen }, status: { app: "claude-code", state: st }, records }) as T);
  // gd-prod on Nov 28: own word done and already seen, five forks working.
  expect(kind("done", rec("working", "working", "working", "working", "working"))).toBe("working");
  expect(kind("idle", rec("working", "done"))).toBe("working");
  expect(kind("idle", rec("done", "idle"))).toBe("idle");
  expect(kind("idle", rec("working", "error"))).toBe("needs");
  expect(kind("idle", {})).toBe("idle");
  // Its own unread reply comes before working forks, as treeStatus does.
  expect(kind("done", rec("working"), "6")).toBe("done");
  expect(kind("blocked", rec("working"))).toBe("needs");
});

test("forks on a Claude Code screen count even when records drop them", () => {
  const footer = "  ⏵⏵ bypass permissions on · 4 shells · ↓ to manage\n\n  ● main\n  ◯ fork  Waiting for seed deploy in t-72ydux     33m 58s · ↓ 169.7k tokens\n  ◯ fork  Running test_install portability test\n  ◯ fork  Polling watch.py for Runtime down\n";
  expect(screenForks(footer)).toBe(3);
  expect(screenForks("● main is a word in prose\n❯ \n")).toBe(0);
  expect(screenForks("  ● main\n")).toBe(0);
  expect(subsOf({ address: "t1", records: null }, 3)).toEqual(["working", "working", "working"]);
  expect(subsOf({ address: "t1", records: { a: { state: "working" } } }, 3)).toEqual(["working", "working", "working"]);
  expect(subsOf({ address: "t1", records: { a: { state: "error" } } }, 0)).toEqual(["blocked"]);
});

test("a Claude main turn counts when the report calls it Codex/done", () => {
  const screen = [
    "› Message from another terminal (ctrl+o to expand)",
    "✶ Ebbing… (20m 9s · ↓ 38.4k tokens)",
    "  ⎿  Tip: Use /btw to ask a quick side question",
    "──────────────────────────────────────────────────",
    "❯ ",
    "──────────────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");
  const observed = observeScreen(screen);
  const projected = slimTerminal({
    address: "t9", state: "live", status: { app: "codex", state: "done" },
    foreground: { name: "claude" }, labels: { "herdr.seen": "1" }, turn: 1,
  }, observed);
  expect(projected.app).toBe("claude-code");
  expect(kindOf(projected)).toBe("working");
});

test("mux frames round-trip channel id and binary payload", () => {
  const payload = new Uint8Array([0x1b, 0x5b, 0x33, 0x31, 0x6d]);
  const frame = encodeMuxFrame(70001, payload);
  const decoded = decodeMuxFrame(frame);
  expect(decoded?.id).toBe(70001);
  expect(Array.from(decoded!.payload)).toEqual(Array.from(payload));
  expect(decodeMuxFrame(new Uint8Array([1, 2, 3, 4]))).toBeNull();
});

test("formatPastePayload normalizes newlines and honors bracketed paste mode", () => {
  expect(formatPastePayload("line1\nline2\r\nline3", false)).toBe("line1\rline2\rline3");
  expect(formatPastePayload("hello\nworld", true)).toBe("\x1b[200~hello\rworld\x1b[201~");
});

test("agent pickers put Antigravity first and match standalone path discovery", () => {
  expect(AGENTS[0]).toEqual({ label: "Antigravity", cmd: "agy" });
  const adapter = new PathDiscoveryAgentCatalogAdapter({ whichFn: (cmd) => `/usr/bin/${cmd}` });
  expect(adapter.agents().map((a) => a.cmd)).toEqual(AGENTS.map((a) => a.cmd));
});

test("renameSpace rejects an empty space id", async () => {
  await expect(renameSpace("   ", "new-name")).rejects.toThrow("missing space id");
});

test("spaceTerminals includes unattached child descendants and taskSpace terminals matching countBySpace", () => {
  const sp = { id: "sp-fleet", name: "fleet", folder: "/work/fleet", tabs: [{ id: "tb1", name: "1", root: { d: "row" as const, c: [{ t: "t62p" }] } }] };
  const s: State = {
    up: true, core: "lab", at: 0, spaces: [sp],
    terminals: [
      t({ a: "t62p", space: "sp-fleet", st: "done", active: 0 }),
      // Five unattached children (no herdr.space, parent=t62p) — the exact bug scenario!
      t({ a: "t634", parent: "lab/t62p", st: "working", active: 1 }),
      t({ a: "t635", parent: "t62p", st: "working", active: 1 }),
      t({ a: "t636", parent: "t635", st: "working", active: 1 }), // 2-hop grandchild
      t({ a: "t637", taskSpace: "sp-fleet", st: "working", active: 1 }), // herdr-task worker
      t({ a: "t999", parent: "t999", st: "working", active: 1 }), // self-cycle outside space
    ],
  };
  const listed = spaceTerminals(s, sp).map((x) => x.a).sort();
  expect(listed).toEqual(["t62p", "t634", "t635", "t636", "t637"]);
  expect(isUnattachedChild(s, s.terminals[0])).toBe(false);
  expect(isUnattachedChild(s, s.terminals[1])).toBe(true);
  expect(placeOf(s, s.terminals[1]).space?.id).toBe("sp-fleet");

  // Parity with countBySpace: sum of active units in spaceTerminals equals countBySpace(sp).
  const counts = countBySpace(
    [{ id: sp.id }],
    s.terminals.map((x) => ({
      address: x.a,
      paneSpace: x.a === "t62p" ? sp.id : null,
      labelSpace: x.space ?? x.taskSpace ?? null,
      parent: x.parent ? x.parent.split("/").pop()! : null,
      units: x.active ?? 0,
    })),
  );
  const spaceActiveSum = spaceTerminals(s, sp).reduce((acc, x) => acc + (x.active ?? 0), 0);
  expect(spaceActiveSum).toBe(counts.get(sp.id)!);
});

test("PathDiscoveryAgentCatalogAdapter finds installed CLIs and custom HM_AGENTS", () => {
  const catalog = new PathDiscoveryAgentCatalogAdapter({
    env: { HM_AGENTS: "Goose:goose,Aider:aider" },
    whichFn: (cmd) => (cmd === "agy" || cmd === "codex" ? `/usr/bin/${cmd}` : null),
  });
  expect(catalog.agents().map((a) => a.cmd)).toEqual(["goose", "aider", "agy", "codex", ""]);
});

test("PathDiscoveryAgentCatalogAdapter.resolveArgv starts an installed agent by absolute path and rejects unknown agents", () => {
  const catalog = new PathDiscoveryAgentCatalogAdapter({
    env: {},
    whichFn: (cmd) => (cmd === "agy" ? "/home/example/.local/share/mise/shims/agy" : null),
  });
  expect(catalog.resolveArgv("agy")).toEqual(["/home/example/.local/share/mise/shims/agy"]);
  expect(catalog.resolveArgv("shell")).toEqual([]);
  expect(catalog.resolveArgv("")).toEqual([]);
  expect(() => catalog.resolveArgv("rm")).toThrow("unknown agent");
});

test("ReportIndex incremental cache detects added files and deleted folders", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "hm-reports-"));
  try {
    mkdirSync(join(rootDir, "alpha"), { recursive: true });
    writeFileSync(join(rootDir, "alpha/report.md"), "# Alpha\n");
    const idx = new ReportIndex([{ id: "0", label: "r", path: rootDir }]);
    await idx.refresh();
    expect(idx.groups.map((g) => g.name)).toEqual(["alpha"]);
    expect(idx.groups[0].docs.length).toBe(1);

    // Warm refresh keeps the same result.
    await idx.refresh();
    expect(idx.groups.map((g) => g.name)).toEqual(["alpha"]);

    // Add a new file in an existing folder (bump dir mtime to defeat coarse FS timestamps).
    writeFileSync(join(rootDir, "alpha/extra.html"), "<title>Extra</title>");
    const future = new Date(Date.now() + 2000);
    utimesSync(join(rootDir, "alpha"), future, future);
    mkdirSync(join(rootDir, "beta"), { recursive: true });
    writeFileSync(join(rootDir, "beta/index.html"), "<title>Beta</title>");
    utimesSync(rootDir, future, future);
    await idx.refresh();
    expect(idx.groups.map((g) => g.name).sort()).toEqual(["alpha", "beta"]);
    expect(idx.groups.find((g) => g.name === "alpha")!.docs.length).toBe(2);

    // Delete beta and confirm it is pruned.
    rmSync(join(rootDir, "beta"), { recursive: true, force: true });
    const future2 = new Date(Date.now() + 4000);
    utimesSync(rootDir, future2, future2);
    await idx.refresh();
    expect(idx.groups.map((g) => g.name)).toEqual(["alpha"]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

function makeBuf(lines: string[], viewportY: number, baseY: number, type: "normal" | "alternate" = "normal"): ScrollBufferLike {
  return {
    type,
    baseY,
    viewportY,
    length: lines.length,
    getLine: (y) => (y >= 0 && y < lines.length ? { translateToString: () => lines[y] } : undefined),
  };
}

test("scroll snapshot preserves reader position across reconnect history replay", () => {
  const lines = Array.from({ length: 120 }, (_, i) => `line-${i}`);
  // At bottom or alternate screen: no snapshot.
  expect(captureScroll(makeBuf(lines, 90, 90), 30)).toBeNull();
  expect(captureScroll(makeBuf(lines, 10, 90, "alternate"), 30)).toBeNull();

  // Scrolled up 40 lines from bottom (viewportY=50, baseY=90).
  const snap = captureScroll(makeBuf(lines, 50, 90), 30)!;
  expect(snap.linesFromBottom).toBe(40);
  expect(snap.anchor).toBe("line-50");
  expect(snap.anchorOffset).toBe(0);

  // 8 new lines arrived during reconnect -> buffer grew to 128, baseY=98; anchor finds exact line-50.
  const grown = [...lines, ...Array.from({ length: 8 }, (_, i) => `new-${i}`)];
  expect(findRestoredViewportY(makeBuf(grown, 98, 98), snap)).toEqual({ y: 50, matched: true });

  // Anchor evicted (history truncated to 30 lines above viewport): falls back to clamping at top (0), not bottom.
  const short = Array.from({ length: 50 }, (_, i) => `other-${i}`);
  expect(findRestoredViewportY(makeBuf(short, 20, 20), snap)).toEqual({ y: 0, matched: false });

  // Adaptive reattach history scales up when scrolled deep, capped at 5000.
  expect(reattachHistoryLines(null, 30)).toBe(1500);
  expect(reattachHistoryLines(snap, 30)).toBe(1500);
  expect(reattachHistoryLines({ linesFromBottom: 2000, anchor: "x", anchorOffset: 0 }, 30)).toBe(2130);
  expect(reattachHistoryLines({ linesFromBottom: 6000, anchor: "x", anchorOffset: 0 }, 30)).toBe(5000);
});

test("whois coalesces concurrent lookups for the same IP", async () => {
  clearWhoisCache();
  let calls = 0;
  let lookupCount = 0;
  const run = async (_ip: string) => {
    calls++;
    await Bun.sleep(15);
    return { Node: { ComputedName: "ana-phone.example.com" }, UserProfile: { LoginName: "ana@example.com" } };
  };
  const [a, b, c] = await Promise.all([
    whois("100.99.0.1", run, () => { lookupCount++; }),
    whois("100.99.0.1", run, () => { lookupCount++; }),
    whois("100.99.0.1", run, () => { lookupCount++; }),
  ]);
  expect(calls).toBe(1);
  expect(lookupCount).toBe(1);
  expect(a?.device).toBe("ana-phone");
  expect(b?.device).toBe("ana-phone");
  expect(c?.device).toBe("ana-phone");
});

test("EventLog rotates by size, caps file count, bounds ring buffer, and prunes aged backups", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-log-"));
  try {
    const log = new EventLog({ dir, maxBytes: 180, maxFiles: 3, maxAgeDays: 7, ringMax: 5 });
    for (let i = 0; i < 12; i++) {
      log.emit("ws.close", { conn: i, device: "iphone", durMs: i * 1000, msg: "x".repeat(40) });
      await log.flush();
    }
    expect(log.recent(10).length).toBe(5);
    expect(log.recent(5)[0].conn).toBe(7);

    const files = readdirSync(dir).sort();
    expect(files).toEqual(["events.1.jsonl", "events.2.jsonl", "events.jsonl"]);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8").trim().length).toBeGreaterThan(0);

    // Age events.2.jsonl past 7 days and add an extra events.5.jsonl beyond maxFiles; cleanup removes both.
    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    utimesSync(join(dir, "events.2.jsonl"), oldDate, oldDate);
    writeFileSync(join(dir, "events.5.jsonl"), "{}\n");
    await log.cleanup();
    expect(readdirSync(dir).sort()).toEqual(["events.1.jsonl", "events.jsonl"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("early frames with a CLOSE before DATA replay once and do not loop", async () => {
  const core = new Core("unused") as any;
  core.send = () => {};
  core.call = async () => ({ channel: 7 });
  core.frame(7, CLOSE, new Uint8Array(0)); // frames that arrive before the attach reply
  core.frame(7, DATA, new Uint8Array(2));
  const closed: unknown[] = [];
  await core.attach("t1", 80, 24, { data() {}, closed(w: unknown) { closed.push(w); } });
  expect(closed.length).toBe(1);
  expect(core.early.size).toBe(0);
}, 2000);

test("a late CLOSE for a detached channel does not close a later stream on the same channel", async () => {
  const core = new Core("unused") as any;
  core.send = () => {};
  core.call = async () => ({ channel: 5 });
  const closed: string[] = [];
  const handler = (name: string) => ({ data() {}, closed() { closed.push(name); } });
  const first = await core.attach("t1", 80, 24, handler("first"));
  core.detach(first.channel);
  core.frame(5, CLOSE, new Uint8Array(0)); // the core acknowledges the detach after the handler is gone
  // A restarted core numbers channels from the start again, so a new attach can get channel 5.
  const got: number[] = [];
  await core.attach("t2", 80, 24, { data(b: Uint8Array) { got.push(b.length); }, closed() { closed.push("second"); } });
  core.frame(5, DATA, new Uint8Array(3));
  expect(closed).toEqual([]);
  expect(got).toEqual([3]);
});

test("mouseWheelCell clamps touches near row 1 and the bottom composer band into the scrollable transcript", () => {
  const rect = { left: 10, top: 60, width: 380, height: 660 };
  // Top edge (row 1) clamps to row 2.
  expect(mouseWheelCell(200, 62, rect, 51, 33)).toEqual({ col: 26, row: 2 });
  // Middle transcript row passes through unchanged.
  expect(mouseWheelCell(200, 300, rect, 51, 33)).toEqual({ col: 26, row: 12 });
  // Lower thumb zone / Codex composer area (rows 27..33) clamps to row 19 (60% of 33).
  expect(mouseWheelCell(200, 620, rect, 51, 33)).toEqual({ col: 26, row: 19 });
  expect(mouseWheelCell(200, 720, rect, 51, 33)).toEqual({ col: 26, row: 19 });
  // Out-of-bounds x clamps to [1, cols].
  expect(mouseWheelCell(-10, 300, rect, 51, 33).col).toBe(1);
  expect(mouseWheelCell(999, 300, rect, 51, 33).col).toBe(51);
});

test("inertiaStep ignores negative rAF dt and bounds per-frame scroll lines", () => {
  // Negative dt (when rAF timestamp precedes performance.now()) must not reverse scroll direction.
  const neg = inertiaStep(-1.5, 0, -4, 16);
  expect(neg.lines).toBe(0);
  expect(neg.nextVy).toBe(-1.5);
  expect(neg.done).toBe(false);

  // Normal frame scrolls in the velocity direction and decays.
  const normal = inertiaStep(-1.5, 0, 16, 16);
  expect(normal.lines).toBe(-1);
  expect(normal.nextVy).toBeCloseTo(-1.38, 2);

  // Extreme velocity is clamped so PTY is never flooded.
  const extreme = inertiaStep(-50, 0, 32, 16);
  expect(extreme.lines).toBe(-6);
  expect(Math.abs(extreme.nextVy)).toBeLessThanOrEqual(4);
});

test("accumulateWheelLines and drainScrollBatch coalesce sub-line trackpad ticks and bound per-frame bursts", () => {
  // Three 6px trackpad ticks with 16px cell height accumulate to 1 line with 2px carry.
  let carry = 0;
  let totalLines = 0;
  for (let i = 0; i < 3; i++) {
    const r = accumulateWheelLines(carry, 6, 0, 16, 33);
    totalLines += r.lines;
    carry = r.nextCarryPx;
  }
  expect(totalLines).toBe(1);
  expect(carry).toBe(2);

  // Line mode (deltaMode=1) passes through directly; page mode (deltaMode=2) scales by rows.
  expect(accumulateWheelLines(0, -3, 1, 16, 33)).toEqual({ lines: -3, nextCarryPx: 0 });
  expect(accumulateWheelLines(0, 1, 2, 16, 20)).toEqual({ lines: 20, nextCarryPx: 0 });

  // drainScrollBatch caps at maxPerFrame and preserves remainder.
  expect(drainScrollBatch(-15, 6)).toEqual({ batch: -6, remaining: -9 });
  expect(drainScrollBatch(4, 6)).toEqual({ batch: 4, remaining: 0 });
  expect(drainScrollBatch(0, 6)).toEqual({ batch: 0, remaining: 0 });
});

test("BgStreamBuffer buffers unfocused chunks up to cap, coalesces on resume, and signals reattach on overflow", () => {
  const buf = new BgStreamBuffer(10);
  const b = (s: string) => new TextEncoder().encode(s);

  // Live mode forwards immediately.
  expect(buf.ingest(b("abc"))).toBe("send");

  // Unfocused within cap buffers and merges into one payload on resume.
  buf.pause();
  expect(buf.ingest(b("1234"))).toBe("buffered");
  expect(buf.ingest(b("5678"))).toBe("buffered");
  expect(buf.bufferedBytes).toBe(8);
  const res1 = buf.resume();
  expect(res1.reattach).toBe(false);
  expect(new TextDecoder().decode(res1.flushed!)).toBe("12345678");
  expect(buf.phase).toBe("live");
  expect(buf.bufferedBytes).toBe(0);

  // Overflow drops stale chunks, ignores later chunks, and requests reattach on resume.
  buf.pause();
  expect(buf.ingest(b("123456"))).toBe("buffered");
  expect(buf.ingest(b("78901"))).toBe("overflow");
  expect(buf.phase).toBe("overflowed");
  expect(buf.ingest(b("more"))).toBe("drop");
  const res2 = buf.resume();
  expect(res2).toEqual({ reattach: true, flushed: null });
  expect(buf.phase).toBe("live");
});
