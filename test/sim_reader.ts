// Hermetic, seeded, replayable simulation of Clean Reader state machine (`shared/reader-state.ts`).
// Runs with a strictly deterministic virtual clock & PRNG (zero Date.now(), zero wall-clock sleeps, zero Math.random()).
// Emits one JSON event per line and exits 1 at the first broken product invariant.
import {
  READER_TIMINGS,
  createReaderState,
  planBlockPatch,
  reduceReader,
  type ReadHow,
  type ReaderEffect,
  type ReaderEvent,
  type ReaderMachineState,
  type TerminalActivityHint,
} from "../shared/reader-state.ts";

function parseSeed(argv: readonly string[]): number {
  const idx = argv.indexOf("--seed");
  const raw = idx >= 0 ? argv[idx + 1] : argv[2];
  const n = Number(raw ?? "1");
  return Number.isFinite(n) ? (Math.trunc(n) >>> 0) || 1 : 1;
}

/** Deterministic xorshift32 PRNG. */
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

type InflightReq = {
  readonly reqId: number;
  readonly lines: number;
  readonly mode: "screen" | "older";
  readonly sentAt: number;
  readonly deliverAt: number;
  readonly raw: string;
  readonly how: ReadHow;
  readonly complete: boolean;
  readonly etag: string | null;
  readonly notModified: boolean;
};

const seed = parseSeed(process.argv);
const rng = makeRng(seed);

const ADAPTERS = ["claude-code", "codex", "antigravity"] as const;
const adapter = ADAPTERS[seed % ADAPTERS.length]!;

// Build deterministic synthetic terminal history + evolving live screen.
const OLDER_HISTORY_LINES: string[] = [];
for (let i = 1; i <= 45; i++) {
  OLDER_HISTORY_LINES.push(`● Earlier completed turn ${i}: verified module_${i}.ts with 0 errors.`);
}
const INITIAL_SCREEN_LINES: string[] = [
  "● Earlier completed turn 44: verified module_44.ts with 0 errors.",
  "● Earlier completed turn 45: verified module_45.ts with 0 errors.",
  "● Current summary: baseline checks complete.",
];

// Deterministic scenario flags derived from seed so every adapter covers both stitch-succeeds and stitch-fails worlds.
const stitchFailsOnIdle = seed % 4 === 0;
let now = 1000;
let step = 0;
let termWorking = false;
let turnCounter = 45;
let liveLines = [...INITIAL_SCREEN_LINES];
let state: ReaderMachineState = createReaderState(adapter);
let inflight: InflightReq[] = [];
let lastSentEtag: string | null = null;
let loadedHistoryReached = false;
let stitchRequestsDuringCooldown = 0;
let lastFailedStitchAt = -1;
let prevBlockHtmls: string[] = [];

function currentScreenText(withSpinner: boolean, withSteps: boolean): string {
  const out = [...liveLines];
  if (termWorking && withSpinner) {
    if (adapter === "claude-code") {
      out.push(`· Mulling… (${Math.floor((now - 1000) / 1000)}s · ↓ 1.2k tokens)`);
    } else if (adapter === "codex") {
      out.push(`• Working (${Math.floor((now - 1000) / 1000)}s • esc to interrupt) · 1 background terminal running`);
    } else {
      out.push(`⠙  2/4 steps · Verifying invariants... ${Math.floor((now - 1000) / 1000)}s`);
      if (withSteps) {
        out.push("  ⎿  ✓ Capture baseline", "     ● Verify invariants", "     ○ Deploy live");
      }
    }
  }
  return out.join("\n");
}

