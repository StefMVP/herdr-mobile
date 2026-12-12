// Pure explicit state machines for mobile navigation, touch redraw deferral, and reader scrollback depth.

export type NavState = {
  readonly stack: readonly string[];
};

export type NavEvent =
  | { readonly kind: "push"; readonly path: string }
  | { readonly kind: "replace"; readonly path: string }
  | { readonly kind: "pop"; readonly currentPath: string };

export type BackDecision =
  | { readonly kind: "history_back"; readonly target: string; readonly next: NavState }
  | { readonly kind: "replace_route"; readonly target: string; readonly next: NavState };

export function createNavState(initialPath: string): NavState {
  return { stack: [initialPath || "/inbox"] };
}

export function reduceNavState(state: NavState, ev: NavEvent): NavState {
  switch (ev.kind) {
    case "push": {
      const top = state.stack[state.stack.length - 1];
      if (top === ev.path) return state;
      const next = [...state.stack, ev.path];
      return { stack: next.length > 64 ? next.slice(next.length - 64) : next };
    }
    case "replace": {
      if (state.stack.length === 0) return { stack: [ev.path] };
      return { stack: [...state.stack.slice(0, -1), ev.path] };
    }
    case "pop": {
      const idx = state.stack.lastIndexOf(ev.currentPath);
      if (idx >= 0) return { stack: state.stack.slice(0, idx + 1) };
      return { stack: [ev.currentPath || "/inbox"] };
    }
    default: {
      const _exhaustive: never = ev;
      return _exhaustive;
    }
  }
}

export function decideBackNavigation(state: NavState, fallback: string): BackDecision {
  if (state.stack.length > 1) {
    const nextStack = state.stack.slice(0, -1);
    return {
      kind: "history_back",
      target: nextStack[nextStack.length - 1] ?? fallback,
      next: { stack: nextStack },
    };
  }
  return {
    kind: "replace_route",
    target: fallback,
    next: { stack: [fallback] },
  };
}

// Explicit 3-phase touch redraw deferral prevents WebSocket redraws from destroying a button DOM
// node during the window between `touchend` and iOS's synthetic `click` dispatch (~15-120ms).
export type TouchRedrawPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "touching"; readonly pending: boolean; readonly touchTimer: number }
  | { readonly kind: "settling"; readonly pending: boolean; readonly settleTimer: number };

export const TOUCH_FAILSAFE_MS = 1500;
export const TOUCH_CLICK_SETTLE_MS = 160;

export function shouldDeferRedraw(phase: TouchRedrawPhase): boolean {
  return phase.kind === "touching" || phase.kind === "settling";
}
