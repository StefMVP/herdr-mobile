// Explicit state machine for background (unfocused) terminal stream buffering.
// Unfocused pooled channels accumulate output up to `maxBytes` without sending
// WebSocket frames or waking hidden browser xterm.js instances. If a noisy background
// process exceeds the cap, the buffer overflows so the server can detach from herdr-core
// and perform a clean reset+reattach when the user focuses the terminal again.

export type BgBufferPhase = "live" | "buffering" | "overflowed";

export const DEFAULT_BG_MAX_BYTES = 64 * 1024;

export class BgStreamBuffer {
  phase: BgBufferPhase = "live";
  private chunks: Uint8Array[] = [];
  private totalBytes = 0;
  readonly maxBytes: number;

  constructor(maxBytes = DEFAULT_BG_MAX_BYTES) {
    this.maxBytes = maxBytes;
  }

  get bufferedBytes(): number {
    return this.totalBytes;
  }

  /** Marks channel unfocused; subsequent data is buffered instead of streamed. */
  pause(): void {
    if (this.phase === "live") {
      this.phase = "buffering";
      this.chunks = [];
      this.totalBytes = 0;
    }
  }

  /**
   * Handles incoming bytes from herdr-core.
   * - `"send"`: channel is focused; forward immediately.
   * - `"buffered"`: channel is unfocused and within cap; held until focus.
   * - `"overflow"`: cap just exceeded; caller should detach from herdr-core.
   * - `"drop"`: already overflowed; ignore late chunks.
   */
  ingest(bytes: Uint8Array): "send" | "buffered" | "overflow" | "drop" {
    if (this.phase === "live") return "send";
    if (this.phase === "overflowed") return "drop";
    if (this.totalBytes + bytes.length > this.maxBytes) {
      this.phase = "overflowed";
      this.chunks = [];
      this.totalBytes = 0;
      return "overflow";
    }
    this.chunks.push(bytes);
    this.totalBytes += bytes.length;
    return "buffered";
  }

  /**
   * Resumes live streaming on focus.
   * Returns `{ reattach: true }` if the buffer overflowed while hidden, or
   * `{ reattach: false, flushed }` with a single merged payload (null if nothing buffered).
   */
  resume(): { reattach: true; flushed: null } | { reattach: false; flushed: Uint8Array | null } {
    const prev = this.phase;
    this.phase = "live";
    if (prev === "overflowed") {
      this.chunks = [];
      this.totalBytes = 0;
      return { reattach: true, flushed: null };
    }
    if (this.totalBytes === 0) {
      this.chunks = [];
      return { reattach: false, flushed: null };
    }
    const merged = this.chunks.length === 1 ? this.chunks[0]! : mergeChunks(this.chunks, this.totalBytes);
    this.chunks = [];
    this.totalBytes = 0;
    return { reattach: false, flushed: merged };
  }

  /** Resets to live with empty buffers (used after explicit attach/reattach). */
  resetLive(): void {
    this.phase = "live";
    this.chunks = [];
    this.totalBytes = 0;
  }
}

function mergeChunks(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}
