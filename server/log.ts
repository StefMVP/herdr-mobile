// Bounded structured JSONL event log with size rotation, file-count cap, and age cleanup.
import { appendFile, mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type LogEvent = {
  ts: string;
  at: number;
  ev: string;
  [k: string]: unknown;
};

export type EventLogOptions = {
  dir?: string;
  file?: string;
  maxBytes?: number;
  maxFiles?: number;
  maxAgeDays?: number;
  ringMax?: number;
};

const DAY_MS = 24 * 60 * 60 * 1000;

function envPositiveInt(name: string, fallback: number, min: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw >= min ? Math.floor(raw) : fallback;
}

export class EventLog {
  readonly dir: string;
  readonly baseName: string;
  readonly maxBytes: number;
  readonly maxFiles: number;
  readonly maxAgeDays: number;
  readonly ringMax: number;

  private ring: LogEvent[] = [];
  private queue: string[] = [];
  private flushing: Promise<void> | null = null;
  private bytes = -1;
  private dirReady = false;
  private sweepTimer: Timer | null = null;

  constructor(opts: EventLogOptions = {}) {
    this.dir = opts.dir ?? process.env.HM_LOG_DIR ?? join(homedir(), ".cache/herdr-mobile/logs");
    this.baseName = opts.file ?? "events";
    this.maxBytes = opts.maxBytes ?? envPositiveInt("HM_LOG_MAX_BYTES", 2 * 1024 * 1024, 1024);
    this.maxFiles = opts.maxFiles ?? envPositiveInt("HM_LOG_MAX_FILES", 3, 1);
    this.maxAgeDays = opts.maxAgeDays ?? envPositiveInt("HM_LOG_MAX_DAYS", 7, 1);
    this.ringMax = opts.ringMax ?? 200;
  }

  private filePath(index = 0): string {
    return join(this.dir, index === 0 ? `${this.baseName}.jsonl` : `${this.baseName}.${index}.jsonl`);
  }

  policy() {
    return {
      dir: this.dir,
      maxBytes: this.maxBytes,
      maxFiles: this.maxFiles,
      maxAgeDays: this.maxAgeDays,
    };
  }

  /** Starts periodic age cleanup (every 6 hours) and runs one cleanup immediately. */
  startCleanup() {
    void this.cleanup();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => void this.cleanup(), 6 * 60 * 60 * 1000);
      if (typeof this.sweepTimer === "object" && "unref" in this.sweepTimer) {
        (this.sweepTimer as { unref(): void }).unref();
      }
    }
  }

  stopCleanup() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  emit(ev: string, fields: Record<string, unknown> = {}) {
    const at = Date.now();
    const entry: LogEvent = { ts: new Date(at).toISOString(), at, ev, ...fields };
    this.ring.push(entry);
    if (this.ring.length > this.ringMax) this.ring.splice(0, this.ring.length - this.ringMax);
    this.queue.push(JSON.stringify(entry) + "\n");
    if (!this.flushing) {
      this.flushing = this.drain().finally(() => {
        this.flushing = null;
        if (this.queue.length) this.flushing = this.drain().finally(() => { this.flushing = null; });
      });
    }
  }

  recent(limit = 60): LogEvent[] {
    return this.ring.slice(-Math.max(1, Math.min(this.ringMax, limit)));
  }

  async flush(): Promise<void> {
    while (this.flushing) await this.flushing;
  }

  private async ensureDir() {
    if (this.dirReady) return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }

  private async drain() {
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.queue.length).join("");
      const byteLen = Buffer.byteLength(batch);
      try {
        await this.ensureDir();
        const active = this.filePath(0);
        if (this.bytes < 0) {
          this.bytes = (await stat(active).catch(() => null))?.size ?? 0;
        }
        if (this.bytes > 0 && this.bytes + byteLen > this.maxBytes) {
          await this.rotate();
        }
        await appendFile(active, batch, { mode: 0o600 });
        this.bytes += byteLen;
      } catch {
        // Logging must never crash or stall request handling.
      }
    }
  }

  private async rotate() {
    // Keep maxFiles total files: index 0 (active) .. maxFiles - 1 (oldest backup).
    const maxBackup = this.maxFiles - 1;
    if (maxBackup <= 0) {
      await rm(this.filePath(0), { force: true }).catch(() => {});
      this.bytes = 0;
      return;
    }
    await rm(this.filePath(maxBackup), { force: true }).catch(() => {});
    for (let i = maxBackup - 1; i >= 1; i--) {
      await rename(this.filePath(i), this.filePath(i + 1)).catch(() => {});
    }
    await rename(this.filePath(0), this.filePath(1)).catch(() => {});
    this.bytes = 0;
  }

  /** Deletes rotated files past maxFiles or older than maxAgeDays. */
  async cleanup(now = Date.now()) {
    try {
      const entries = await readdir(this.dir).catch(() => []);
      const cutoff = now - this.maxAgeDays * DAY_MS;
      const prefix = `${this.baseName}.`;
      for (const name of entries) {
        if (!name.startsWith(prefix) || !name.endsWith(".jsonl")) continue;
        const mid = name.slice(prefix.length, -".jsonl".length);
        const idx = /^\d+$/.test(mid) ? Number(mid) : -1;
        if (idx < 1) continue; // never delete the active events.jsonl during cleanup
        const full = join(this.dir, name);
        if (idx >= this.maxFiles) {
          await rm(full, { force: true }).catch(() => {});
          continue;
        }
        const st = await stat(full).catch(() => null);
        if (st && st.mtimeMs < cutoff) {
          await rm(full, { force: true }).catch(() => {});
        }
      }
    } catch {
      // Ignore cleanup errors.
    }
  }
}
