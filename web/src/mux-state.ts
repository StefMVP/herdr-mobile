// Pure explicit state machine for the multiplexed WebSocket transport and mobile resume recovery.

export const MUX_TIMINGS = {
  connectTimeoutMs: 2500,
  resumeConnectGraceMs: 1200,
  resumePongTimeoutMs: 1200,
  pongTimeoutMs: 2500,
  focusFreshRxMs: 4000,
  fetchTimeoutMs: 2500,
  fallbackDelayMs: 400,
  livenessMs: 3000,
  staleMs: 25_000,
  resumeDebounceMs: 250,
  backoffStepsMs: [200, 400, 800, 1500, 2500] as readonly number[],
} as const;

export type MuxPhase =
  | { kind: "idle" }
  | { kind: "connecting"; attempt: number; startedAt: number; reason: string }
  | { kind: "open"; openedAt: number; lastRxAt: number }
  | { kind: "probing"; openedAt: number; lastRxAt: number; sentAt: number; misses: number; hard: boolean; trigger: string }
  | { kind: "backoff"; attempt: number; retryAt: number; reason: string };

export type VisibilityPhase =
  | { kind: "visible" }
  | { kind: "hidden"; hiddenAt: number };

export type ResumeTrigger = "visible" | "focus" | "pageshow" | "pageshow_persisted" | "online";

export type MuxConnStatus = "connecting" | "connected" | "reconnecting";

export type MuxSnapshot = {
  phase: MuxPhase;
  visibility: VisibilityPhase;
  coreUp: boolean;
  lastStateAt: number;
  lastHardResumeAt: number;
  lastSoftResumeAt: number;
  everOpened: boolean;
  reconnects: number;
  lastRttMs: number | null;
};

export type MuxEvent =
  | { kind: "boot" }
  | { kind: "visibility_hidden" }
  | { kind: "resume"; trigger: ResumeTrigger }
  | { kind: "manual_reconnect" }
  | { kind: "ensure_connected"; reason: string }
  | { kind: "ws_open" }
  | { kind: "ws_rx"; isPong: boolean }
  | { kind: "state_rx"; up: boolean; source: "ws" | "http" }
  | { kind: "ws_close"; reason: string }
  | { kind: "connect_timeout" }
  | { kind: "pong_timeout" }
  | { kind: "retry_timer" }
  | { kind: "liveness_tick" }
  | { kind: "paste_timeout" };

export type MuxEffect =
  | { kind: "open_socket"; reason: string; timeoutMs: number }
  | { kind: "replace_socket"; reason: string; timeoutMs: number; notifyDisconnect: boolean }
  | { kind: "send_ping"; timeoutMs: number; trigger: string; hard: boolean }
  | { kind: "schedule_retry"; delayMs: number }
  | { kind: "fetch_state"; force: boolean }
  | { kind: "schedule_fallback"; delayMs: number }
  | { kind: "clear_fallback" }
  | { kind: "notify_channels_reconnect" }
  | { kind: "notify_disconnect" };

export function initialMuxSnapshot(): MuxSnapshot {
  return {
    phase: { kind: "idle" },
    visibility: { kind: "visible" },
    coreUp: false,
    lastStateAt: 0,
    lastHardResumeAt: 0,
    lastSoftResumeAt: 0,
    everOpened: false,
    reconnects: 0,
    lastRttMs: null,
  };
}

export function deriveConnStatus(s: MuxSnapshot): MuxConnStatus {
  switch (s.phase.kind) {
    case "open":
    case "probing":
      return s.coreUp ? "connected" : (s.everOpened || s.lastStateAt > 0 ? "reconnecting" : "connecting");
    case "idle":
    case "connecting":
    case "backoff":
      return s.everOpened || s.lastStateAt > 0 ? "reconnecting" : "connecting";
    default: {
      const _exhaustive: never = s.phase;
      return _exhaustive;
    }
  }
}

