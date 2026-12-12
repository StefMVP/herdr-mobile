// Ports & Adapters for report discovery and file serving.
// Default adapter scans local HM_REPORT_ROOTS; optional HTTP adapter delegates to Folio
// when HM_FOLIO_URL is set and reachable, falling back to local scanning if unreachable.
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { ReportIndex, pickMain, resolveUnder, rootsFromEnv, type FileEntry, type Group, type Root } from "./reports.ts";

export type ReportSource = "local" | "folio";

export type ReportFileResult =
  | { kind: "redirect"; location: string }
  | { kind: "not_found"; message?: string }
  | { kind: "content"; bytes: Uint8Array<ArrayBuffer>; ext: string; name: string; etag: string; cacheKey: string }
  | { kind: "file"; path: string; size: number; mtimeMs: number; ext: string; name: string; etag: string; cacheKey: string };

export interface ReportProvider {
  readonly source: ReportSource;
  readonly roots: Root[];
  readonly groups: Group[];
  readonly scannedAt: number;
  readonly scanMs: number;
  rootById(id: string): Root | undefined;
  refresh(): Promise<void>;
  groupDetail(key: string): Promise<Group | null>;
  readFile(rootId: string, rel: string, requestPath: string): Promise<ReportFileResult>;
}

const INDEX_CANDIDATES = ["index.html", "report.html", "README.md", "report.md"] as const;

export class LocalReportProvider implements ReportProvider {
  readonly source: ReportSource = "local";
  readonly index: ReportIndex;

  constructor(roots: Root[]) {
    this.index = new ReportIndex(roots);
  }

  get roots(): Root[] { return this.index.roots; }
  get groups(): Group[] { return this.index.groups; }
  get scannedAt(): number { return this.index.scannedAt; }
  get scanMs(): number { return this.index.scanMs; }

  rootById(id: string): Root | undefined {
    return this.index.rootById(id);
  }

  refresh(): Promise<void> {
    return this.index.refresh();
  }

  groupDetail(key: string): Promise<Group | null> {
    return this.index.groupDetail(key);
  }

  async readFile(rootId: string, rel: string, requestPath: string): Promise<ReportFileResult> {
    const root = this.index.rootById(rootId);
    if (!root) return { kind: "not_found", message: "no such root" };
    const full = await resolveUnder(root, rel);
    if (!full) return { kind: "not_found", message: "not found" };
    const st = await stat(full).catch(() => null);
    if (!st) return { kind: "not_found", message: "not found" };
    if (st.isDirectory()) {
      for (const name of INDEX_CANDIDATES) {
        if (await Bun.file(join(full, name)).exists()) {
          return { kind: "redirect", location: `${requestPath.replace(/\/$/, "")}/${name}` };
        }
      }
      return { kind: "not_found", message: "folder" };
    }
    const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
    return {
      kind: "file",
      path: full,
      size: st.size,
      mtimeMs: st.mtimeMs,
      ext: extname(full).toLowerCase(),
      name: basename(full),
      etag,
      cacheKey: `${full}:${st.mtimeMs}`,
    };
  }
}

type FolioReportItem = {
  id: string;
  title: string;
  rel_path: string;
  root_label: string;
  mtime: number;
  size: number;
};

function isFolioReportItem(value: unknown): value is FolioReportItem {
  if (!value || typeof value !== "object") return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.id === "string" && o.id.length > 0 &&
    typeof o.title === "string" &&
    typeof o.rel_path === "string" && o.rel_path.length > 0 &&
    typeof o.root_label === "string" && o.root_label.length > 0 &&
    typeof o.mtime === "number" && Number.isFinite(o.mtime) &&
    typeof o.size === "number" && Number.isFinite(o.size)
  );
}

