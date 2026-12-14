// Server-side extraction of inline data:video/* base64 URIs into a bounded desktop disk cache
// so iOS Safari / AVPlayer can stream report videos with HTTP 206 Partial Content byte ranges,
// plus HTTP Range helpers and a bounded in-memory cache for prepared HTML reports.
import { mkdir, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { basename, extname, join } from "node:path";

const VIDEO_EXT_BY_SUBTYPE: Record<string, string> = {
  mp4: ".mp4",
  webm: ".webm",
  quicktime: ".mov",
  ogg: ".ogv",
};

const IMAGE_EXT_BY_SUBTYPE: Record<string, string> = {
  png: ".png",
  jpeg: ".jpg",
  jpg: ".jpg",
  webp: ".webp",
  gif: ".gif",
  avif: ".avif",
};

const MEDIA_FILE_RE = /^[0-9a-f]{24}\.(?:mp4|webm|mov|ogv|png|jpg|webp|gif|avif)$/;
const MEDIA_DATA_URI_PREFIX_RE = /data:(video|image)\/(mp4|webm|quicktime|ogg|png|jpe?g|webp|gif|avif)(?:;[^;,"'<>)\s]*)*;base64,/gi;

export const DEFAULT_MEDIA_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_INLINE_IMAGE_THRESHOLD_BYTES = 64 * 1024; // 64 KiB base64 (~48 KiB raw)
export const DEFAULT_SHARE_MAX_BYTES = 25 * 1024 * 1024; // 25 MiB iMessage target

export const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);

export function isVideoExtension(ext: string): boolean {
  return VIDEO_EXTENSIONS.has(ext.toLowerCase());
}

export function parseShareMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.HM_SHARE_MAX_BYTES?.trim();
  if (!raw) return DEFAULT_SHARE_MAX_BYTES;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SHARE_MAX_BYTES;
}

export type ByteRangeParse =
  | { readonly kind: "none" }
  | { readonly kind: "range"; readonly start: number; readonly end: number }
  | { readonly kind: "unsatisfiable" };

/** Parse a single HTTP `Range: bytes=...` header against a known total byte size. */
export function parseByteRange(rangeHeader: string | null | undefined, totalSize: number): ByteRangeParse {
  if (!rangeHeader) return { kind: "none" };
  const trimmed = rangeHeader.trim();
  if (!trimmed.toLowerCase().startsWith("bytes=")) return { kind: "none" };
  const spec = trimmed.slice(6).trim();
  // Multi-range requests are ignored per RFC 9110 fallback (or take only valid single range).
  if (!spec || spec.includes(",")) return { kind: "none" };
  if (totalSize <= 0) return { kind: "unsatisfiable" };
  const dash = spec.indexOf("-");
  if (dash < 0) return { kind: "unsatisfiable" };

  const startPart = spec.slice(0, dash).trim();
  const endPart = spec.slice(dash + 1).trim();

  if (!startPart) {
    // Suffix byte range: bytes=-500
    if (!/^\d+$/.test(endPart)) return { kind: "unsatisfiable" };
    const suffix = Number(endPart);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, totalSize - suffix);
    return { kind: "range", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(startPart)) return { kind: "unsatisfiable" };
  const start = Number(startPart);
  if (!Number.isSafeInteger(start) || start >= totalSize) return { kind: "unsatisfiable" };

  if (!endPart) {
    return { kind: "range", start, end: totalSize - 1 };
  }

  if (!/^\d+$/.test(endPart)) return { kind: "unsatisfiable" };
  const parsedEnd = Number(endPart);
  if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) return { kind: "unsatisfiable" };
  return { kind: "range", start, end: Math.min(parsedEnd, totalSize - 1) };
}

/** Serve an in-memory Uint8Array with full HTTP Range (206 / 416 / HEAD / Accept-Ranges) support. */
export function serveBytesWithRange(
  req: Request,
  bytes: Uint8Array<ArrayBuffer>,
  baseHeaders: Record<string, string>,
): Response {
  const total = bytes.byteLength;
  const parsed = parseByteRange(req.headers.get("range"), total);
  const isHead = req.method === "HEAD";

  switch (parsed.kind) {
    case "none":
      return new Response(isHead ? null : bytes, {
        status: 200,
        headers: {
          ...baseHeaders,
          "accept-ranges": "bytes",
          "content-length": String(total),
        },
      });
    case "unsatisfiable":
      return new Response(null, {
        status: 416,
        headers: {
          ...baseHeaders,
          "accept-ranges": "bytes",
          "content-range": `bytes */${total}`,
        },
      });
    case "range": {
      const length = parsed.end - parsed.start + 1;
      const slice = isHead ? null : bytes.subarray(parsed.start, parsed.end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          ...baseHeaders,
          "accept-ranges": "bytes",
          "content-range": `bytes ${parsed.start}-${parsed.end}/${total}`,
          "content-length": String(length),
        },
      });
    }
    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}

