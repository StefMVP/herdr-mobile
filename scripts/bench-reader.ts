// Reproducible browser waterfall & live layout-stability benchmark for Clean Reader.
// Measures cold-open TTFC, warm-switch TTFC, bottom-bar height stability, DOM wipe count,
// history-collapse count, scroll-anchor drift, and idle-poll transfer bytes at 390x844.
//
// Usage: bun scripts/bench-reader.ts [--runs 5] [--rtt 0] [--stitch-ms 1500] [--json]
import { Stagehand, localBrowser } from "@browserbasehq/stagehand";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const DIST = join(ROOT, "web/dist");

function argNum(flag: string, fallback: number): number {
  const i = process.argv.indexOf(flag);
  if (i < 0 || i + 1 >= process.argv.length) return fallback;
  const n = Number(process.argv[i + 1]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const RUNS = Math.max(1, argNum("--runs", 5));
const RTT_MS = argNum("--rtt", 30);
const STITCH_MS = argNum("--stitch-ms", 1500);
const JSON_OUT = process.argv.includes("--json");
const ASSERT_MODE = process.argv.includes("--assert");

// Build the current tree before benchmarking.
const buildRes = Bun.spawnSync(["bun", "scripts/build.ts"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
if (buildRes.exitCode !== 0) {
  console.error("build failed:\n" + buildRes.stderr.toString());
  process.exit(1);
}

// Build a realistic 52 KB / ~180-block Claude transcript matching live t7cv measurements.
function makeHeavyTranscript(turns: number): { screen: string; full: string } {
  const chunks: string[] = [];
  for (let i = 1; i <= turns; i++) {
    chunks.push(
      `❯ Turn ${i}: Verify checkout rounding and carrier rate limits across batch ${i}`,
      `● Read 2 files, ran 2 shell commands`,
      `● Update(src/cart/batch_${i}.ts)`,
      `  ⎿  Added 6 lines`,
      `     + export function taxBatch${i}(cents: number) { return Math.round(cents * 108) / 100; }`,
      `● Bash(bun test test/batch_${i}.test.ts)`,
      `  ⎿  14 pass, 0 fail (0.4s)`,
      `● Verified batch ${i} on main (30b79abc): totals match within 0 cents across USD and EUR fixtures.`,
      `  - Checked edge rounding for batch_${i}`,
      `  - Confirmed zero regressions in shipping totals`,
      `✻ Worked for 11s · done 9:${String(i % 60).padStart(2, "0")} PM`,
      "",
    );
  }
  const full = chunks.join("\n");
  const screen = chunks.slice(-36).join("\n");
  return { screen, full };
}

const HEAVY = makeHeavyTranscript(45); // ~18 KB..50 KB full, ~3.5 KB screen

// Realistic 16-frame live sequence on t2 (Codex/AG transitions: done -> working -> flicker -> steps -> queued -> prose -> done).
const LIVE_BASE_OLDER = [
  "> Earlier setup: inspect staging deployment metrics and error logs",
  "● Explored 2 files (server/main.ts, server/core.ts)",
  "● Ran 2 commands (git status -sb)",
  "Baseline logs show clean health across nodes 1 through 4. Starting rollout verification.",
  "",
].join("\n");

const LIVE_FRAMES: Array<{ st: string; how: "screen" | "stitched"; complete: boolean; text: string }> = [
  // Frame 0: done with full stitched history
  {
    st: "done",
    how: "stitched",
    complete: true,
    text: LIVE_BASE_OLDER + [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
    ].join("\n"),
  },
  // Frame 1: transitions to working -> herdr-core returns screen only!
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "○ Running (bun test test/transcript.test.ts) (ctrl+o to expand)",
      "⠋  Running command... 2s",
    ].join("\n"),
  },
  // Frame 2: transient 1-frame spinner dropout during TUI repaint while still working!
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
    ].join("\n"),
  },
  // Frame 3: AG steps checklist appears (4 steps!)
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "⠙  2/4 steps · Verify layout stability... 5s",
      "  ⎿  ✓ Capture baseline waterfall",
      "     ● Verify layout stability",
      "     ○ Run sim-check mutants",
      "     ○ Deploy live build",
    ].join("\n"),
  },
  // Frame 4: queued user message arrives while steps active
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "⠹  2/4 steps · Verify layout stability... 7s",
      "  ⎿  ✓ Capture baseline waterfall",
      "     ● Verify layout stability",
      "     ○ Run sim-check mutants",
      "     ○ Deploy live build",
      '▸ "also verify light mode" (alt+m to send immediately)',
    ].join("\n"),
  },
  // Frame 5: steps disappear, new prose appends, still working
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "● Edited 1 file (reader.ts)",
      "Updated the bottom dock to stay fixed at one single line with zero layout shift.",
      "⠸  Thinking... 9s",
    ].join("\n"),
  },
  // Frame 6: another transient null-spinner repaint while still working
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "● Edited 1 file (reader.ts)",
      "Updated the bottom dock to stay fixed at one single line with zero layout shift.",
    ].join("\n"),
  },
  // Frame 7: another status text change
  {
    st: "working",
    how: "screen",
    complete: false,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "● Edited 1 file (reader.ts)",
      "Updated the bottom dock to stay fixed at one single line with zero layout shift.",
      "⠼  3/4 steps · Run sim-check mutants... 12s",
      "  ⎿  ✓ Capture baseline waterfall",
      "     ✓ Verify layout stability",
      "     ● Run sim-check mutants",
      "     ○ Deploy live build",
    ].join("\n"),
  },
  // Frame 8: done!
  {
    st: "done",
    how: "screen",
    complete: true,
    text: [
      "> Check live layout stability and measure waterfall",
      "● Explored 3 files (reader.ts, styles.css, transcript.ts)",
      "Initial baseline collected. Ready for next command.",
      "● Ran 1 command (bun test test/transcript.test.ts)",
      "● Edited 1 file (reader.ts)",
      "Updated the bottom dock to stay fixed at one single line with zero layout shift.",
      "All checks and browser stability gates pass with 0px shift.",
    ].join("\n"),
  },
];

