import { test, expect } from "bun:test";
import {
  MUX_TIMINGS,
  deriveConnStatus,
  initialMuxSnapshot,
  stepMux,
  type MuxSnapshot,
} from "../web/src/mux-state.ts";

function run(state: MuxSnapshot, events: Array<[number, Parameters<typeof stepMux>[1]]>) {
  let cur = state;
  const allEffects: Array<ReturnType<typeof stepMux>["effects"]> = [];
  for (const [now, ev] of events) {
    const res = stepMux(cur, ev, now);
    cur = res.state;
    allEffects.push(res.effects);
  }
  return { state: cur, allEffects };
}

test("soft focus before hard visible upgrades probe instead of swallowing hard resume", () => {
  const { state: open } = run(initialMuxSnapshot(), [
    [1000, { kind: "boot" }],
    [1050, { kind: "ws_open" }],
    [1060, { kind: "state_rx", up: true, source: "ws" }],
    [2000, { kind: "visibility_hidden" }],
  ]);
  expect(deriveConnStatus(open)).toBe("connected");

  // iOS fires focus 10ms before visibilitychange(visible) after sleeping 60s.
  const afterFocus = stepMux(open, { kind: "resume", trigger: "focus" }, 62_000);
  expect(afterFocus.state.phase.kind).toBe("probing");
  if (afterFocus.state.phase.kind === "probing") expect(afterFocus.state.phase.hard).toBe(false);

  const afterVisible = stepMux(afterFocus.state, { kind: "resume", trigger: "visible" }, 62_010);
  expect(afterVisible.state.phase.kind).toBe("probing");
  if (afterVisible.state.phase.kind === "probing") expect(afterVisible.state.phase.hard).toBe(true);
  expect(afterVisible.effects).toContainEqual({
    kind: "send_ping",
    timeoutMs: MUX_TIMINGS.resumePongTimeoutMs,
    trigger: "visible",
    hard: true,
  });
  expect(afterVisible.effects).toContainEqual({ kind: "fetch_state", force: true });

  // One missed hard-resume pong immediately replaces the dead socket (no 2nd-ping 7s stall).
  const afterMiss = stepMux(afterVisible.state, { kind: "pong_timeout" }, 63_210);
  expect(afterMiss.state.phase.kind).toBe("connecting");
  expect(afterMiss.effects).toContainEqual({
    kind: "replace_socket",
    reason: "resume_pong",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
    notifyDisconnect: true,
  });
});

test("stale pre-background connecting socket and BFCache restore replace immediately on resume", () => {
  const { state: preSleep } = run(initialMuxSnapshot(), [
    [1000, { kind: "boot" }],
    [1200, { kind: "visibility_hidden" }],
  ]);
  // Even 500ms later (well below old 3.5s grace), a socket started before hiding is replaced immediately.
  const resumed = stepMux(preSleep, { kind: "resume", trigger: "visible" }, 1700);
  expect(resumed.state.phase.kind).toBe("connecting");
  expect(resumed.effects).toContainEqual({
    kind: "replace_socket",
    reason: "visible_stale_connecting",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
    notifyDisconnect: true,
  });
  expect(resumed.effects).toContainEqual({ kind: "fetch_state", force: true });

  // BFCache pageshow(persisted) always tears down and opens fresh socket.
  const { state: open } = run(initialMuxSnapshot(), [
    [1000, { kind: "boot" }],
    [1040, { kind: "ws_open" }],
    [1050, { kind: "state_rx", up: true, source: "ws" }],
  ]);
  const bf = stepMux(open, { kind: "resume", trigger: "pageshow_persisted" }, 5000);
  expect(bf.state.phase.kind).toBe("connecting");
  expect(bf.effects).toContainEqual({
    kind: "replace_socket",
    reason: "bfcache_restore",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
    notifyDisconnect: true,
  });
});