function makeEtag(text: string, how: ReadHow, complete: boolean): string {
  let h = 2166136261;
  const s = `${how}:${complete ? 1 : 0}:${text}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `W/"${(h >>> 0).toString(36)}"`;
}

function processEffects(effects: readonly ReaderEffect[], isMount: boolean) {
  for (const eff of effects) {
    if (eff.kind === "fetch") {
      // INVARIANT 1: Initial mount ALWAYS fetches lines=0 (never blocks on cold stitch).
      if (isMount && eff.lines !== 0) {
        failInvariant(seed, step, "first_load_fast_screen", { lines: eff.lines });
      }
      // Track failed-stitch storm invariant.
      if (eff.mode === "older" && lastFailedStitchAt >= 0 && now - lastFailedStitchAt < 10_000) {
        stitchRequestsDuringCooldown++;
        failInvariant(seed, step, "no_repeat_failed_stitch", {
          sinceFailedMs: now - lastFailedStitchAt,
          stitchRequestsDuringCooldown,
        });
      }

      const withSpinner = !(termWorking && rng() < 0.35); // 35% transient spinner dropout during working!
      const withSteps = termWorking && rng() < 0.5;
      let raw: string;
      let how: ReadHow;
      let complete: boolean;
      if (eff.lines === 0) {
        raw = currentScreenText(withSpinner, withSteps);
        how = "screen";
        complete = !termWorking;
      } else if (termWorking || stitchFailsOnIdle) {
        raw = currentScreenText(withSpinner, withSteps);
        how = "screen";
        complete = false;
      } else {
        raw = [...OLDER_HISTORY_LINES.slice(0, OLDER_HISTORY_LINES.length - 2), ...liveLines].join("\n");
        how = "stitched";
        complete = true;
      }
      const etag = makeEtag(raw, how, complete);
      const notModified = eff.mode === "screen" && eff.etag !== null && eff.etag === etag;
      const delay = eff.lines > 0 ? 120 + Math.floor(rng() * 180) : 15 + Math.floor(rng() * 40);
      inflight.push({
        reqId: eff.reqId,
        lines: eff.lines,
        mode: eff.mode,
        sentAt: now,
        deliverAt: now + delay,
        raw,
        how,
        complete,
        etag,
        notModified,
      });
      lastSentEtag = etag;
    } else if (eff.kind === "paint") {
      // Verify bottom status NEVER collapses to empty/hidden (constant 1-line dock invariant).
      const st = state.status;
      const label = st.kind === "loading" ? "Loading…" : st.label;
      if (!label || label.includes("\n")) {
        failInvariant(seed, step, "bottom_bar_single_line", { statusKind: st.kind, label });
      }
      // Verify incremental DOM patch never wipes earlier history blocks on pure live appends.
      if (state.parsed) {
        const nextHtmls = state.parsed.blocks.map((b) => JSON.stringify(b));
        const plan = planBlockPatch(prevBlockHtmls, nextHtmls);
        if (prevBlockHtmls.length >= 20 && nextHtmls.length < Math.floor(prevBlockHtmls.length * 0.5)) {
          failInvariant(seed, step, "no_history_collapse", {
            prevBlocks: prevBlockHtmls.length,
            nextBlocks: nextHtmls.length,
            planKind: plan.kind,
          });
        }
        prevBlockHtmls = nextHtmls;
      }
    }
  }
}

function dispatch(ev: ReaderEvent, isMount = false) {
  const res = reduceReader(state, ev, now);
  state = res.state;
  processEffects(res.effects, isMount);
}

console.log(JSON.stringify({ event: "start", seed, adapter, stitchFailsOnIdle }));

// Mount
dispatch({ kind: "mount" }, true);

for (step = 1; step <= 80; step++) {
  now += 80 + Math.floor(rng() * 250);

  // Deliver due responses (occasionally inject a stale out-of-order response from an older reqId!).
  const due = inflight.filter((r) => r.deliverAt <= now);
  inflight = inflight.filter((r) => r.deliverAt > now);
  for (const r of due) {
    if (r.mode === "older" && r.how === "screen" && !r.complete && !termWorking) {
      lastFailedStitchAt = now;
    }
    const prevRaw = state.mergedRaw;
    if (r.notModified) {
      dispatch({ kind: "fetch_not_modified", reqId: r.reqId, etag: r.etag });
    } else {
      dispatch({ kind: "fetch_ok", reqId: r.reqId, raw: r.raw, how: r.how, complete: r.complete, etag: r.etag });
    }
    if (r.mode === "older" && r.how === "stitched" && state.mergedRaw && state.mergedRaw.includes("Earlier completed turn 1:")) {
      loadedHistoryReached = true;
    }
    // INVARIANT 2: Once earlier history is loaded, a live screen update MUST NEVER drop Earlier completed turn 1.
    if (loadedHistoryReached && state.mergedRaw && !state.mergedRaw.includes("Earlier completed turn 1:")) {
      failInvariant(seed, step, "no_history_collapse", {
        reqMode: r.mode,
        how: r.how,
        prevLen: prevRaw?.length ?? 0,
        nextLen: state.mergedRaw.length,
      });
    }
    // INVARIANT 3: While terminal is actively working, transient null-spinner frames MUST NOT drop status to idle.
    if (termWorking && state.parsed !== null && state.status.kind === "idle") {
      failInvariant(seed, step, "no_spinner_flicker", {
        terminalActivity: state.terminalActivity,
        status: state.status,
      });
    }
  }

  // Inject an explicit out-of-order stale response every ~12 steps and confirm it is dropped!
  if (step % 12 === 0 && state.nextReqId > 2 && state.mergedRaw !== null) {
    const staleId = Math.max(1, state.nextReqId - 2);
    if (state.fetch.kind !== "fetching" || state.fetch.reqId !== staleId) {
      const before = state.mergedRaw;
      dispatch({
        kind: "fetch_ok",
        reqId: staleId,
        raw: "● CORRUPTED STALE RESPONSE\n",
        how: "screen",
        complete: true,
        etag: 'W/"stale"',
      });
      if (state.mergedRaw !== before) {
        failInvariant(seed, step, "out_of_order_response_dropped", { staleId });
      }
    }
  }

  // Pick a deterministic world action.
  const roll = rng();
  if (roll < 0.22) {
    // Toggle working <-> done and emit new live output.
    termWorking = !termWorking;
    const activity: TerminalActivityHint = termWorking ? "working" : "done";
    if (!termWorking) {
      turnCounter++;
      liveLines.push(`● Completed live turn ${turnCounter}: result verified cleanly.`);
      if (liveLines.length > 20) liveLines = liveLines.slice(-16);
    }
    dispatch({ kind: "terminal_activity", activity, contentChanged: true });
  } else if (roll < 0.45) {
    // Scroll near top to exercise automatic lazy-loading & cooldown guard.
    dispatch({
      kind: "scroll",
      scrollTop: Math.floor(rng() * 80),
      scrollHeight: 2400,
      clientHeight: 700,
      userInitiated: true,
    });
  } else if (roll < 0.62) {
    // Live tick
    dispatch({ kind: "tick" });
  } else if (roll < 0.78) {
    // Refresh with or without content change
    if (termWorking && rng() < 0.5) {
      turnCounter++;
      liveLines.push(`● Streaming update ${turnCounter}: incremental progress appended.`);
      if (liveLines.length > 20) liveLines = liveLines.slice(-16);
    }
    dispatch({ kind: "refresh_requested" });
  } else if (roll < 0.88) {
    // Toggle steps/queued overlay drawer and jump to bottom
    dispatch({ kind: "toggle_drawer" });
    dispatch({ kind: "jump_to_bottom" });
  } else {
    // Brief visibility background/resume
    dispatch({ kind: "visibility", visibility: "hidden" });
    now += READER_TIMINGS.workingPollMs;
    dispatch({ kind: "visibility", visibility: "visible" });
  }
}

console.log(
  JSON.stringify({
    event: "done",
    seed,
    adapter,
    steps: step - 1,
    blocks: state.parsed?.blocks.length ?? 0,
    loadedHistoryReached,
    statusKind: state.status.kind,
    hasLastEtag: Boolean(lastSentEtag),
  }),
);