export function parseFolioReports(raw: unknown): FolioReportItem[] | null {
  if (!raw || typeof raw !== "object") return null;
  const list = (raw as Record<string, unknown>).reports;
  if (!Array.isArray(list)) return null;
  const out: FolioReportItem[] = [];
  for (const item of list) {
    if (isFolioReportItem(item)) out.push(item);
  }
  return out;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

type FolioMeta = { id: string; mtimeMs: number; size: number };

export class FolioReportProvider implements ReportProvider {
  readonly source: ReportSource = "folio";
  roots: Root[] = [];
  groups: Group[] = [];
  scannedAt = 0;
  scanMs = 0;

  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly fileMeta = new Map<string, FolioMeta>();
  private refreshing: Promise<void> | null = null;

  constructor({
    baseUrl,
    fetchImpl = (input, init) => fetch(input, init),
    timeoutMs = 5000,
  }: {
    baseUrl: string;
    fetchImpl?: FetchLike;
    timeoutMs?: number;
  }) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  rootById(id: string): Root | undefined {
    return this.roots.find((r) => r.id === id);
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.fetchIndex().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  private async fetchIndex(): Promise<void> {
    const t0 = performance.now();
    const res = await this.fetchImpl(`${this.baseUrl}/api/reports`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Folio /api/reports returned ${res.status}`);
    const parsed = parseFolioReports(await res.json());
    if (!parsed) throw new Error("Folio /api/reports returned an unexpected payload");

    const labels = [...new Set(parsed.map((item) => item.root_label))].sort();
    const rootByLabel = new Map<string, Root>();
    const roots: Root[] = labels.map((label, idx) => {
      const root: Root = { id: `f${idx}`, label, path: "" };
      rootByLabel.set(label, root);
      return root;
    });

    const groups = new Map<string, Group>();
    const nextMeta = new Map<string, FolioMeta>();

    for (const item of parsed) {
      const root = rootByLabel.get(item.root_label);
      if (!root) continue;
      const rel = item.rel_path.replace(/^\/+/, "");
      const mtimeMs = Math.round(item.mtime * 1000);
      const first = rel.includes("/") ? rel.slice(0, rel.indexOf("/")) : "";
      const key = `${root.id}:${first || rel}`;
      let group = groups.get(key);
      if (!group) {
        group = { key, root: root.id, dir: first, name: first || rel, mtime: 0, main: null, docs: [], images: [], imageCount: 0 };
        groups.set(key, group);
      }
      const entry: FileEntry = {
        p: rel,
        kind: "html",
        size: item.size,
        mtime: mtimeMs,
        title: item.title || undefined,
      };
      group.mtime = Math.max(group.mtime, mtimeMs);
      group.docs.push(entry);
      nextMeta.set(`${root.id}:${rel}`, { id: item.id, mtimeMs, size: item.size });
    }

    const list = [...groups.values()];
    for (const group of list) {
      group.docs.sort((a, b) => b.mtime - a.mtime);
      group.main = pickMain(group.docs);
      if (group.main?.title && group.dir === "") group.name = group.main.title;
    }
    list.sort((a, b) => b.mtime - a.mtime);

    this.roots = roots;
    this.groups = list;
    this.fileMeta.clear();
    for (const [k, v] of nextMeta) this.fileMeta.set(k, v);
    this.scannedAt = Date.now();
    this.scanMs = Math.round(performance.now() - t0);
  }

  async groupDetail(key: string): Promise<Group | null> {
    return this.groups.find((g) => g.key === key) ?? null;
  }

  async readFile(rootId: string, rel: string, _requestPath: string): Promise<ReportFileResult> {
    const cleanRel = rel.replace(/^\/+/, "");
    const meta = this.fileMeta.get(`${rootId}:${cleanRel}`);
    if (!meta) return { kind: "not_found", message: "not found" };
    const res = await this.fetchImpl(`${this.baseUrl}/api/reports/${encodeURIComponent(meta.id)}/raw`, {
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) return { kind: "not_found", message: "not found" };
    const bytes = new Uint8Array(await res.arrayBuffer());
    const ext = extname(cleanRel).toLowerCase() || ".html";
    return {
      kind: "content",
      bytes,
      ext,
      name: basename(cleanRel),
      etag: `"f-${meta.id}-${meta.mtimeMs.toString(36)}"`,
      cacheKey: `folio:${meta.id}:${meta.mtimeMs}`,
    };
  }
}

type FallbackReportPhase =
  | { kind: "primary"; provider: ReportProvider }
  | { kind: "fallback"; provider: ReportProvider; notified: boolean };

export class FallbackReportProvider implements ReportProvider {
  private phase: FallbackReportPhase;
  private refreshing: Promise<void> | null = null;
  private readonly onFallback?: (error: unknown) => void;

  constructor(
    private readonly primary: ReportProvider,
    private readonly fallback: ReportProvider,
    onFallback?: (error: unknown) => void,
  ) {
    this.phase = { kind: "fallback", provider: fallback, notified: false };
    this.onFallback = onFallback;
  }

  private get active(): ReportProvider { return this.phase.provider; }

  get source(): ReportSource { return this.active.source; }
  get roots(): Root[] { return this.active.roots; }
  get groups(): Group[] { return this.active.groups; }
  get scannedAt(): number { return this.active.scannedAt; }
  get scanMs(): number { return this.active.scanMs; }

  rootById(id: string): Root | undefined {
    return this.active.rootById(id);
  }

  refresh(): Promise<void> {
    if (!this.refreshing) {
      this.refreshing = this.doRefresh().finally(() => { this.refreshing = null; });
    }
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    try {
      await this.primary.refresh();
      this.phase = { kind: "primary", provider: this.primary };
    } catch (error) {
      const alreadyNotified = this.phase.kind === "fallback" && this.phase.notified;
      if (!alreadyNotified) {
        this.onFallback?.(error);
      }
      await this.fallback.refresh();
      this.phase = { kind: "fallback", provider: this.fallback, notified: true };
    }
  }

  groupDetail(key: string): Promise<Group | null> {
    return this.active.groupDetail(key);
  }

  async readFile(rootId: string, rel: string, requestPath: string): Promise<ReportFileResult> {
    if (this.phase.kind === "primary") {
      try {
        return await this.primary.readFile(rootId, rel, requestPath);
      } catch (error) {
        this.phase = { kind: "fallback", provider: this.fallback, notified: true };
        this.onFallback?.(error);
        return { kind: "not_found", message: "report backend unreachable" };
      }
    }
    return this.fallback.readFile(rootId, rel, requestPath);
  }
}

export function folioUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.HM_FOLIO_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return raw.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function createReportProvider({
  env = process.env,
  fetchImpl,
  timeoutMs,
  onFallback,
}: {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  onFallback?: (error: unknown) => void;
} = {}): ReportProvider {
  const local = new LocalReportProvider(rootsFromEnv(env));
  const folioUrl = folioUrlFromEnv(env);
  if (!folioUrl) return local;
  const folio = new FolioReportProvider({ baseUrl: folioUrl, fetchImpl, timeoutMs });
  return new FallbackReportProvider(folio, local, onFallback);
}