const now = Date.now();
let liveFrameIdx = 0;
let stateClients = new Set<Bun.ServerWebSocket<unknown>>();
let readMetrics = { calls: 0, bytes: 0, notModified: 0, stitchCalls: 0, screenCalls: 0 };
let stitchedOnce = new Set<string>();

function makeState() {
  const lf = LIVE_FRAMES[liveFrameIdx]!;
  return {
    up: true,
    core: "benchbox",
    at: Date.now(),
    active: { s1: lf.st === "working" ? 1 : 0 },
    spaces: [
      {
        id: "s1",
        name: "storefront",
        folder: "/home/user/code/storefront",
        tabs: [
          { id: "tb1", name: "Heavy Claude", root: { d: "row", c: [{ t: "t1" }] } },
          { id: "tb2", name: "Live AG", root: { d: "row", c: [{ t: "t2" }] } },
        ],
      },
    ],
    terminals: [
      {
        a: "t1", name: "heavy-claude", title: "Heavy Claude", cwd: "/home/user/code/storefront",
        live: true, st: "done", msg: "Verified batch 45 on main", peek: "Verified batch 45 on main",
        app: "claude-code", turn: 45, seen: 44, pin: false, space: "s1", tab: "tb1",
        role: "lead", parent: null, lead: true, branch: "main", cols: 200, rows: 53,
        created: now - 3600_000, changed: now - 5_000, subs: [], active: 0, phase: "done",
      },
      {
        a: "t2", name: "live-ag", title: "Live AG", cwd: "/home/user/code/storefront",
        live: true, st: lf.st, msg: `Frame ${liveFrameIdx}`, peek: `Frame ${liveFrameIdx}`,
        app: "antigravity", turn: 3 + (lf.st === "done" ? 1 : 0), seen: 3, pin: false, space: "s1", tab: "tb2",
        role: null, parent: null, lead: false, branch: "feat/ux", cols: 200, rows: 53,
        created: now - 1800_000, changed: Date.now(), subs: [], active: lf.st === "working" ? 1 : 0, phase: lf.st,
      },
    ],
    bots: [],
  };
}

