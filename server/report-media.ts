// Server-side extraction of inline data:video/* base64 URIs into a bounded desktop disk cache
// so iOS Safari / AVPlayer can stream report videos with HTTP 206 Partial Content byte ranges,
// plus HTTP Range helpers and a bounded in-memory cache for prepared HTML reports.
import { mkdir, readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";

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