/** Serve a file on disk via Bun.file().slice() with exact, duplicate-free HTTP Range (200/206/416/HEAD) headers. */
export function serveFileWithRange(
  req: Request,
  path: string,
  size: number,
  baseHeaders: Record<string, string>,
): Response {
  const parsed = parseByteRange(req.headers.get("range"), size);
  const isHead = req.method === "HEAD";
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseHeaders)) {
    if (k.toLowerCase() !== "accept-ranges") headers[k] = v;
  }

  switch (parsed.kind) {
    case "none":
      return new Response(isHead ? null : Bun.file(path), {
        status: 200,
        headers: {
          ...headers,
          "accept-ranges": "bytes",
          "content-length": String(size),
        },
      });
    case "unsatisfiable":
      return new Response(null, {
        status: 416,
        headers: {
          ...headers,
          "accept-ranges": "bytes",
          "content-range": `bytes */${size}`,
        },
      });
    case "range": {
      const length = parsed.end - parsed.start + 1;
      const body = isHead ? null : Bun.file(path).slice(parsed.start, parsed.end + 1);
      return new Response(body, {
        status: 206,
        headers: {
          ...headers,
          "accept-ranges": "bytes",
          "content-range": `bytes ${parsed.start}-${parsed.end}/${size}`,
          "content-length": String(length),
        },
      });
    }
    default: {
      const _exhaustive: never = parsed;
      return _exhaustive;
    }
  }
}

export async function resolveCachedMedia(cacheDir: string, filename: string): Promise<string | null> {
  if (!MEDIA_FILE_RE.test(filename)) return null;
  const full = join(cacheDir, filename);
  const st = await stat(full).catch(() => null);
  return st?.isFile() ? full : null;
}

export async function pruneMediaCache(cacheDir: string, maxBytes = DEFAULT_MEDIA_CACHE_MAX_BYTES): Promise<void> {
  let entries;
  try {
    entries = await readdir(cacheDir, { withFileTypes: true });
  } catch {
    return;
  }
  const files: { path: string; size: number; mtimeMs: number }[] = [];
  let total = 0;
  for (const ent of entries) {
    if (!ent.isFile() || !MEDIA_FILE_RE.test(ent.name)) continue;
    const full = join(cacheDir, ent.name);
    const st = await stat(full).catch(() => null);
    if (!st) continue;
    files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
    total += st.size;
  }
  if (total <= maxBytes) return;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const f of files) {
    if (total <= maxBytes) break;
    await unlink(f.path).catch(() => {});
    total -= f.size;
  }
}

function findDataUriEnd(html: string, uriStart: number, payloadStart: number): number {
  const quote = uriStart > 0 ? html[uriStart - 1] : "";
  if (quote === '"' || quote === "'") {
    const end = html.indexOf(quote, payloadStart);
    return end >= 0 ? end : html.length;
  }
  for (let i = payloadStart; i < html.length; i++) {
    const ch = html[i]!;
    if (ch === '"' || ch === "'" || ch === ")" || ch === ">" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      return i;
    }
  }
  return html.length;
}

export type ExtractInlineVideosResult = {
  readonly html: string;
  readonly extractedCount: number;
  readonly urls: readonly string[];
};

/**
 * Scan an HTML report linearly (no backtracking over base64 payloads) for inline
 * `data:video/*;base64,...` URIs (always) and large raster `data:image/*;base64,...` URIs
 * (above `imageThresholdBytes`), persist each decoded file atomically to `cacheDir`
 * keyed by SHA-256 content hash, and rewrite the HTML to reference `${urlPrefix}/<hash><ext>`.
 */
