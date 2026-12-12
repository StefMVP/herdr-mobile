// Pure scroll-position snapshot and restore logic for terminal reconnects.

export type ScrollBufferLike = {
  readonly type: "normal" | "alternate";
  readonly baseY: number;
  readonly viewportY: number;
  readonly length: number;
  getLine(y: number): { translateToString(trimRight?: boolean): string } | undefined;
};

export type ScrollSnapshot = {
  linesFromBottom: number;
  anchor: string;
  anchorOffset: number;
};

/**
 * Captures the user's scroll position if they are scrolled up in the normal buffer.
 * Returns null when at the bottom or in an alternate screen (vim, less, TUI).
 */
export function captureScroll(buf: ScrollBufferLike, rows: number): ScrollSnapshot | null {
  if (buf.type !== "normal" || buf.viewportY >= buf.baseY) return null;
  const linesFromBottom = buf.baseY - buf.viewportY;
  const maxOffset = Math.max(1, Math.min(rows, buf.length - buf.viewportY));
  let anchor = "";
  let anchorOffset = 0;
  let fallbackAnchor = "";
  let fallbackOffset = 0;
  for (let i = 0; i < maxOffset; i++) {
    const text = (buf.getLine(buf.viewportY + i)?.translateToString(true) ?? "").trim();
    if (!text) continue;
    if (!fallbackAnchor) {
      fallbackAnchor = text;
      fallbackOffset = i;
    }
    if (text.length >= 4) {
      anchor = text;
      anchorOffset = i;
      break;
    }
  }
  if (!anchor && fallbackAnchor) {
    anchor = fallbackAnchor;
    anchorOffset = fallbackOffset;
  }
  return { linesFromBottom, anchor, anchorOffset };
}

/**
 * Computes the target viewportY after a reconnect history replay.
 * Searches outward from the previous distance-from-bottom for the saved anchor line,
 * falling back to clamping at the same distance from bottom (never snapping to bottom).
 */
export function findRestoredViewportY(
  buf: ScrollBufferLike,
  snap: ScrollSnapshot,
): { y: number; matched: boolean } | null {
  if (buf.type !== "normal" || buf.baseY <= 0) return null;
  const approxY = Math.max(0, buf.baseY - snap.linesFromBottom);
  if (snap.anchor) {
    const expectedIdx = Math.max(0, Math.min(buf.length - 1, approxY + snap.anchorOffset));
    const maxDist = Math.max(expectedIdx, buf.length - 1 - expectedIdx);
    for (let d = 0; d <= maxDist; d++) {
      const candidates = d === 0 ? [expectedIdx] : [expectedIdx + d, expectedIdx - d];
      for (const idx of candidates) {
        if (idx < 0 || idx >= buf.length) continue;
        const text = (buf.getLine(idx)?.translateToString(true) ?? "").trim();
        if (text === snap.anchor) {
          return { y: Math.max(0, Math.min(buf.baseY, idx - snap.anchorOffset)), matched: true };
        }
      }
    }
  }
  return { y: approxY, matched: false };
}

/** Computes how many history lines to request on reattach so scrolled-up readers keep context. */
export function reattachHistoryLines(snap: ScrollSnapshot | null, rows: number, baseHistory = 1500, maxHistory = 5000): number {
  if (!snap || snap.linesFromBottom <= 0) return baseHistory;
  return Math.min(maxHistory, Math.max(baseHistory, snap.linesFromBottom + rows + 100));
}

export type RectLike = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
};

/**
 * Maps a touch point to a 1-based terminal (col, row) for SGR mouse-wheel events.
 * Clamps `row` into the safe transcript band so touches near row 1 or the bottom
 * composer/status bar (e.g. Codex TUI) still scroll the transcript instead of being ignored.
 */
export function mouseWheelCell(
  x: number,
  y: number,
  rect: RectLike,
  cols: number,
  rows: number,
): { col: number; row: number } {
  const safeCols = Math.max(1, cols);
  const safeRows = Math.max(1, rows);
  const w = rect.width > 0 ? rect.width : 1;
  const h = rect.height > 0 ? rect.height : 1;
  const col = Math.max(1, Math.min(safeCols, Math.ceil(((x - rect.left) / w) * safeCols)));
  const rawRow = Math.ceil(((y - rect.top) / h) * safeRows);
  const minRow = safeRows >= 4 ? 2 : 1;
  const maxRow = safeRows >= 6 ? Math.max(minRow, Math.floor(safeRows * 0.6)) : safeRows;
  const row = Math.max(minRow, Math.min(maxRow, rawRow));
  return { col, row };
}

const MAX_INERTIA_VY = 4;
const MAX_LINES_PER_STEP = 6;

/**
 * Advances one frame of touch-scroll momentum inertia.
 * Clamps `dt` to [0, 32] ms so an rAF timestamp earlier than `performance.now()`
 * never reverses scroll direction, and bounds per-frame lines.
 */
export function inertiaStep(
  vy: number,
  carry: number,
  dt: number,
  cellH: number,
): { lines: number; nextCarry: number; nextVy: number; done: boolean } {
  const clampedVy = Math.max(-MAX_INERTIA_VY, Math.min(MAX_INERTIA_VY, vy));
  const clampedDt = Math.max(0, Math.min(32, dt));
  const h = cellH > 0 ? cellH : 16;
  let nextCarry = carry + clampedVy * clampedDt;
  let lines = Math.trunc(nextCarry / h);
  if (lines !== 0) {
    lines = Math.max(-MAX_LINES_PER_STEP, Math.min(MAX_LINES_PER_STEP, lines));
    nextCarry -= lines * h;
  }
  const nextVy = clampedVy * Math.pow(0.92, clampedDt / 16);
  return { lines, nextCarry, nextVy, done: Math.abs(nextVy) < 0.04 };
}

/**
 * Converts a DOM WheelEvent delta into fractional terminal lines and accumulates
 * across high-frequency trackpad ticks so sub-line deltas are never lost.
 * `deltaMode`: 0 = DOM_DELTA_PIXEL, 1 = DOM_DELTA_LINE, 2 = DOM_DELTA_PAGE.
 */
export function accumulateWheelLines(
  carryPx: number,
  deltaY: number,
  deltaMode: number,
  cellH: number,
  rows: number,
): { lines: number; nextCarryPx: number } {
  const h = cellH > 0 ? cellH : 16;
  const px = deltaMode === 1 ? deltaY * h : deltaMode === 2 ? deltaY * h * Math.max(1, rows) : deltaY;
  const next = carryPx + px;
  const lines = Math.trunc(next / h);
  return { lines, nextCarryPx: next - lines * h };
}

/**
 * Takes at most `maxPerFrame` lines from a coalesced pending scroll delta, preserving
 * any remainder for the next animation frame.
 */
export function drainScrollBatch(
  pending: number,
  maxPerFrame = MAX_LINES_PER_STEP,
): { batch: number; remaining: number } {
  if (pending === 0) return { batch: 0, remaining: 0 };
  const cap = Math.max(1, maxPerFrame);
  const batch = pending > 0 ? Math.min(cap, pending) : Math.max(-cap, pending);
  return { batch, remaining: pending - batch };
}