test("HTTP state fallback never hides closed WS transport and liveness recovers throttled backoff", () => {
  const { state: backedOff } = run(initialMuxSnapshot(), [
    [1000, { kind: "boot" }],
    [1100, { kind: "ws_close", reason: "code=1006" }],
  ]);
  expect(backedOff.phase.kind).toBe("backoff");

  // HTTP /api/state succeeds with coreUp=true while WS is still closed.
  const afterHttp = stepMux(backedOff, { kind: "state_rx", up: true, source: "http" }, 1200);
  expect(afterHttp.state.coreUp).toBe(true);
  expect(afterHttp.state.phase.kind).toBe("backoff");
  expect(deriveConnStatus(afterHttp.state)).toBe("reconnecting");

  // If iOS throttled retryTimer, liveness_tick past retryAt still reopens WS.
  const tick = stepMux(afterHttp.state, { kind: "liveness_tick" }, 4500);
  expect(tick.state.phase.kind).toBe("connecting");
  expect(tick.effects).toContainEqual({
    kind: "open_socket",
    reason: "liveness_retry",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
  });
});

test("steady-state liveness tolerates one transient missed ping before reconnecting", () => {
  const { state: open } = run(initialMuxSnapshot(), [
    [1000, { kind: "boot" }],
    [1050, { kind: "ws_open" }],
    [1060, { kind: "state_rx", up: true, source: "ws" }],
  ]);
  const stale = stepMux(open, { kind: "liveness_tick" }, 30_000);
  expect(stale.state.phase.kind).toBe("probing");

  const miss1 = stepMux(stale.state, { kind: "pong_timeout" }, 32_500);
  expect(miss1.state.phase.kind).toBe("probing");
  expect(miss1.effects).toContainEqual({
    kind: "send_ping",
    timeoutMs: MUX_TIMINGS.pongTimeoutMs,
    trigger: "liveness_stale",
    hard: false,
  });

  const miss2 = stepMux(miss1.state, { kind: "pong_timeout" }, 35_000);
  expect(miss2.state.phase.kind).toBe("connecting");
  expect(miss2.effects).toContainEqual({
    kind: "replace_socket",
    reason: "pong",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
    notifyDisconnect: true,
  });
});

test("manual reconnect resets backoff attempt and races fresh WS with forced HTTP state fetch", () => {
  let cur = initialMuxSnapshot();
  cur = stepMux(cur, { kind: "boot" }, 1000).state;
  for (let i = 0; i < 5; i++) {
    cur = stepMux(cur, { kind: "ws_close", reason: "code=1006" }, 2000 + i * 5000).state;
    cur = stepMux(cur, { kind: "retry_timer" }, 4500 + i * 5000).state;
  }
  const manual = stepMux(cur, { kind: "manual_reconnect" }, 30_000);
  expect(manual.state.phase).toEqual({
    kind: "connecting",
    attempt: 0,
    startedAt: 30_000,
    reason: "manual",
  });
  expect(manual.effects).toContainEqual({
    kind: "replace_socket",
    reason: "manual",
    timeoutMs: MUX_TIMINGS.connectTimeoutMs,
    notifyDisconnect: false,
  });
  expect(manual.effects).toContainEqual({ kind: "fetch_state", force: true });
});

test("cold-boot non-persisted pageshow does not fire redundant HTTP fallback while WS is handshaking", () => {
  const booted = stepMux(initialMuxSnapshot(), { kind: "boot" }, 1000);
  const ps = stepMux(booted.state, { kind: "resume", trigger: "pageshow" }, 1015);
  expect(ps.effects.some((e) => e.kind === "fetch_state")).toBe(false);

  // After being hidden, non-persisted pageshow IS a hard resume and fetches state immediately.
  const hidden = stepMux(booted.state, { kind: "visibility_hidden" }, 1200);
  const resumed = stepMux(hidden.state, { kind: "resume", trigger: "pageshow" }, 2500);
  expect(resumed.effects).toContainEqual({ kind: "fetch_state", force: true });
});