export async function extractInlineVideos({
  html,
  cacheDir,
  urlPrefix = "/f/_media",
  maxCacheBytes = DEFAULT_MEDIA_CACHE_MAX_BYTES,
  imageThresholdBytes = DEFAULT_INLINE_IMAGE_THRESHOLD_BYTES,
}: {
  readonly html: string;
  readonly cacheDir: string;
  readonly urlPrefix?: string;
  readonly maxCacheBytes?: number;
  readonly imageThresholdBytes?: number;
}): Promise<ExtractInlineVideosResult> {
  if (
    !html.includes("data:video/")
    && !html.includes("DATA:VIDEO/")
    && !html.includes("data:image/")
    && !html.includes("DATA:IMAGE/")
  ) {
    return { html, extractedCount: 0, urls: [] };
  }

  const re = new RegExp(MEDIA_DATA_URI_PREFIX_RE.source, "gi");
  const parts: string[] = [];
  const urls: string[] = [];
  let cursor = 0;
  let wroteNewFile = false;
  let dirEnsured = false;

  for (let m = re.exec(html); m !== null; m = re.exec(html)) {
    const uriStart = m.index;
    const payloadStart = re.lastIndex;
    const end = findDataUriEnd(html, uriStart, payloadStart);
    const kind = (m[1] ?? "").toLowerCase();
    const subtype = (m[2] ?? "").toLowerCase();
    const ext = kind === "video" ? VIDEO_EXT_BY_SUBTYPE[subtype] : IMAGE_EXT_BY_SUBTYPE[subtype];
    const b64Len = end - payloadStart;
    if (!ext || b64Len <= 0 || (kind === "image" && b64Len < imageThresholdBytes)) {
      re.lastIndex = Math.max(payloadStart, end);
      continue;
    }

    const buf = Buffer.from(html.slice(payloadStart, end), "base64");
    if (!buf.length) {
      re.lastIndex = end;
      continue;
    }

    const hash = new Bun.CryptoHasher("sha256").update(buf).digest("hex").slice(0, 24);
    const filename = `${hash}${ext}`;
    const target = join(cacheDir, filename);

    if (!dirEnsured) {
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      dirEnsured = true;
    }

    const existing = await stat(target).catch(() => null);
    if (existing?.isFile() && existing.size === buf.length) {
      const now = new Date();
      await utimes(target, now, now).catch(() => {});
    } else {
      const tmp = join(cacheDir, `.tmp-${process.pid}-${crypto.randomUUID()}${ext}`);
      await Bun.write(tmp, buf, { mode: 0o600 });
      await rename(tmp, target);
      wroteNewFile = true;
    }

    const url = `${urlPrefix}/${filename}`;
    parts.push(html.slice(cursor, uriStart), url);
    urls.push(url);
    cursor = end;
    re.lastIndex = end;
  }

  if (!urls.length) {
    return { html, extractedCount: 0, urls: [] };
  }

  parts.push(html.slice(cursor));
  if (wroteNewFile) {
    await pruneMediaCache(cacheDir, maxCacheBytes);
  }
  return {
    html: parts.join(""),
    extractedCount: urls.length,
    urls,
  };
}

/** Bounded LRU cache for rewritten HTML reports so large legacy reports decode once. */
export class PreparedHtmlCache {
  private readonly entries = new Map<string, { html: string; bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = 32,
    private readonly maxBytes = 16 * 1024 * 1024,
  ) {}

  get(key: string): string | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    this.entries.set(key, hit);
    return hit.html;
  }

  set(key: string, html: string): void {
    const bytes = Buffer.byteLength(html, "utf8");
    if (bytes > this.maxBytes) return;
    const prev = this.entries.get(key);
    if (prev) {
      this.totalBytes -= prev.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { html, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next().value;
      if (!oldest) break;
      this.entries.delete(oldest[0]);
      this.totalBytes -= oldest[1].bytes;
    }
  }
}

export type ReportVideoItem = {
  readonly url: string;
  readonly share_url: string;
  readonly label: string;
  readonly filename: string;
  readonly size: number | null;
};

export type ShareMp4Result = {
  readonly path: string;
  readonly size: number;
  readonly transcoded: boolean;
};

const inFlightShareTranscodes = new Map<string, Promise<ShareMp4Result>>();