const demoMe = {
  login: "bench@example.com",
  device: "iphone",
  core: "benchbox",
  up: true,
  home: null,
  links: [],
  features: { app: true, dictate: true, botRead: false, intake: false },
  defaults: { notifications: "all" as const, terminalView: "clean" as const, inboxReportsLimit: 5 },
};

function etagFor(text: string, how: string, complete: boolean): string {
  return `W/"${Bun.hash(`${how}:${complete ? 1 : 0}:${text}`).toString(36)}"`;
}

const PORT = 18100 + Math.floor(Math.random() * 800);
const BASE = `http://127.0.0.1:${PORT}`;

const server = Bun.serve<Record<string, never>>({
  hostname: "127.0.0.1",
  port: PORT,
  async fetch(req, srv) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (p === "/ws/mux") {
      return srv.upgrade(req, { data: {} }) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (RTT_MS > 0 && (p.startsWith("/api/") || p.endsWith(".js") || p.endsWith(".css"))) {
      await Bun.sleep(RTT_MS);
    }
    if (p === "/api/state") return Response.json(makeState());
    if (p === "/api/me") return Response.json(demoMe);
    if (p === "/api/reports") return Response.json({ scannedAt: now, roots: [], groups: [] });
    if (p === "/api/read") {
      readMetrics.calls++;
      const tid = url.searchParams.get("t") ?? "t1";
      const linesParam = url.searchParams.get("lines");
      const lines = linesParam !== null && linesParam !== "" ? Number(linesParam) : 400;
      let payload: { text: string; how: string; complete: boolean };
      if (tid === "t1") {
        if (lines === 0) {
          readMetrics.screenCalls++;
          payload = { text: HEAVY.screen, how: "screen", complete: true };
        } else {
          readMetrics.stitchCalls++;
          const key = `${tid}:${lines}`;
          if (!stitchedOnce.has(key)) {
            await Bun.sleep(STITCH_MS);
            stitchedOnce.add(key);
          }
          payload = { text: HEAVY.full, how: "stitched", complete: true };
        }
      } else {
        const lf = LIVE_FRAMES[liveFrameIdx]!;
        if (lines === 0) {
          readMetrics.screenCalls++;
          payload = { text: lf.text, how: "screen", complete: lf.complete };
        } else {
          readMetrics.stitchCalls++;
          payload = {
            text: lf.st === "working" ? lf.text : LIVE_BASE_OLDER + lf.text,
            how: lf.st === "working" ? "screen" : "stitched",
            complete: lf.st !== "working",
          };
        }
      }
      const etag = etagFor(payload.text, payload.how, payload.complete);
      if (req.headers.get("if-none-match") === etag) {
        readMetrics.notModified++;
        return new Response(null, { status: 304, headers: { etag, "cache-control": "no-store" } });
      }
      const body = JSON.stringify(payload);
      readMetrics.bytes += body.length;
      return new Response(body, {
        headers: { "content-type": "application/json", "cache-control": "no-store", etag },
      });
    }
    if (req.method === "POST") return Response.json({ ok: true });
    const file = Bun.file(join(DIST, p === "/" ? "index.html" : p.slice(1)));
    return (await file.exists()) && !p.includes("..") ? new Response(file) : new Response(Bun.file(join(DIST, "index.html")));
  },
  websocket: {
    open(ws) {
      stateClients.add(ws);
      const sendInitial = () => {
        try {
          ws.sendText(JSON.stringify({ t: "me", data: demoMe }));
          ws.sendText(JSON.stringify({ t: "state", data: makeState() }));
        } catch {}
      };
      if (RTT_MS > 0) setTimeout(sendInitial, RTT_MS);
      else sendInitial();
    },
    message(ws, msg) {
      if (typeof msg !== "string") return;
      try {
        const m = JSON.parse(msg);
        if (m.t === "ping") ws.sendText('{"t":"pong"}');
      } catch {}
    },
    close(ws) {
      stateClients.delete(ws);
    },
  },
});