export function deriveSocketSummaryState(phase: MuxPhase): "open" | "connecting" | "closed" {
  switch (phase.kind) {
    case "open":
    case "probing":
      return "open";
    case "connecting":
      return "connecting";
    case "idle":
    case "backoff":
      return "closed";
    default: {
      const _exhaustive: never = phase;
      return _exhaustive;
    }
  }
}

function backoffDelay(attempt: number): number {
  const idx = Math.max(0, Math.min(attempt, MUX_TIMINGS.backoffStepsMs.length - 1));
  return MUX_TIMINGS.backoffStepsMs[idx];
}

function isHardTrigger(trigger: ResumeTrigger, s: MuxSnapshot, now: number): boolean {
  if (trigger === "visible" || trigger === "online" || trigger === "pageshow_persisted") return true;
  if (trigger === "pageshow") {
    if (s.visibility.kind === "hidden") return true;
    // Ignore the initial non-persisted pageshow fired immediately during cold boot while WS is handshaking.
    if (s.phase.kind === "connecting" && now - s.phase.startedAt < MUX_TIMINGS.resumeConnectGraceMs) return false;
    return !s.coreUp || s.phase.kind !== "open";
  }
  return false;
}

export function stepMux(
  prev: MuxSnapshot,
  event: MuxEvent,
  now: number,
): { state: MuxSnapshot; effects: MuxEffect[] } {
  const effects: MuxEffect[] = [];

  switch (event.kind) {
    case "boot": {
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "boot" },
      };
      effects.push(
        { kind: "open_socket", reason: "boot", timeoutMs: MUX_TIMINGS.connectTimeoutMs },
        { kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs },
      );
      return { state, effects };
    }

    case "visibility_hidden": {
      if (prev.visibility.kind === "hidden") return { state: prev, effects };
      return {
        state: { ...prev, visibility: { kind: "hidden", hiddenAt: now } },
        effects,
      };
    }

    case "ws_open": {
      const reconnects = prev.everOpened ? prev.reconnects + 1 : prev.reconnects;
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "open", openedAt: now, lastRxAt: now },
        everOpened: true,
        reconnects,
      };
      effects.push({ kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs });
      return { state, effects };
    }

    case "ws_rx": {
      switch (prev.phase.kind) {
        case "probing": {
          const rtt = Math.max(0, now - prev.phase.sentAt);
          return {
            state: {
              ...prev,
              phase: { kind: "open", openedAt: prev.phase.openedAt, lastRxAt: now },
              lastRttMs: rtt,
            },
            effects,
          };
        }
        case "open":
          return {
            state: {
              ...prev,
              phase: { ...prev.phase, lastRxAt: now },
            },
            effects,
          };
        case "idle":
        case "connecting":
        case "backoff":
          return { state: prev, effects };
        default: {
          const _exhaustive: never = prev.phase;
          return _exhaustive;
        }
      }
    }

    case "state_rx": {
      const state: MuxSnapshot = {
        ...prev,
        coreUp: event.up,
        lastStateAt: now,
      };
      if (event.source === "ws") effects.push({ kind: "clear_fallback" });
      return { state, effects };
    }

    case "ws_close": {
      const attempt = prev.phase.kind === "connecting" || prev.phase.kind === "backoff"
        ? prev.phase.attempt
        : 0;
      const delay = backoffDelay(attempt);
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "backoff", attempt: attempt + 1, retryAt: now + delay, reason: event.reason },
      };
      effects.push(
        { kind: "notify_disconnect" },
        { kind: "notify_channels_reconnect" },
        { kind: "schedule_retry", delayMs: delay },
      );
      if (prev.visibility.kind === "visible" && attempt === 0) {
        effects.push({ kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs });
      }
      return { state, effects };
    }

    case "retry_timer": {
      if (prev.phase.kind !== "backoff") return { state: prev, effects };
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "connecting", attempt: prev.phase.attempt, startedAt: now, reason: "retry" },
      };
      effects.push({ kind: "open_socket", reason: "retry", timeoutMs: MUX_TIMINGS.connectTimeoutMs });
      if (prev.visibility.kind === "visible" && (!prev.coreUp || now - prev.lastStateAt > 3000)) {
        effects.push({ kind: "fetch_state", force: false });
      }
      return { state, effects };
    }

    case "connect_timeout": {
      if (prev.phase.kind !== "connecting") return { state: prev, effects };
      const nextAttempt = prev.phase.attempt + 1;
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "connecting", attempt: nextAttempt, startedAt: now, reason: "connect_timeout" },
      };
      effects.push(
        { kind: "replace_socket", reason: "connect_timeout", timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
        { kind: "fetch_state", force: true },
      );
      return { state, effects };
    }

    case "pong_timeout": {
      if (prev.phase.kind !== "probing") return { state: prev, effects };
      const misses = prev.phase.misses + 1;
      if (!prev.phase.hard && misses < 2) {
        const state: MuxSnapshot = {
          ...prev,
          phase: { ...prev.phase, sentAt: now, misses },
        };
        effects.push({
          kind: "send_ping",
          timeoutMs: MUX_TIMINGS.pongTimeoutMs,
          trigger: prev.phase.trigger,
          hard: false,
        });
        return { state, effects };
      }
      const reason = prev.phase.hard ? "resume_pong" : "pong";
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "connecting", attempt: 0, startedAt: now, reason },
      };
      effects.push(
        { kind: "replace_socket", reason, timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
        { kind: "fetch_state", force: true },
      );
      return { state, effects };
    }

    case "manual_reconnect": {
      const state: MuxSnapshot = {
        ...prev,
        visibility: { kind: "visible" },
        phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "manual" },
      };
      const hadSocket = prev.phase.kind === "open" || prev.phase.kind === "probing" || prev.phase.kind === "connecting";
      if (hadSocket) {
        effects.push({ kind: "replace_socket", reason: "manual", timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: false });
      } else {
        effects.push({ kind: "open_socket", reason: "manual", timeoutMs: MUX_TIMINGS.connectTimeoutMs });
      }
      effects.push({ kind: "fetch_state", force: true });
      return { state, effects };
    }

    case "ensure_connected": {
      switch (prev.phase.kind) {
        case "open":
        case "probing":
          return { state: prev, effects };
        case "connecting": {
          if (now - prev.phase.startedAt >= MUX_TIMINGS.connectTimeoutMs) {
            const state: MuxSnapshot = {
              ...prev,
              phase: { kind: "connecting", attempt: 0, startedAt: now, reason: `${event.reason}_stale` },
            };
            effects.push({
              kind: "replace_socket",
              reason: `${event.reason}_stale`,
              timeoutMs: MUX_TIMINGS.connectTimeoutMs,
              notifyDisconnect: true,
            });
            return { state, effects };
          }
          return { state: prev, effects };
        }
        case "idle":
        case "backoff": {
          const state: MuxSnapshot = {
            ...prev,
            phase: { kind: "connecting", attempt: 0, startedAt: now, reason: event.reason },
          };
          effects.push({ kind: "open_socket", reason: event.reason, timeoutMs: MUX_TIMINGS.connectTimeoutMs });
          return { state, effects };
        }
        default: {
          const _exhaustive: never = prev.phase;
          return _exhaustive;
        }
      }
    }

    case "paste_timeout": {
      const state: MuxSnapshot = {
        ...prev,
        phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "paste_timeout" },
      };
      effects.push({
        kind: "replace_socket",
        reason: "paste_timeout",
        timeoutMs: MUX_TIMINGS.connectTimeoutMs,
        notifyDisconnect: true,
      });
      return { state, effects };
    }

    case "resume": {
      const hard = isHardTrigger(event.trigger, prev, now);
      const hiddenAt = prev.visibility.kind === "hidden" ? prev.visibility.hiddenAt : null;
      const base: MuxSnapshot = { ...prev, visibility: { kind: "visible" } };

      if (!hard) {
        if (now - prev.lastHardResumeAt < MUX_TIMINGS.resumeDebounceMs || now - prev.lastSoftResumeAt < MUX_TIMINGS.resumeDebounceMs) {
          return { state: base, effects };
        }
        if (
          hiddenAt === null
          && prev.phase.kind === "open"
          && prev.coreUp
          && now - prev.phase.lastRxAt < MUX_TIMINGS.focusFreshRxMs
        ) {
          return { state: base, effects };
        }
      } else if (now - prev.lastHardResumeAt < MUX_TIMINGS.resumeDebounceMs && event.trigger !== "pageshow_persisted") {
        return { state: base, effects };
      }

      const stamped: MuxSnapshot = hard
        ? { ...base, lastHardResumeAt: now }
        : { ...base, lastSoftResumeAt: now };

      switch (prev.phase.kind) {
        case "idle":
        case "backoff": {
          const state: MuxSnapshot = {
            ...stamped,
            phase: { kind: "connecting", attempt: 0, startedAt: now, reason: event.trigger },
          };
          effects.push({ kind: "open_socket", reason: event.trigger, timeoutMs: MUX_TIMINGS.connectTimeoutMs });
          if (hard) effects.push({ kind: "fetch_state", force: true });
          else effects.push({ kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs });
          return { state, effects };
        }
        case "connecting": {
          const startedBeforeHide = hiddenAt !== null && prev.phase.startedAt <= hiddenAt;
          const staleConnecting = hard && (
            event.trigger === "pageshow_persisted"
            || startedBeforeHide
            || now - prev.phase.startedAt >= MUX_TIMINGS.resumeConnectGraceMs
          );
          if (staleConnecting) {
            const reason = `${event.trigger}_stale_connecting`;
            const state: MuxSnapshot = {
              ...stamped,
              phase: { kind: "connecting", attempt: 0, startedAt: now, reason },
            };
            effects.push(
              { kind: "replace_socket", reason, timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          if (hard) effects.push({ kind: "fetch_state", force: true });
          else effects.push({ kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs });
          return { state: stamped, effects };
        }
        case "open": {
          if (event.trigger === "pageshow_persisted") {
            const state: MuxSnapshot = {
              ...stamped,
              phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "bfcache_restore" },
            };
            effects.push(
              { kind: "replace_socket", reason: "bfcache_restore", timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          const timeoutMs = hard ? MUX_TIMINGS.resumePongTimeoutMs : MUX_TIMINGS.pongTimeoutMs;
          const state: MuxSnapshot = {
            ...stamped,
            phase: {
              kind: "probing",
              openedAt: prev.phase.openedAt,
              lastRxAt: prev.phase.lastRxAt,
              sentAt: now,
              misses: 0,
              hard,
              trigger: event.trigger,
            },
          };
          effects.push({ kind: "send_ping", timeoutMs, trigger: event.trigger, hard });
          if (hard && (!prev.coreUp || now - prev.lastStateAt > 1500)) {
            effects.push({ kind: "fetch_state", force: true });
          } else if (!prev.coreUp || now - prev.lastStateAt > 2000) {
            effects.push({ kind: "schedule_fallback", delayMs: MUX_TIMINGS.fallbackDelayMs });
          }
          return { state, effects };
        }
        case "probing": {
          // A soft focus probe must never swallow a hard visible/online/pageshow resume.
          if (hard && !prev.phase.hard) {
            const state: MuxSnapshot = {
              ...stamped,
              phase: {
                ...prev.phase,
                sentAt: now,
                misses: 0,
                hard: true,
                trigger: event.trigger,
              },
            };
            effects.push(
              { kind: "send_ping", timeoutMs: MUX_TIMINGS.resumePongTimeoutMs, trigger: event.trigger, hard: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          if (hard && now - prev.phase.sentAt >= MUX_TIMINGS.resumePongTimeoutMs) {
            const reason = `${event.trigger}_stale_probe`;
            const state: MuxSnapshot = {
              ...stamped,
              phase: { kind: "connecting", attempt: 0, startedAt: now, reason },
            };
            effects.push(
              { kind: "replace_socket", reason, timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          return { state: stamped, effects };
        }
        default: {
          const _exhaustive: never = prev.phase;
          return _exhaustive;
        }
      }
    }

    case "liveness_tick": {
      if (prev.visibility.kind !== "visible") return { state: prev, effects };
      switch (prev.phase.kind) {
        case "idle": {
          const state: MuxSnapshot = {
            ...prev,
            phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "liveness" },
          };
          effects.push(
            { kind: "open_socket", reason: "liveness", timeoutMs: MUX_TIMINGS.connectTimeoutMs },
            { kind: "fetch_state", force: false },
          );
          return { state, effects };
        }
        case "backoff": {
          if (now >= prev.phase.retryAt) {
            const state: MuxSnapshot = {
              ...prev,
              phase: { kind: "connecting", attempt: prev.phase.attempt, startedAt: now, reason: "liveness_retry" },
            };
            effects.push({ kind: "open_socket", reason: "liveness_retry", timeoutMs: MUX_TIMINGS.connectTimeoutMs });
            if (!prev.coreUp || now - prev.lastStateAt > 3000) effects.push({ kind: "fetch_state", force: false });
            return { state, effects };
          }
          if (!prev.coreUp || now - prev.lastStateAt > 3000) effects.push({ kind: "fetch_state", force: false });
          return { state: prev, effects };
        }
        case "connecting": {
          if (now - prev.phase.startedAt >= MUX_TIMINGS.connectTimeoutMs) {
            const state: MuxSnapshot = {
              ...prev,
              phase: { kind: "connecting", attempt: prev.phase.attempt + 1, startedAt: now, reason: "liveness_connect_timeout" },
            };
            effects.push(
              { kind: "replace_socket", reason: "liveness_connect_timeout", timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          if (!prev.coreUp) effects.push({ kind: "fetch_state", force: false });
          return { state: prev, effects };
        }
        case "probing": {
          const limit = (prev.phase.hard ? MUX_TIMINGS.resumePongTimeoutMs : MUX_TIMINGS.pongTimeoutMs) + 500;
          if (now - prev.phase.sentAt >= limit) {
            const state: MuxSnapshot = {
              ...prev,
              phase: { kind: "connecting", attempt: 0, startedAt: now, reason: "liveness_probe_timeout" },
            };
            effects.push(
              { kind: "replace_socket", reason: "liveness_probe_timeout", timeoutMs: MUX_TIMINGS.connectTimeoutMs, notifyDisconnect: true },
              { kind: "fetch_state", force: true },
            );
            return { state, effects };
          }
          return { state: prev, effects };
        }
        case "open": {
          if (!prev.coreUp || now - prev.phase.lastRxAt > MUX_TIMINGS.staleMs) {
            const trigger = !prev.coreUp ? "liveness_core_down" : "liveness_stale";
            const state: MuxSnapshot = {
              ...prev,
              phase: {
                kind: "probing",
                openedAt: prev.phase.openedAt,
                lastRxAt: prev.phase.lastRxAt,
                sentAt: now,
                misses: 0,
                hard: false,
                trigger,
              },
            };
            effects.push({ kind: "send_ping", timeoutMs: MUX_TIMINGS.pongTimeoutMs, trigger, hard: false });
            if (!prev.coreUp) effects.push({ kind: "fetch_state", force: false });
            return { state, effects };
          }
          return { state: prev, effects };
        }
        default: {
          const _exhaustive: never = prev.phase;
          return _exhaustive;
        }
      }
    }

    default: {
      const _exhaustive: never = event;
      return _exhaustive;
    }
  }
}