async function probeIosSafeMp4(sourcePath: string, ffprobeBin: string): Promise<boolean> {
  if (!Bun.which(ffprobeBin)) return true;
  const proc = Bun.spawn(
    [ffprobeBin, "-v", "error", "-show_entries", "stream=codec_type,codec_name,pix_fmt", "-of", "json", sourcePath],
    { stdout: "pipe", stderr: "ignore", stdin: "ignore" },
  );
  const timer = setTimeout(() => {
    try { proc.kill("SIGKILL"); } catch {}
  }, 10_000);
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  clearTimeout(timer);
  if (exitCode !== 0) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return false;
  }
  if (!parsed || typeof parsed !== "object") return false;
  const streams = (parsed as { streams?: unknown }).streams;
  if (!Array.isArray(streams) || streams.length === 0) return false;
  let hasH264 = false;
  for (const raw of streams) {
    if (!raw || typeof raw !== "object") continue;
    const s = raw as Record<string, unknown>;
    const type = typeof s.codec_type === "string" ? s.codec_type : "";
    const codec = typeof s.codec_name === "string" ? s.codec_name.toLowerCase() : "";
    const pixFmt = typeof s.pix_fmt === "string" ? s.pix_fmt.toLowerCase() : "";
    if (type === "video") {
      if (codec !== "h264") return false;
      if (pixFmt && pixFmt !== "yuv420p") return false;
      hasH264 = true;
    } else if (type === "audio") {
      if (codec !== "aac" && codec !== "mp3") return false;
    }
  }
  return hasH264;
}

async function transcodeToShareMp4(
  sourcePath: string,
  tmpPath: string,
  maxBytes: number,
  ffmpegBin: string,
): Promise<void> {
  const proc = Bun.spawn(
    [
      ffmpegBin,
      "-y",
      "-v",
      "error",
      "-i",
      sourcePath,
      "-c:v",
      "libx264",
      "-profile:v",
      "high",
      "-level",
      "4.1",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-vf",
      "scale='min(1280,iw)':-2",
      "-crf",
      "24",
      "-preset",
      "veryfast",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
      "-fs",
      String(maxBytes),
      tmpPath,
    ],
    { stdout: "ignore", stderr: "pipe", stdin: "ignore" },
  );
  const timer = setTimeout(() => {
    try { proc.kill("SIGKILL"); } catch {}
  }, 90_000);
  const [stderr, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  clearTimeout(timer);
  if (exitCode !== 0) {
    throw new Error(`ffmpeg share transcode failed (${exitCode}): ${stderr.trim()}`);
  }
}

/**
 * Ensure a local video file is an iMessage-ready MP4 under `maxBytes`:
 * passes through unchanged if already `.mp4`, <= `maxBytes`, and iOS-safe;
 * otherwise transcodes once atomically into `<cacheDir>/share/` with in-flight deduplication.
 */
export async function ensureShareMp4({
  sourcePath,
  cacheDir,
  maxBytes = DEFAULT_SHARE_MAX_BYTES,
  ffmpegBin = "ffmpeg",
  ffprobeBin = "ffprobe",
  probeIosSafe,
  transcode,
}: {
  readonly sourcePath: string;
  readonly cacheDir: string;
  readonly maxBytes?: number;
  readonly ffmpegBin?: string;
  readonly ffprobeBin?: string;
  readonly probeIosSafe?: (path: string) => Promise<boolean>;
  readonly transcode?: (src: string, tmpDst: string, maxBytes: number) => Promise<void>;
}): Promise<ShareMp4Result> {
  const st = await stat(sourcePath);
  const ext = extname(sourcePath).toLowerCase();
  const checkSafe = probeIosSafe ?? ((p: string) => probeIosSafeMp4(p, ffprobeBin));
  if (ext === ".mp4" && st.size <= maxBytes && (await checkSafe(sourcePath))) {
    return { path: sourcePath, size: st.size, transcoded: false };
  }

  const key = new Bun.CryptoHasher("sha256")
    .update(`${sourcePath}:${st.size}:${Math.round(st.mtimeMs)}:${maxBytes}`)
    .digest("hex")
    .slice(0, 24);
  const shareDir = join(cacheDir, "share");
  const target = join(shareDir, `${key}.mp4`);

  const existing = await stat(target).catch(() => null);
  if (existing?.isFile() && existing.size > 0) {
    const now = new Date();
    await utimes(target, now, now).catch(() => {});
    return { path: target, size: existing.size, transcoded: true };
  }

  const pending = inFlightShareTranscodes.get(target);
  if (pending) return pending;

  const work = (async (): Promise<ShareMp4Result> => {
    await mkdir(shareDir, { recursive: true, mode: 0o700 });
    const tmp = join(shareDir, `.tmp-${process.pid}-${crypto.randomUUID()}.mp4`);
    try {
      const runTranscode = transcode ?? ((s, d, cap) => transcodeToShareMp4(s, d, cap, ffmpegBin));
      await runTranscode(sourcePath, tmp, maxBytes);
      await rename(tmp, target);
      const outStat = await stat(target);
      return { path: target, size: outStat.size, transcoded: true };
    } catch (error) {
      await unlink(tmp).catch(() => {});
      throw error;
    }
  })().finally(() => {
    inFlightShareTranscodes.delete(target);
  });

  inFlightShareTranscodes.set(target, work);
  return work;
}

const ATTR_RE = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
const HASH_STEM_RE = /^[0-9a-f]{16,}$/i;

function parseTagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = new RegExp(ATTR_RE.source, "g");
  for (let m = re.exec(tag); m !== null; m = re.exec(tag)) {
    const name = (m[1] ?? "").toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    if (name) attrs[name] = val;
  }
  return attrs;
}