function broadcastState() {
  const msg = JSON.stringify({ t: "state", data: makeState() });
  for (const ws of stateClients) {
    try { ws.sendText(msg); } catch {}
  }
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

async function run() {
  const browser = await localBrowser.launch({
    headless: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
  } as any);
  await Stagehand.create({ browser } as any);
  const page = (await browser.context.activePage()) ?? (await browser.context.newPage());
  await page.setViewportSize(390, 844, { deviceScaleFactor: 2 } as any);

  const pageErrors: string[] = [];
  (page as any).on?.("console", (msg: { type?: () => string; text?: () => string }) => {
    if (msg.type?.() === "error") pageErrors.push(msg.text?.() ?? "console error");
  });

  async function waitUntil(pred: () => Promise<boolean>, timeoutMs = 15000, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await pred()) return;
      await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
  }

  try {
    // 1. Cold-open TTFC on /t/t1 (5 fresh cold runs, clearing stitch cache & localStorage each run!)
    const coldTtfc: number[] = [];
    const coldXtermBounce: boolean[] = [];
    const coldReadBytes: number[] = [];
    const coldStitchCalls: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      stitchedOnce.clear();
      readMetrics = { calls: 0, bytes: 0, notModified: 0, stitchCalls: 0, screenCalls: 0 };
      await page.goto(`${BASE}/inbox`);
      await page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
      const t0 = performance.now();
      await page.goto(`${BASE}/t/t1`);
      await waitUntil(
        () => page.evaluate(() => (document.querySelector("#rd-body")?.textContent ?? "").includes("Verified batch 45")),
        15000,
        "cold /t/t1 body",
      );
      const dt = performance.now() - t0;
      const diag = await page.evaluate(() => {
        const res = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
        const loadedXterm = res.some((e) => e.transferSize > 150_000 || e.decodedBodySize > 200_000);
        return { loadedXterm, blocks: document.querySelectorAll("#rd-body > *").length };
      });
      coldTtfc.push(Math.round(dt));
      coldXtermBounce.push(diag.loadedXterm);
      coldReadBytes.push(readMetrics.bytes);
      coldStitchCalls.push(readMetrics.stitchCalls);
    }

    // 2. Warm navigation Inbox -> /t/t1 (5 runs, stitch cache cold each time to mirror opening a new terminal from Inbox!)
    const warmTtfc: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      stitchedOnce.clear();
      await page.goto(`${BASE}/inbox`);
      await page.waitForSelector(".row", { timeout: 8000 } as any);
      const t0 = performance.now();
      await page.evaluate(() => {
        const sw = document.querySelector('.sw[data-a="t1"]') as HTMLElement | null;
        if (!sw) return;
        const r = sw.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        const touch = new Touch({ identifier: 1, target: sw, clientX: x, clientY: y, pageX: x, pageY: y });
        sw.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, cancelable: true, touches: [touch], targetTouches: [touch], changedTouches: [touch] }));
        sw.dispatchEvent(new TouchEvent("touchend", { bubbles: true, cancelable: true, touches: [], targetTouches: [], changedTouches: [touch] }));
      });
      await waitUntil(
        () => page.evaluate(() => (document.querySelector("#rd-body")?.textContent ?? "").includes("Verified batch 45")),
        15000,
        "warm /t/t1 body",
      );
      warmTtfc.push(Math.round(performance.now() - t0));
    }

    // 3. Lazy scroll-up history load on /t/t1: scroll to top -> verify older Turn 1 loads with <= 2px anchor drift!
    const lazyLoadResult = await page.evaluate(async () => {
      const scroll = document.querySelector("#rd-scroll") as HTMLElement;
      const body = document.querySelector("#rd-body") as HTMLElement;
      const initialHasTurn1 = (body.textContent ?? "").includes("Turn 1:");
      const initialBlocks = body.children.length;
      const anchor = body.firstElementChild as HTMLElement | null;
      const anchorText = anchor?.textContent?.slice(0, 60) ?? "";
      // Scroll to very top (and click #rd-more if auto-lazy didn't trigger).
      scroll.scrollTop = 0;
      scroll.dispatchEvent(new Event("scroll"));
      const beforeAnchorTop = anchor?.getBoundingClientRect().top ?? 0;
      return { initialHasTurn1, initialBlocks, anchorText, beforeAnchorTop };
    });
    await Bun.sleep(STITCH_MS + 400);
    // Check if auto-load on scroll-top worked; if not, report autoLazyLoaded=false and try button.
    let afterLazy = await page.evaluate((anchorText: string) => {
      const body = document.querySelector("#rd-body") as HTMLElement;
      const hasTurn1 = (body.textContent ?? "").includes("Turn 1:");
      const matchEl = Array.from(body.children).find((el) => (el.textContent ?? "").startsWith(anchorText)) as HTMLElement | undefined;
      return {
        autoLazyLoaded: hasTurn1,
        blocks: body.children.length,
        anchorTop: matchEl ? matchEl.getBoundingClientRect().top : null,
      };
    }, lazyLoadResult.anchorText);
    const lazyAnchorDriftPx = afterLazy.anchorTop !== null ? Math.round(Math.abs(afterLazy.anchorTop - lazyLoadResult.beforeAnchorTop)) : -1;

    // 4. Live Layout Stability across LIVE_FRAMES on /t/t2!
    liveFrameIdx = 0;
    await page.goto(`${BASE}/t/t2`);
    await waitUntil(
      () => page.evaluate(() => (document.querySelector("#rd-body")?.textContent ?? "").includes("Initial baseline collected")),
      8000,
      "live /t/t2 body",
    );
    // Ensure older history is loaded on Frame 0 so we test done -> working collapse!
    await page.evaluate(() => {
      const btn = document.querySelector("#rd-more") as HTMLButtonElement | null;
      if (btn && !btn.hidden) btn.click();
    });
    await Bun.sleep(350);

    // Tag an early block DOM node so we detect full DOM wipes and scroll drift.
    const stabilityInit = await page.evaluate(() => {
      const scroll = document.querySelector("#rd-scroll") as HTMLElement;
      const body = document.querySelector("#rd-body") as HTMLElement;
      const live = document.querySelector("#rd-live") as HTMLElement;
      const queued = document.querySelector("#rd-queued") as HTMLElement | null;
      const firstBlock = body.firstElementChild as HTMLElement | null;
      (window as any).__trackedBlock = firstBlock;
      return {
        scrollClientH: Math.round(scroll.getBoundingClientRect().height),
        liveH: live.hidden ? 0 : Math.round(live.getBoundingClientRect().height),
        queuedH: !queued || queued.hidden ? 0 : Math.round(queued.getBoundingClientRect().height),
        blocks: body.children.length,
        hasEarlier: (body.textContent ?? "").includes("Baseline logs show clean health"),
      };
    });

    let prevScrollH = stabilityInit.scrollClientH;
    let scrollHShiftMax = 0;
    let scrollHShiftTotal = 0;
    let minLiveH = stabilityInit.liveH;
    let maxLiveH = stabilityInit.liveH;
    let domWipes = 0;
    let historyCollapses = 0;
    let spinnerFlickers = 0;
    let maxBlocksSeen = stabilityInit.blocks;

    for (let f = 1; f < LIVE_FRAMES.length; f++) {
      liveFrameIdx = f;
      broadcastState();
      await Bun.sleep(380);
      const snap = await page.evaluate(() => {
        const scroll = document.querySelector("#rd-scroll") as HTMLElement;
        const body = document.querySelector("#rd-body") as HTMLElement;
        const live = document.querySelector("#rd-live") as HTMLElement;
        const queued = document.querySelector("#rd-queued") as HTMLElement | null;
        const tracked = (window as any).__trackedBlock as HTMLElement | null;
        const wiped = tracked ? !tracked.isConnected : false;
        if (wiped) (window as any).__trackedBlock = body.firstElementChild;
        return {
          scrollClientH: Math.round(scroll.getBoundingClientRect().height),
          liveH: live.hidden ? 0 : Math.round(live.getBoundingClientRect().height),
          liveHidden: live.hidden,
          liveText: live.textContent?.trim() ?? "",
          queuedH: !queued || queued.hidden ? 0 : Math.round(queued.getBoundingClientRect().height),
          blocks: body.children.length,
          hasEarlier: (body.textContent ?? "").includes("Baseline logs show clean health"),
          wiped,
        };
      });
      const dh = Math.abs(snap.scrollClientH - prevScrollH);
      scrollHShiftMax = Math.max(scrollHShiftMax, dh);
      scrollHShiftTotal += dh;
      prevScrollH = snap.scrollClientH;
      minLiveH = Math.min(minLiveH, snap.liveH);
      maxLiveH = Math.max(maxLiveH, snap.liveH);
      if (snap.wiped) domWipes++;
      if (stabilityInit.hasEarlier && !snap.hasEarlier) historyCollapses++;
      if (maxBlocksSeen >= 4 && snap.blocks < Math.floor(maxBlocksSeen * 0.7)) historyCollapses++;
      maxBlocksSeen = Math.max(maxBlocksSeen, snap.blocks);
      const frame = LIVE_FRAMES[f]!;
      if (frame.st === "working" && (snap.liveHidden || /^Ready\b/i.test(snap.liveText) || !snap.liveText)) {
        spinnerFlickers++;
      }
    }

    // 5. Idle unchanged poll bytes (5 state ticks with identical content)
    readMetrics = { calls: 0, bytes: 0, notModified: 0, stitchCalls: 0, screenCalls: 0 };
    for (let i = 0; i < 5; i++) {
      broadcastState();
      await Bun.sleep(260);
    }

    const summary = {
      config: { runs: RUNS, rttMs: RTT_MS, stitchMs: STITCH_MS },
      coldOpenTtfcMs: { median: median(coldTtfc), min: Math.min(...coldTtfc), max: Math.max(...coldTtfc), runs: coldTtfc },
      coldXtermBounceCount: coldXtermBounce.filter(Boolean).length,
      coldReadBytesMedian: median(coldReadBytes),
      coldStitchCallsMedian: median(coldStitchCalls),
      warmSwitchTtfcMs: { median: median(warmTtfc), min: Math.min(...warmTtfc), max: Math.max(...warmTtfc), runs: warmTtfc },
      lazyScrollUp: {
        initialHasTurn1: lazyLoadResult.initialHasTurn1,
        autoLazyLoaded: afterLazy.autoLazyLoaded,
        blocksBefore: lazyLoadResult.initialBlocks,
        blocksAfter: afterLazy.blocks,
        anchorDriftPx: lazyAnchorDriftPx,
      },
      liveStability: {
        scrollHeightShiftMaxPx: scrollHShiftMax,
        scrollHeightShiftTotalPx: scrollHShiftTotal,
        liveBarHeightMinPx: minLiveH,
        liveBarHeightMaxPx: maxLiveH,
        domWipes,
        historyCollapses,
        spinnerFlickers,
      },
      idlePolls: { ...readMetrics },
      pageErrors,
    };

    if (JSON_OUT) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log("=== Clean Reader Waterfall & Stability Benchmark ===");
      console.log(`Config: runs=${RUNS}, simulatedRtt=${RTT_MS}ms, coldStitch=${STITCH_MS}ms`);
      console.log(`Cold Open TTFC:     median ${summary.coldOpenTtfcMs.median} ms (range ${summary.coldOpenTtfcMs.min}..${summary.coldOpenTtfcMs.max} ms)`);
      console.log(`Cold Xterm Bounce:  ${summary.coldXtermBounceCount}/${RUNS} runs`);
      console.log(`Cold Read Payload:  ${summary.coldReadBytesMedian} B, stitch calls=${summary.coldStitchCallsMedian}`);
      console.log(`Warm Switch TTFC:   median ${summary.warmSwitchTtfcMs.median} ms (range ${summary.warmSwitchTtfcMs.min}..${summary.warmSwitchTtfcMs.max} ms)`);
      console.log(`Lazy Scroll-Up:     initialHasTurn1=${summary.lazyScrollUp.initialHasTurn1}, autoLoaded=${summary.lazyScrollUp.autoLazyLoaded}, blocks=${summary.lazyScrollUp.blocksBefore}->${summary.lazyScrollUp.blocksAfter}, anchorDrift=${summary.lazyScrollUp.anchorDriftPx}px`);
      console.log(`Live Stability:     scrollHShiftMax=${scrollHShiftMax}px, total=${scrollHShiftTotal}px, liveBarH=${minLiveH}..${maxLiveH}px, domWipes=${domWipes}, historyCollapses=${historyCollapses}, spinnerFlickers=${spinnerFlickers}`);
      console.log(`Idle 5-tick Polls:  calls=${readMetrics.calls}, 304s=${readMetrics.notModified}, bytes=${readMetrics.bytes}`);
      console.log(`Page Errors:        ${pageErrors.length}`);
    }

    if (ASSERT_MODE) {
      const errs: string[] = [];
      if (summary.coldXtermBounceCount > 0) errs.push(`coldXtermBounceCount=${summary.coldXtermBounceCount} (expected 0)`);
      if (summary.coldStitchCallsMedian > 0) errs.push(`coldStitchCallsMedian=${summary.coldStitchCallsMedian} (expected 0)`);
      if (summary.coldOpenTtfcMs.median > 350) errs.push(`coldOpenTtfcMs.median=${summary.coldOpenTtfcMs.median}ms (expected <= 350ms)`);
      if (summary.warmSwitchTtfcMs.median > 250) errs.push(`warmSwitchTtfcMs.median=${summary.warmSwitchTtfcMs.median}ms (expected <= 250ms)`);
      if (!summary.lazyScrollUp.autoLazyLoaded) errs.push("lazyScrollUp.autoLazyLoaded=false (expected true)");
      if (summary.lazyScrollUp.anchorDriftPx < 0 || summary.lazyScrollUp.anchorDriftPx > 2) errs.push(`lazyScrollUp.anchorDriftPx=${summary.lazyScrollUp.anchorDriftPx}px (expected 0..2px)`);
      if (summary.liveStability.scrollHeightShiftMaxPx > 0) errs.push(`scrollHeightShiftMaxPx=${summary.liveStability.scrollHeightShiftMaxPx}px (expected 0)`);
      if (summary.liveStability.domWipes > 0) errs.push(`domWipes=${summary.liveStability.domWipes} (expected 0)`);
      if (summary.liveStability.historyCollapses > 0) errs.push(`historyCollapses=${summary.liveStability.historyCollapses} (expected 0)`);
      if (summary.liveStability.spinnerFlickers > 0) errs.push(`spinnerFlickers=${summary.liveStability.spinnerFlickers} (expected 0)`);
      if (summary.idlePolls.bytes > 0) errs.push(`idlePolls.bytes=${summary.idlePolls.bytes} (expected 0 via 304)`);
      if (summary.pageErrors.length > 0) errs.push(`pageErrors=${summary.pageErrors.length}`);
      if (errs.length) {
        console.error("BENCH ASSERT FAILED:\n  - " + errs.join("\n  - "));
        process.exitCode = 1;
      } else {
        console.log("ALL Clean Reader waterfall & stability assertions PASSED.");
      }
    }
  } finally {
    await browser.close().catch(() => {});
    server.stop(true);
  }
}

run().catch((err) => {
  console.error(err);
  server.stop(true);
  process.exit(1);
});
