// Pure + adapter server read coordinator for `/api/read`:
// - Deterministic ETag computation for 0-byte `304 Not Modified` responses
// - In-flight coalescing so concurrent readers never trigger duplicate alt-screen stitches
// - Negative-stitch cooldown so unstitchable idle TUIs (e.g. `how=screen, complete=false`) do not stall 1.1s on every poll

export type CoreReadPayload = {
  readonly text?: string;
  readonly screen?: string;
  readonly how?: string;
  readonly complete?: boolean;
  readonly [key: string]: unknown;
};

export type ReadCacheOutcome =
  | { readonly kind: "not_modified"; readonly etag: string }
  | { readonly kind: "payload"; readonly payload: CoreReadPayload; readonly etag: string; readonly coalesced: boolean; readonly cooldownHit: boolean };

type NegativeStitchEntry = {
  readonly screenHash: string;
  readonly until: number;
};

export const NEGATIVE_STITCH_COOLDOWN_MS = 15_000;

export function extractReadText(payload: CoreReadPayload): string {
  if (typeof payload.text === "string") return payload.text;
  if (typeof payload.screen === "string") return payload.screen;
  return "";
}

export function computeReadEtag(payload: CoreReadPayload): string {
  const text = extractReadText(payload);
  const how = typeof payload.how === "string" ? payload.how : "";
  const complete = payload.complete === true ? "1" : "0";
  return `W/"${Bun.hash(`${how}:${complete}:${text}`).toString(36)}"`;
}

export class TerminalReadCoordinator {
  private readonly inflight = new Map<string, Promise<CoreReadPayload>>();
  private readonly negativeStitch = new Map<string, NegativeStitchEntry>();
  private readonly cooldownMs: number;
  private readonly clock: () => number;

  constructor(opts: { cooldownMs?: number; clock?: () => number } = {}) {
    this.cooldownMs = opts.cooldownMs ?? NEGATIVE_STITCH_COOLDOWN_MS;
    this.clock = opts.clock ?? Date.now;
  }

  clear(): void {
    this.inflight.clear();
    this.negativeStitch.clear();
  }

  async read(
    terminal: string,
    lines: number,
    ifNoneMatch: string | null,
    fetchCore: (terminal: string, lines: number) => Promise<CoreReadPayload>,
  ): Promise<ReadCacheOutcome> {
    const now = this.clock();

    // If a recent stitch attempt for this terminal failed to retrieve history (`how=screen, complete=false`),
    // check fast `lines=0` screen first: if unchanged during cooldown, return immediately instead of stalling 1.1s+.
    if (lines > 0) {
      const neg = this.negativeStitch.get(terminal);
      if (neg && now < neg.until) {
        const fast = await this.coalescedFetch(terminal, 0, fetchCore);
        const fastHash = computeReadEtag(fast.payload);
        if (fastHash === neg.screenHash) {
          const payload: CoreReadPayload = { ...fast.payload, how: "screen", complete: false };
          const etag = computeReadEtag(payload);
          if (ifNoneMatch && ifNoneMatch === etag) {
            return { kind: "not_modified", etag };
          }
          return { kind: "payload", payload, etag, coalesced: fast.coalesced, cooldownHit: true };
        }
        // Screen changed: clear cooldown and proceed to stitch.
        this.negativeStitch.delete(terminal);
      } else if (neg) {
        this.negativeStitch.delete(terminal);
      }
    }

    const { payload, coalesced } = await this.coalescedFetch(terminal, lines, fetchCore);

    if (lines > 0) {
      if (payload.how === "screen" && payload.complete === false) {
        this.negativeStitch.set(terminal, {
          screenHash: computeReadEtag({ ...payload, how: "screen", complete: true }),
          until: this.clock() + this.cooldownMs,
        });
      } else {
        this.negativeStitch.delete(terminal);
      }
    }

    const etag = computeReadEtag(payload);
    if (ifNoneMatch && ifNoneMatch === etag) {
      return { kind: "not_modified", etag };
    }
    return { kind: "payload", payload, etag, coalesced, cooldownHit: false };
  }

  private async coalescedFetch(
    terminal: string,
    lines: number,
    fetchCore: (terminal: string, lines: number) => Promise<CoreReadPayload>,
  ): Promise<{ readonly payload: CoreReadPayload; readonly coalesced: boolean }> {
    const key = `${terminal}:${lines}`;
    const existing = this.inflight.get(key);
    if (existing) {
      return { payload: await existing, coalesced: true };
    }
    const promise = fetchCore(terminal, lines).finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return { payload: await promise, coalesced: false };
  }
}
