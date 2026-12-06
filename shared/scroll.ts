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
export function reattachHistoryLines(snap: ScrollSnapshot | null, rows: number, baseHistory = 400, maxHistory = 2000): number {
  if (!snap || snap.linesFromBottom <= 0) return baseHistory;
  return Math.min(maxHistory, Math.max(baseHistory, snap.linesFromBottom + rows + 100));
}