function stripHtmlTags(s: string): string {
  return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

export function appendShareQuery(url: string): string {
  if (/[?&]share=1(?:&|$)/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}share=1`;
}

export function normalizeShareFilename(rawName: string, fallbackIndex: number): string {
  const base = basename(rawName.split("?")[0] ?? "").trim();
  const ext = extname(base);
  const stem = (ext ? base.slice(0, -ext.length) : base).replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  if (!stem || HASH_STEM_RE.test(stem)) {
    return `video-${fallbackIndex}.mp4`;
  }
  return `${stem}.mp4`;
}

function labelFromFilename(rawUrl: string, index: number): string {
  const base = basename(rawUrl.split("?")[0] ?? "");
  const ext = extname(base);
  const stem = decodeURIComponent(ext ? base.slice(0, -ext.length) : base).trim();
  if (!stem || HASH_STEM_RE.test(stem)) return `Video ${index}`;
  const cleaned = stem.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || `Video ${index}`;
}

function resolveReportAssetUrl(rawSrc: string, reportBaseDirUrl: string): string | null {
  const src = rawSrc.trim();
  if (!src || src.startsWith("data:") || src.startsWith("blob:") || src.startsWith("#")) return null;
  if (/^https?:\/\//i.test(src) || src.startsWith("/")) return src;
  const cleanDir = reportBaseDirUrl.endsWith("/") ? reportBaseDirUrl : `${reportBaseDirUrl}/`;
  const parts = `${cleanDir}${src}`.split("/");
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "" && resolved.length === 0) {
      resolved.push("");
      continue;
    }
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (resolved.length > 1) resolved.pop();
      continue;
    }
    resolved.push(part);
  }
  return resolved.join("/") || "/";
}

/** Extract `<video>`/`<source>` entries from prepared report HTML for local fallback mode. */
export function extractReportVideosFromHtml(html: string, reportBaseDirUrl: string): ReportVideoItem[] {
  const out: ReportVideoItem[] = [];
  const seen = new Set<string>();
  const videoRe = /<video\b([^>]*)>([\s\S]*?)<\/video>|<video\b([^>]*)\/?>/gi;
  for (let m = videoRe.exec(html); m !== null; m = videoRe.exec(html)) {
    const openAttrsStr = m[1] ?? m[3] ?? "";
    const innerHtml = m[2] ?? "";
    const attrs = parseTagAttrs(openAttrsStr);
    let rawSrc = attrs.src ?? "";
    if (!rawSrc && innerHtml) {
      const srcRe = /<source\b([^>]*)>/gi;
      for (let sm = srcRe.exec(innerHtml); sm !== null; sm = srcRe.exec(innerHtml)) {
        const sAttrs = parseTagAttrs(sm[1] ?? "");
        if (sAttrs.src) {
          rawSrc = sAttrs.src;
          break;
        }
      }
    }
    const url = resolveReportAssetUrl(rawSrc, reportBaseDirUrl);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const index = out.length + 1;
    let label = (attrs["aria-label"] ?? attrs.title ?? attrs["data-label"] ?? "").trim();
    if (!label) {
      const after = html.slice(videoRe.lastIndex, videoRe.lastIndex + 300);
      const figMatch = after.match(/^\s*<figcaption\b[^>]*>([\s\S]*?)<\/figcaption>/i);
      if (figMatch) label = stripHtmlTags(figMatch[1] ?? "");
    }
    if (!label) label = labelFromFilename(url, index);
    const filename = normalizeShareFilename(label !== `Video ${index}` ? label : url, index);
    out.push({
      url,
      share_url: appendShareQuery(url),
      label,
      filename,
      size: null,
    });
  }
  return out;
}
