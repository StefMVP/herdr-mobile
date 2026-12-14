import { Core, DATA, FOCUS } from "./core.ts";
import { authConfig, check, sameOriginWrite } from "./auth.ts";
import { resolveUnder, type Group } from "./reports.ts";
import { createReportProvider, type ReportFileResult } from "./report-provider.ts";
import {
  PreparedHtmlCache,
  appendShareQuery,
  ensureShareMp4,
  extractInlineVideos,
  extractReportVideosFromHtml,
  isVideoExtension,
  normalizeShareFilename,
  parseShareMaxBytes,
  resolveCachedMedia,
  serveBytesWithRange,
  serveFileWithRange,
  type ReportVideoItem,
} from "./report-media.ts";
import { renderMarkdownPage, prepareHtml } from "./render.ts";
import { slimState } from "./state.ts";
import { activityScreens, screenTarget } from "./activity.ts";
import { SCREEN_INTERVAL } from "../shared/activity.js";
import { encodeMuxFrame, decodeMuxFrame } from "../shared/mux.ts";
import {
  parseDefaultNotifications,
  parseDefaultTerminalView,
  parseInboxReportsLimit,
} from "../shared/notifications.ts";
import { BgStreamBuffer } from "./bg-buffer.ts";
import { TerminalReadCoordinator, type CoreReadPayload } from "./read-cache.ts";
import { createBotProvider } from "./bots.ts";
import { createAgentCatalogProvider } from "./agent-catalog.ts";
import { lastSaid } from "./peek.ts";
import { closeTerminal, closeSpace, renameSpace, newSpace, folders, dictate, dictationRequest, appDo } from "./app.ts";
import { createIntakeRunner, handleIntakeRequest } from "./intake.ts";
import { EventLog } from "./log.ts";
import { join, extname, basename } from "node:path";
import { mkdir, stat } from "node:fs/promises";
import { homedir } from "node:os";

// Optional (HM_HOME_FILES=1): open files in the home folder that agents print as paths.
// Not indexed. Hidden files and folders stay closed.
const HOME = { id: "h", label: "home", path: homedir() };
const HOME_FILES = process.env.HM_HOME_FILES === "1";
// URL prefixes that agents print for files in the home folder (for example a local file server).
const LINK_PREFIXES = (process.env.HM_LINK_PREFIXES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// Optional tools: the Herdr app (new and close space) and Hex with ffmpeg (dictation).
const HERDR_BOT = process.env.HM_HERDR_BOT ?? "herdr-bot";
const { mode: DEFAULT_NOTIFICATIONS, warning: defaultNotificationsWarning } = parseDefaultNotifications(process.env);
if (defaultNotificationsWarning) {
  console.warn(JSON.stringify({ event: "config.default_notifications_invalid", reason: defaultNotificationsWarning }));
}
const { mode: DEFAULT_TERMINAL_VIEW, warning: defaultTerminalViewWarning } = parseDefaultTerminalView(process.env);
if (defaultTerminalViewWarning) {
  console.warn(JSON.stringify({ event: "config.default_terminal_view_invalid", reason: defaultTerminalViewWarning }));
}
const { limit: INBOX_REPORTS_LIMIT, warning: inboxReportsLimitWarning } = parseInboxReportsLimit(process.env);
if (inboxReportsLimitWarning) {
  console.warn(JSON.stringify({ event: "config.inbox_reports_limit_invalid", reason: inboxReportsLimitWarning }));
}
const FEATURES = {
  app: !!Bun.which(process.env.HM_APP ?? "herdr-app"),
  dictate: !!Bun.which(process.env.HM_HEX ?? "hex") && !!Bun.which("ffmpeg"),
  botRead: !!Bun.which(HERDR_BOT),
  intake: !!Bun.which(process.env.HM_FLEET ?? "fleet"),
};
const intakeRunner = createIntakeRunner();

const PORT = Number(process.env.HM_PORT ?? 7791);
const DIST = join(import.meta.dir, "../web/dist");
const cfg = authConfig();
if (!cfg.logins.size || !cfg.devices.size) {
  console.error("Set HM_ALLOWED_LOGINS and HM_ALLOWED_DEVICES (comma-separated Tailscale logins and device names).");
  process.exit(1);
}
const core = new Core(process.env.HM_HC ?? "hc");
const readCoord = new TerminalReadCoordinator();
const reports = createReportProvider({
  onFallback: (error) => {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(JSON.stringify({ event: "reports.folio_fallback", reason: msg }));
  },
});
const agentCatalog = createAgentCatalogProvider({
  onFallback: (reason) => {
    console.warn(JSON.stringify({ event: "agents.fleet_fallback", reason }));
  },
});
const botProvider = createBotProvider({
  onFallback: (reason) => {
    console.warn(JSON.stringify({ event: "bots.fleet_fallback", reason }));
  },
});
const obs = new EventLog();
const startedAt = Date.now();
let nextConnId = 1;
obs.startCleanup();
core.run();
reports.refresh();
setInterval(() => reports.refresh(), 120_000);
void agentCatalog.refresh();
setInterval(() => { void agentCatalog.refresh(); }, 120_000);

// ---- live state to browsers (multiplexed WebSocket) ----
const muxClients = new Set<Bun.ServerWebSocket<MuxWsData>>();
const peekCache = new Map<string, string>();
let stateJson = "";
let stateDigest = "";
let pushTimer: Timer | null = null;
let lastPushAt = 0;

function flushPush() {
  pushTimer = null;
  lastPushAt = Date.now();
  const s = slimState(core, peekCache, botProvider.list());
  const digest = JSON.stringify({ ...s, at: 0 });
  if (digest === stateDigest && stateJson) return;
  stateDigest = digest;
  stateJson = JSON.stringify(s);
  if (muxClients.size) {
    const msg = `{"t":"state","data":${stateJson}}`;
    for (const ws of muxClients) { try { ws.sendText(msg); } catch {} }
  }
}

function schedulePush() {
  if (pushTimer) return;
  const elapsed = Date.now() - lastPushAt;
  if (elapsed >= 40) {
    // Leading-edge push: 0 ms delay for single user actions, 40 ms coalesce for bursts.
    queueMicrotask(() => { if (!pushTimer) flushPush(); });
    return;
  }
  pushTimer = setTimeout(flushPush, 40 - elapsed);
}

function pollAgentScreens() {
  if (!core.up) return;
  const liveAddrs = new Set(core.terminals.keys());
  for (const a of peekCache.keys()) if (!liveAddrs.has(a)) peekCache.delete(a);
  void activityScreens.poll([...core.terminals.values()].map(screenTarget),
    async (address) => {
      const r = await core.call("terminal.read", { terminal: address, lines: 0 }, 5000);
      if (r && typeof r === "object" && typeof (r as { text?: unknown }).text === "string") {
        const said = lastSaid((r as { text: string }).text);
        if (said && peekCache.get(address) !== said) {
          peekCache.set(address, said);
          schedulePush();
        }
      }
      return r;
    }, schedulePush);
}
core.onChange(what => {
  if (what === "up") {
    obs.emit("core.state", { up: core.up, terminals: core.terminals.size });
    activityScreens.reset();
    pollAgentScreens();
    if (core.up) void selfTest();
  }
  schedulePush();
});
// After each (re)connect, prove terminal streams work; `scripts/smoke.ts` and deploy read the result.
let lastHeal = 0;
async function selfTest() {
  const limit = new Promise<never>((_, no) => setTimeout(() => no(new Error("self-test did not finish in 10 s")), 10_000));
  const r = await Promise.race([core.streamSelfTest(), limit]).catch((e) => ({ ok: false, ms: 10_000, why: (e as Error).message }));
  obs.emit("core.selftest", r);
  if (!r.ok && Date.now() - lastHeal > 60_000) { lastHeal = Date.now(); core.reconnect(); }
}
setInterval(pollAgentScreens, SCREEN_INTERVAL);
void botProvider.refresh().then((changed) => { if (changed) schedulePush(); });
setInterval(() => {
  void botProvider.refresh().then((changed) => { if (changed) schedulePush(); });
}, 3000);
setInterval(() => {
  for (const ws of muxClients) {
    if (ws.data.pings - ws.data.pongs >= 3) {
      try { ws.close(1001, "ping timeout"); } catch {}
      continue;
    }
    try {
      ws.sendText('{"t":"ping"}');
      ws.data.pings++;
    } catch {}
  }
}, 20_000);

// ---- small gzip cache for text bodies ----
const gz = new Map<string, Uint8Array<ArrayBuffer>>();
let gzBytes = 0;
function gzipCached(key: string, body: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const hit = gz.get(key);
  if (hit) return hit;
  const z = Bun.gzipSync(body, { level: 6 });
  gz.set(key, z); gzBytes += z.length;
  while (gzBytes > 64 << 20) { const [k, v] = gz.entries().next().value!; gz.delete(k); gzBytes -= v.length; }
  return z;
}
const TEXT = /^(text\/|application\/(json|javascript|manifest\+json)|image\/svg)/;
function send(req: Request, body: Uint8Array<ArrayBuffer> | string, type: string, headers: Record<string, string> = {}, cacheKey?: string) {
  const bytes: Uint8Array<ArrayBuffer> = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const h: Record<string, string> = { "content-type": type, "x-content-type-options": "nosniff", ...headers };
  if (bytes.length > 1024 && TEXT.test(type) && (req.headers.get("accept-encoding") ?? "").includes("gzip")) {
    h["content-encoding"] = "gzip"; h["vary"] = "accept-encoding";
    return new Response(cacheKey ? gzipCached(cacheKey, bytes) : Bun.gzipSync(bytes), { headers: h });
  }
  return new Response(bytes, { headers: h });
}
const json = (req: Request, v: unknown, status = 200) => status === 200 ? send(req, JSON.stringify(v), "application/json", { "cache-control": "no-store" }) : Response.json(v, { status });

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8", ".md": "text/markdown; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript",
  ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".webp": "image/webp", ".avif": "image/avif", ".pdf": "application/pdf", ".txt": "text/plain; charset=utf-8", ".log": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json", ".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime", ".ogv": "video/ogg",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".woff2": "font/woff2", ".csv": "text/plain; charset=utf-8",
};
// Reports run as an opaque origin: their scripts work, but they cannot read our API or reach the terminal socket.
const REPORT_CSP = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";
const MEDIA_CACHE_DIR = process.env.HM_MEDIA_CACHE_DIR ?? join(homedir(), ".cache/herdr-mobile/report-media");
const SHARE_MAX_BYTES = parseShareMaxBytes(process.env);
const preparedHtmlCache = new PreparedHtmlCache();

function isPassiveMediaType(contentType: string): boolean {
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime.startsWith("video/") || mime.startsWith("audio/") || (mime.startsWith("image/") && mime !== "image/svg+xml");
}

const DEV = process.env.HM_DEV === "1";
const distMem = new Map<string, { raw: Uint8Array<ArrayBuffer>; gz: Uint8Array<ArrayBuffer> | null; type: string; cache: string }>();

async function serveDist(req: Request, path: string) {
  let entry = DEV ? undefined : distMem.get(path);
  if (!entry) {
    const file = Bun.file(join(DIST, path));
    if (!(await file.exists())) return null;
    const type = MIME[extname(path)] ?? "application/octet-stream";
    const immutable = /\/chunk-|\.[0-9a-z]{8}\.(js|css)$/.test(path);
    const cache = immutable ? "public, max-age=31536000, immutable" : "no-cache";
    const raw = new Uint8Array(await file.arrayBuffer());
    const gz = raw.length > 1024 && TEXT.test(type) ? Bun.gzipSync(raw, { level: 6 }) : null;
    entry = { raw, gz, type, cache };
    if (!DEV) distMem.set(path, entry);
  }
  const h: Record<string, string> = { "content-type": entry.type, "x-content-type-options": "nosniff", "cache-control": entry.cache };
  if (entry.gz && (req.headers.get("accept-encoding") ?? "").includes("gzip")) {
    h["content-encoding"] = "gzip"; h["vary"] = "accept-encoding";
    return new Response(entry.gz, { headers: h });
  }
  return new Response(entry.raw, { headers: h });
}

async function serveHomeFile(req: Request, url: URL, rel: string) {
  if (!HOME_FILES) return new Response("no such root", { status: 404 });
  if (rel.split("/").some((part) => part.startsWith("."))) return new Response("hidden", { status: 403 });
  const full = await resolveUnder(HOME, rel);
  if (!full) return new Response("not found", { status: 404 });
  const st = await stat(full).catch(() => null);
  if (!st) return new Response("not found", { status: 404 });
  if (st.isDirectory()) {
    for (const n of ["index.html", "report.html", "README.md", "report.md"]) {
      if (await Bun.file(join(full, n)).exists()) return Response.redirect(`${url.pathname.replace(/\/$/, "")}/${n}`, 302);
    }
    return new Response("folder", { status: 404 });
  }
  const etag = `"${st.size.toString(36)}-${Math.round(st.mtimeMs).toString(36)}"`;
  return respondReportContent(req, url, {
    kind: "file",
    path: full,
    size: st.size,
    mtimeMs: st.mtimeMs,
    ext: extname(full).toLowerCase(),
    name: basename(full),
    etag,
    cacheKey: `${full}:${st.mtimeMs}`,
  });
}

async function serveCachedMediaFile(req: Request, rel: string, share = false): Promise<Response> {
  const full = await resolveCachedMedia(MEDIA_CACHE_DIR, rel);
  if (!full) return new Response("not found", { status: 404 });
  const st = await stat(full).catch(() => null);
  if (!st?.isFile()) return new Response("not found", { status: 404 });
  const ext = extname(full).toLowerCase();
  if (share && isVideoExtension(ext)) {
    try {
      const shared = await ensureShareMp4({ sourcePath: full, cacheDir: MEDIA_CACHE_DIR, maxBytes: SHARE_MAX_BYTES });
      return serveFileWithRange(req, shared.path, shared.size, {
        "content-type": "video/mp4",
        "cache-control": "private, max-age=86400, immutable",
        "x-content-type-options": "nosniff",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return new Response(`share transcode failed: ${msg}`, { status: 500 });
    }
  }
  const type = MIME[ext] ?? "application/octet-stream";
  return serveFileWithRange(req, full, st.size, {
    "content-type": type,
    "cache-control": "private, max-age=86400, immutable",
    "x-content-type-options": "nosniff",
  });
}

async function respondReportContent(req: Request, url: URL, result: ReportFileResult): Promise<Response> {
  if (result.kind === "not_found") return new Response(result.message ?? "not found", { status: 404 });
  if (result.kind === "redirect") return Response.redirect(result.location, 302);
  if (result.kind === "not_modified") return new Response(null, { status: 304, headers: { etag: result.etag } });
  if (result.kind === "prepared_hit") {
    const cached = preparedHtmlCache.get(result.cacheKey);
    if (cached !== undefined) {
      const base = { etag: result.etag, "cache-control": "private, no-cache", "content-security-policy": REPORT_CSP };
      return send(req, cached, "text/html; charset=utf-8", base, `html:${result.cacheKey}`);
    }
    return new Response("not found", { status: 404 });
  }
  if (result.kind === "stream") {
    const upstream = result.response;
    const headers = new Headers({ "x-content-type-options": "nosniff" });
    for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "cache-control", "last-modified", "content-disposition"]) {
      const value = upstream.headers.get(key);
      if (value) headers.set(key, value);
    }
    const contentType = headers.get("content-type") ?? "application/octet-stream";
    if (!isPassiveMediaType(contentType)) {
      headers.set("content-security-policy", REPORT_CSP);
    }
    return new Response(req.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
  }
  if (req.headers.get("if-none-match") === result.etag) return new Response(null, { status: 304, headers: { etag: result.etag } });
  const base = { etag: result.etag, "cache-control": "private, no-cache", "content-security-policy": REPORT_CSP };
  const readText = async () => result.kind === "content" ? new TextDecoder().decode(result.bytes) : await Bun.file(result.path).text();
  if ((result.ext === ".md" || result.ext === ".markdown") && !url.searchParams.has("raw")) {
    const theme = url.searchParams.get("theme") === "dark" ? "dark" : "light";
    const html = renderMarkdownPage(await readText(), result.name, theme);
    return send(req, html, "text/html; charset=utf-8", base, `md:${theme}:${result.cacheKey}`);
  }
  if ((result.ext === ".html" || result.ext === ".htm") && !url.searchParams.has("raw")) {
    let prepared = preparedHtmlCache.get(result.cacheKey);
    if (prepared === undefined) {
      const extracted = await extractInlineVideos({ html: await readText(), cacheDir: MEDIA_CACHE_DIR });
      prepared = prepareHtml(extracted.html, HOME_FILES ? HOME.path : "");
      preparedHtmlCache.set(result.cacheKey, prepared);
    }
    return send(req, prepared, "text/html; charset=utf-8", base, `html:${result.cacheKey}`);
  }
  const type = MIME[result.ext] ?? "application/octet-stream";
  const binaryHeaders: Record<string, string> = isPassiveMediaType(type)
    ? { etag: result.etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff", "content-type": type }
    : { ...base, "x-content-type-options": "nosniff", "content-type": type };
  if (result.kind === "content") {
    if (TEXT.test(type) && result.bytes.length < 16 << 20) return send(req, result.bytes, type, base, `raw:${result.cacheKey}`);
    return serveBytesWithRange(req, result.bytes, binaryHeaders);
  }
  if (url.searchParams.get("share") === "1" && isVideoExtension(result.ext)) {
    try {
      const shared = await ensureShareMp4({ sourcePath: result.path, cacheDir: MEDIA_CACHE_DIR, maxBytes: SHARE_MAX_BYTES });
      return serveFileWithRange(req, shared.path, shared.size, {
        ...binaryHeaders,
        "content-type": "video/mp4",
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return new Response(`share transcode failed: ${msg}`, { status: 500 });
    }
  }
  if (TEXT.test(type) && result.size < 16 << 20) return send(req, new Uint8Array(await Bun.file(result.path).arrayBuffer()), type, base, `raw:${result.cacheKey}`);
  return serveFileWithRange(req, result.path, result.size, binaryHeaders);
}

async function serveReportFile(req: Request, url: URL, rootId: string, rel: string) {
  const share = url.searchParams.get("share") === "1";
  if (rootId === "_media") return serveCachedMediaFile(req, rel, share);
  if (rootId === "h") return serveHomeFile(req, url, rel);
  const rawRequested = url.searchParams.has("raw");
  return respondReportContent(
    req,
    url,
    await reports.readFile(rootId, rel, url.pathname, {
      range: req.headers.get("range"),
      method: req.method,
      ifNoneMatch: req.headers.get("if-none-match"),
      hasPreparedHtml: rawRequested ? undefined : (cacheKey) => preparedHtmlCache.get(cacheKey) !== undefined,
      share,
    }),
  );
}

async function resolveLocalVideoSize(assetUrl: string): Promise<number | null> {
  const pathOnly = assetUrl.split("?")[0] ?? "";
  if (pathOnly.startsWith("/f/_media/")) {
    const file = decodeURIComponent(pathOnly.slice("/f/_media/".length));
    const full = await resolveCachedMedia(MEDIA_CACHE_DIR, file);
    if (!full) return null;
    const st = await stat(full).catch(() => null);
    return st?.isFile() ? st.size : null;
  }
  if (pathOnly.startsWith("/f/")) {
    const [, , rootId, ...rest] = pathOnly.split("/");
    if (!rootId || !rest.length) return null;
    const rel = decodeURIComponent(rest.join("/"));
    const root = rootId === "h" ? (HOME_FILES ? HOME : undefined) : reports.rootById(rootId);
    if (!root || !root.path) return null;
    const full = await resolveUnder(root, rel);
    if (!full) return null;
    const st = await stat(full).catch(() => null);
    return st?.isFile() ? st.size : null;
  }
  return null;
}

async function listReportVideos(rootId: string, rel: string): Promise<ReportVideoItem[]> {
  if (!rootId || !rel) return [];
  if (!reports.scannedAt) await reports.refresh();
  const cleanRel = rel.replace(/^\/+/, "");
  const ext = extname(cleanRel).toLowerCase();
  const encodedRel = cleanRel.split("/").map(encodeURIComponent).join("/");
  if (isVideoExtension(ext)) {
    const url = `/f/${encodeURIComponent(rootId)}/${encodedRel}`;
    const size = await resolveLocalVideoSize(url);
    const label = basename(cleanRel, ext).replace(/[-_]+/g, " ").trim() || "Video";
    return [{
      url,
      share_url: appendShareQuery(url),
      label,
      filename: normalizeShareFilename(cleanRel, 1),
      size,
    }];
  }

  const fromProvider = await reports.listVideos(rootId, cleanRel);
  if (fromProvider !== null) return fromProvider;

  // Fallback: read prepared HTML locally (or from Folio raw) and extract <video>/<source> elements.
  let prepared: string | undefined;
  if (rootId === "h") {
    if (!HOME_FILES || cleanRel.split("/").some((part) => part.startsWith("."))) return [];
    const full = await resolveUnder(HOME, cleanRel);
    if (!full) return [];
    const st = await stat(full).catch(() => null);
    if (!st?.isFile()) return [];
    const cacheKey = `${full}:${st.mtimeMs}`;
    prepared = preparedHtmlCache.get(cacheKey);
    if (prepared === undefined) {
      const extracted = await extractInlineVideos({ html: await Bun.file(full).text(), cacheDir: MEDIA_CACHE_DIR });
      prepared = prepareHtml(extracted.html, HOME.path);
      preparedHtmlCache.set(cacheKey, prepared);
    }
  } else {
    const result = await reports.readFile(rootId, cleanRel, `/f/${encodeURIComponent(rootId)}/${encodedRel}`, {
      hasPreparedHtml: (cacheKey) => preparedHtmlCache.get(cacheKey) !== undefined,
    });
    if (result.kind === "prepared_hit") {
      prepared = preparedHtmlCache.get(result.cacheKey);
    } else if (result.kind === "content" || result.kind === "file") {
      if (result.ext !== ".html" && result.ext !== ".htm") return [];
      prepared = preparedHtmlCache.get(result.cacheKey);
      if (prepared === undefined) {
        const htmlText = result.kind === "content" ? new TextDecoder().decode(result.bytes) : await Bun.file(result.path).text();
        const extracted = await extractInlineVideos({ html: htmlText, cacheDir: MEDIA_CACHE_DIR });
        prepared = prepareHtml(extracted.html, HOME_FILES ? HOME.path : "");
        preparedHtmlCache.set(result.cacheKey, prepared);
      }
    }
  }
  if (!prepared) return [];

  const dirPrefix = cleanRel.includes("/") ? cleanRel.slice(0, cleanRel.lastIndexOf("/") + 1) : "";
  const encodedDir = dirPrefix ? `${dirPrefix.split("/").filter(Boolean).map(encodeURIComponent).join("/")}/` : "";
  const baseDirUrl = `/f/${encodeURIComponent(rootId)}/${encodedDir}`;
  const items = extractReportVideosFromHtml(prepared, baseDirUrl);
  return Promise.all(
    items.map(async (item) => {
      const size = item.size ?? (await resolveLocalVideoSize(item.url));
      return { ...item, size };
    }),
  );
}

function slimGroup(g: Group) {
  const r = reports.rootById(g.root)!;
  return { k: g.key, n: g.name, r: r.label, m: g.mtime, main: g.main && { p: g.main.p, k: g.main.kind, t: g.main.title }, d: g.docs.length, i: g.imageCount };
}

let reportsCache: { key: string; etag: string; raw: Uint8Array<ArrayBuffer>; gz: Uint8Array<ArrayBuffer> } | null = null;
function getReportsPayload() {
  const key = `${reports.source}:${reports.scannedAt}:${reports.groups.length}`;
  if (reportsCache && reportsCache.key === key) return reportsCache;
  const body = JSON.stringify({
    source: reports.source,
    scannedAt: reports.scannedAt, scanMs: reports.scanMs,
    roots: reports.roots.map((r) => ({ id: r.id, label: r.label, path: r.path })),
    groups: reports.groups.map(slimGroup),
  });
  const raw = new TextEncoder().encode(body);
  const gz = Bun.gzipSync(raw, { level: 6 });
  reportsCache = { key, etag: `"r-${reports.source}-${reports.scannedAt.toString(36)}-${reports.groups.length}"`, raw, gz };
  return reportsCache;
}

// ---- multiplexed WebSocket (/ws/mux) ----
type MuxChannelState = {
  ch: number;
  gen: number;
  terminal: string;
  cols: number;
  rows: number;
  history: number;
  display: { bg: string; fg: string; cursor: string };
  bg: BgStreamBuffer;
};

type MuxWsData = {
  connId: number;
  login: string;
  device: string;
  openedAt: number;
  pings: number;
  pongs: number;
  channels: Map<number, MuxChannelState>;
};

async function attachMuxChannel(
  ws: Bun.ServerWebSocket<MuxWsData>,
  id: number,
  entry: MuxChannelState,
  sendReset: boolean,
) {
  const d = ws.data;
  const gen = ++entry.gen;
  if (entry.ch >= 0) {
    core.detach(entry.ch);
    entry.ch = -1;
  }
  entry.bg.resetLive();
  const attachStart = performance.now();
  type AttachProgress =
    | { kind: "attaching"; earlyCredit: number; resetSent: boolean }
    | { kind: "overflowed" }
    | { kind: "closed" }
    | { kind: "attached"; ch: number; resetSent: boolean };

  try {
    const attachState: { current: AttachProgress } = { current: { kind: "attaching", earlyCredit: 0, resetSent: false } };
    const ensureReset = () => {
      if (!sendReset) return;
      const cur = attachState.current;
      if ((cur.kind === "attaching" || cur.kind === "attached") && !cur.resetSent) {
        attachState.current = { ...cur, resetSent: true };
        try { ws.sendText(JSON.stringify({ t: "reset", id })); } catch {}
      }
    };
    const a = await core.attach(entry.terminal, entry.cols, entry.rows, {
      data: (bytes) => {
        if (d.channels.get(id) !== entry || entry.gen !== gen) return;
        const cur = attachState.current;
        if (cur.kind === "attached" && entry.ch !== cur.ch) return;
        if (cur.kind === "closed" || cur.kind === "overflowed") return;
        const action = entry.bg.ingest(bytes);
        if (action === "send") {
          ensureReset();
          try { ws.sendBinary(encodeMuxFrame(id, bytes)); } catch {}
          const after = attachState.current;
          if (after.kind === "attached") core.credit(after.ch, bytes.length);
          else if (after.kind === "attaching") attachState.current = { ...after, earlyCredit: after.earlyCredit + bytes.length };
        } else if (action === "buffered") {
          if (cur.kind === "attached") core.credit(cur.ch, bytes.length);
          else attachState.current = { ...cur, earlyCredit: cur.earlyCredit + bytes.length };
        } else if (action === "overflow") {
          if (cur.kind === "attached") {
            const ch = cur.ch;
            entry.ch = -1;
            attachState.current = { kind: "overflowed" };
            core.detach(ch);
          } else {
            attachState.current = { kind: "overflowed" };
          }
        }
      },
      closed: (why) => {
        if (d.channels.get(id) !== entry || entry.gen !== gen) return;
        const cur = attachState.current;
        if (cur.kind === "attached" && entry.ch !== cur.ch) return;
        attachState.current = { kind: "closed" };
        entry.ch = -1;
        d.channels.delete(id);
        obs.emit("ws.ch_closed", { conn: d.connId, id, term: entry.terminal, why: why?.reason ?? null });
        try { ws.sendText(JSON.stringify({ t: "closed", id, why })); } catch {}
      },
    }, entry.history, entry.display);
    const ch = a.channel;
    const settled = attachState.current;
    if (settled.kind === "closed") return;
    if (!muxClients.has(ws) || d.channels.get(id) !== entry || entry.gen !== gen || settled.kind === "overflowed") {
      core.detach(ch);
      return;
    }
    const earlyCredit = settled.kind === "attaching" ? settled.earlyCredit : 0;
    const resetSent = settled.kind === "attaching" ? settled.resetSent : false;
    attachState.current = { kind: "attached", ch, resetSent };
    entry.ch = ch;
    if (earlyCredit > 0) core.credit(ch, earlyCredit);
    const ms = Math.round((performance.now() - attachStart) * 10) / 10;
    obs.emit("ws.attach", { conn: d.connId, id, term: entry.terminal, ms, history: entry.history, ok: true });
    ensureReset();
    ws.sendText(JSON.stringify({ t: "attached", id, terminal: a.terminal }));
    core.send(ch, FOCUS, new Uint8Array([entry.bg.phase === "live" ? 1 : 0]));
  } catch (e) {
    if (d.channels.get(id) !== entry || entry.gen !== gen) return;
    const ms = Math.round((performance.now() - attachStart) * 10) / 10;
    obs.emit("ws.attach", { conn: d.connId, id, term: entry.terminal, ms, history: entry.history, ok: false, err: (e as Error).message });
    try { ws.sendText(JSON.stringify({ t: "error", id, message: (e as Error).message })); } catch {}
  }
}

function mePayload(login: string, device: string) {
  return {
    login,
    device,
    core: core.hello?.core?.name ?? null,
    up: core.up,
    home: HOME_FILES ? HOME.path : null,
    links: LINK_PREFIXES,
    features: FEATURES,
    defaults: {
      notifications: DEFAULT_NOTIFICATIONS,
      terminalView: DEFAULT_TERMINAL_VIEW,
      inboxReportsLimit: INBOX_REPORTS_LIMIT,
    },
    agents: agentCatalog.agents(),
  };
}

const hexColor = (v: unknown, d: string) => (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v) ? v : d);

const server = Bun.serve<MuxWsData>({
  hostname: "127.0.0.1",
  port: PORT,
  idleTimeout: 120,
  async fetch(req, server) {
    const reqStart = performance.now();
    const url = new URL(req.url);
    const verdict = await check(req, server.requestIP(req)?.address, cfg, undefined, (info) => obs.emit("auth.whois", info));
    if (!verdict.ok) return new Response(`Forbidden: ${verdict.why}\n`, { status: 403 });
    const p = url.pathname;

    if (p === "/ws/mux") {
      const origin = req.headers.get("origin");
      if (origin && origin !== `https://${req.headers.get("host")}`) return new Response("bad origin", { status: 403 });
      const data: MuxWsData = {
        connId: nextConnId++,
        login: verdict.login,
        device: verdict.device,
        openedAt: Date.now(),
        pings: 0,
        pongs: 0,
        channels: new Map(),
      };
      if (server.upgrade(req, { data })) return;
      return new Response("upgrade failed", { status: 400 });
    }
    const finish = (res: Response) => {
      if (p !== "/api/dictate") {
        const ms = Math.round((performance.now() - reqStart) * 10) / 10;
        if (ms >= 200) obs.emit("http.slow", { method: req.method, path: p, status: res.status, ms, device: verdict.device });
      }
      return res;
    };
    if (p === "/api/state") return finish(json(req, slimState(core, peekCache, botProvider.list())));
    if (p === "/api/me") return finish(json(req, mePayload(verdict.login, verdict.device)));
    if (p === "/api/agents") {
      if (url.searchParams.has("fresh")) await agentCatalog.refresh();
      return finish(json(req, { source: agentCatalog.source, agents: agentCatalog.agents() }));
    }
    if (p === "/api/diag") {
      return finish(json(req, {
        now: Date.now(),
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        wsClients: muxClients.size,
        coreUp: core.up,
        sources: { reports: reports.source, agents: agentCatalog.source, bots: botProvider.source },
        logPolicy: obs.policy(),
        events: obs.recent(60),
      }));
    }
    if (p === "/api/reports") {
      if (!reports.scannedAt || url.searchParams.has("fresh")) await reports.refresh();
      const payload = getReportsPayload();
      if (!url.searchParams.has("fresh") && req.headers.get("if-none-match") === payload.etag) {
        return new Response(null, { status: 304, headers: { etag: payload.etag, "cache-control": "private, no-cache" } });
      }
      const h: Record<string, string> = {
        "content-type": "application/json", "x-content-type-options": "nosniff",
        "cache-control": "private, no-cache", etag: payload.etag,
      };
      if ((req.headers.get("accept-encoding") ?? "").includes("gzip")) {
        h["content-encoding"] = "gzip"; h["vary"] = "accept-encoding";
        return new Response(payload.gz, { headers: h });
      }
      return new Response(payload.raw, { headers: h });
    }
    if (p === "/api/reports/group") {
      const g = await reports.groupDetail(url.searchParams.get("k") ?? "");
      if (!g) return json(req, { error: "not found" }, 404);
      return json(req, { ...slimGroup(g), path: reports.rootById(g.root)!.path, docs: g.docs.slice(0, 300).map((f) => ({ p: f.p, k: f.kind, t: f.title, s: f.size, m: f.mtime })), images: g.images.map((f) => ({ p: f.p, s: f.size, m: f.mtime })) });
    }
    if (p === "/api/reports/videos") {
      const r = url.searchParams.get("r") ?? "";
      const rel = url.searchParams.get("p") ?? "";
      const videos = await listReportVideos(r, rel);
      return finish(json(req, { videos }));
    }
    if (p === "/api/read") {
      const t = url.searchParams.get("t") ?? "";
      const rawLines = url.searchParams.get("lines");
      const lines = rawLines !== null && rawLines !== "" ? clamp(Number(rawLines), 0, 5000, 0) : 400;
      try {
        const outcome = await readCoord.read(
          t,
          lines,
          req.headers.get("if-none-match"),
          (term, reqLines) => core.call("terminal.read", { terminal: term, lines: reqLines }) as Promise<CoreReadPayload>,
        );
        if (outcome.kind === "not_modified") {
          return finish(new Response(null, { status: 304, headers: { etag: outcome.etag, "cache-control": "no-store" } }));
        }
        return finish(send(req, JSON.stringify(outcome.payload), "application/json", { "cache-control": "no-store", etag: outcome.etag }));
      } catch (e) {
        return finish(json(req, { error: (e as Error).message }, 502));
      }
    }
    if (p === "/api/folders") {
      const open = (core.doc?.spaces ?? []).flatMap((s: { machine?: string; folder?: string }) => !s.machine && s.folder ? [s.folder] : []);
      return json(req, await folders({ open }));
    }
    if (p.startsWith("/api/") && req.method === "POST") {
      if (!sameOriginWrite(req)) return new Response("forbidden", { status: 403 });
      if (p === "/api/dictate") {
        if (!FEATURES.dictate) return json(req, { error: "dictation needs hex and ffmpeg on the server" }, 501);
        return dictationRequest(req, (audio) => {
          server.timeout(req, 0); // Hex has its own deadline based on the recording duration.
          return dictate(audio);
        });
      }
      return handleAction(p.slice(5), await req.json().catch(() => ({})), req);
    }
    if (p.startsWith("/f/")) {
      const [, , rootId, ...rest] = p.split("/");
      return serveReportFile(req, url, rootId, decodeURIComponent(rest.join("/")));
    }
    if (p !== "/" && !p.includes("..")) {
      const r = await serveDist(req, p.slice(1));
      if (r) return r;
    }
    // App routes: /, /inbox, /spaces/..., /t/..., /reports..., /view/...
    return (await serveDist(req, "index.html")) ?? new Response("build missing: run bun run build", { status: 500 });
  },
  websocket: {
    perMessageDeflate: true,
    open(ws) {
      const d = ws.data;
      d.openedAt = Date.now();
      muxClients.add(ws);
      obs.emit("ws.open", { conn: d.connId, device: d.device, clients: muxClients.size });
      ws.sendText(JSON.stringify({ t: "me", data: mePayload(d.login, d.device) }));
      ws.sendText(`{"t":"state","data":${stateJson || JSON.stringify(slimState(core, peekCache, botProvider.list()))}}`);
    },
    async message(ws, msg) {
      const d = ws.data;
      if (typeof msg !== "string") {
        const frame = decodeMuxFrame(msg instanceof Uint8Array ? msg : new Uint8Array(msg as ArrayBuffer));
        if (!frame) return;
        const entry = d.channels.get(frame.id);
        if (entry && entry.ch >= 0) core.send(entry.ch, DATA, frame.payload);
        return;
      }
      let m: any;
      try { m = JSON.parse(msg); } catch { return; }
      if (m.t === "ping") {
        try { ws.sendText('{"t":"pong"}'); } catch {}
        return;
      }
      if (m.t === "pong") {
        d.pongs++;
        return;
      }
      const id = Number(m.id);
      if (m.t === "paste") {
        const req = Number(m.req);
        const entry = d.channels.get(id);
        const data = typeof m.data === "string" ? m.data : "";
        if (!entry || entry.ch < 0) {
          try { ws.sendText(JSON.stringify({ t: "ack", req, ok: false, error: "Terminal is reconnecting" })); } catch {}
          return;
        }
        const ch = entry.ch;
        core.send(ch, DATA, new TextEncoder().encode(data));
        if (m.enter) {
          setTimeout(() => {
            if (d.channels.get(id) === entry && entry.ch === ch) core.send(ch, DATA, new Uint8Array([13]));
          }, 30);
        }
        try { ws.sendText(JSON.stringify({ t: "ack", req, ok: true })); } catch {}
        return;
      }
      if (m.t === "attach") {
        const prev = d.channels.get(id);
        if (prev) {
          prev.gen++;
          if (prev.ch >= 0) core.detach(prev.ch);
          d.channels.delete(id);
        }
        const fg = hexColor(m.fg, "#e6e6ea");
        const entry: MuxChannelState = {
          ch: -1,
          gen: 0,
          terminal: String(m.terminal ?? ""),
          cols: clamp(m.cols, 20, 400, 80),
          rows: clamp(m.rows, 5, 200, 24),
          history: clamp(m.history, 0, 5000, 1500),
          display: { bg: hexColor(m.bg, "#1f2026"), fg, cursor: fg },
          bg: new BgStreamBuffer(),
        };
        d.channels.set(id, entry);
        await attachMuxChannel(ws, id, entry, false);
        return;
      }
      if (m.t === "detach") {
        const entry = d.channels.get(id);
        if (entry) {
          entry.gen++;
          d.channels.delete(id);
          if (entry.ch >= 0) core.detach(entry.ch);
        }
        return;
      }
      if (m.t === "resize") {
        const entry = d.channels.get(id);
        if (!entry) return;
        const cols = clamp(m.cols, 20, 400, 80);
        const rows = clamp(m.rows, 5, 200, 24);
        if (cols === entry.cols && rows === entry.rows) return;
        entry.cols = cols;
        entry.rows = rows;
        if (entry.ch >= 0) core.resize(entry.ch, cols, rows);
        return;
      }
      if (m.t === "focus") {
        const entry = d.channels.get(id);
        if (!entry) return;
        if (!m.on) {
          entry.bg.pause();
          if (entry.ch >= 0) core.send(entry.ch, FOCUS, new Uint8Array([0]));
          return;
        }
        const res = entry.bg.resume();
        if (res.reattach || entry.ch < 0) {
          await attachMuxChannel(ws, id, entry, true);
          return;
        }
        if (res.flushed) {
          try { ws.sendBinary(encodeMuxFrame(id, res.flushed)); } catch {}
        }
        core.send(entry.ch, FOCUS, new Uint8Array([1]));
        return;
      }
    },
    close(ws, code, reason) {
      const d = ws.data;
      muxClients.delete(ws);
      const chCount = d.channels.size;
      for (const entry of d.channels.values()) {
        entry.gen++;
        if (entry.ch >= 0) core.detach(entry.ch);
      }
      d.channels.clear();
      obs.emit("ws.close", {
        conn: d.connId,
        device: d.device,
        code,
        ...(reason ? { reason } : {}),
        durMs: Date.now() - d.openedAt,
        pings: d.pings,
        pongs: d.pongs,
        channels: chCount,
        clients: muxClients.size,
      });
    },
  },
});

async function handleAction(action: string, b: any, req: Request): Promise<Response> {
  const t = String(b.terminal ?? "");
  try {
    switch (action) {
      case "label": {
        const labels: Record<string, string> = {};
        for (const [k, v] of Object.entries(b.labels ?? {})) if (/^herdr\.(seen|pinned)$/.test(k)) labels[k] = String(v);
        return json(req, await core.call("terminal.label", { terminal: t, labels }));
      }
      case "keys": return json(req, await core.call("terminal.keys", { terminal: t, keys: (b.keys ?? []).map(String) }));
      case "send": return json(req, await core.call("terminal.send", { terminal: t, text: String(b.text ?? ""), wait: false }, 70_000));
      case "interrupt": return json(req, await core.call("terminal.interrupt", { terminal: t }, 20_000));
      case "put": return json(req, await core.call("terminal.put", { terminal: t, name: basename(String(b.name ?? "image.png")), data: String(b.data ?? "") }, 30_000));
      case "intake/photo": {
        const rawData = String(b.data ?? "");
        if (!rawData || rawData.length > 14_000_000) return json(req, { error: "invalid image payload" }, 400);
        const safeName = basename(String(b.name ?? "image.jpg")).replace(/[^a-zA-Z0-9._-]/g, "_") || "image.jpg";
        const dir = "/tmp/herdr-mobile-intake";
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const outPath = join(dir, `${Date.now()}-${safeName}`);
        const buf = Buffer.from(rawData, "base64");
        if (!buf.length || buf.length > 10_000_000) return json(req, { error: "invalid image size" }, 400);
        await Bun.write(outPath, buf, { mode: 0o600 });
        return json(req, { path: outPath });
      }
      case "close": return json(req, await closeTerminal(t, (x) => core.call("terminal.kill", { terminal: x })));
      case "space/close": if (!FEATURES.app) return json(req, { error: "needs the Herdr app (herdr-app)" }, 501);
        return json(req, await closeSpace(String(b.id ?? "")));
      case "space/rename": if (!FEATURES.app) return json(req, { error: "needs the Herdr app (herdr-app)" }, 501);
        return json(req, await renameSpace(String(b.id ?? ""), b.name));
      case "bot/read": {
        if (!FEATURES.botRead) return json(req, { error: "needs herdr-bot" }, 501);
        const name = String(b.name ?? "");
        if (!/^[\w.-]{1,60}$/.test(name)) return json(req, { error: "bad bot name" }, 400);
        const p = Bun.spawn([HERDR_BOT, "mark-read", name], { stdout: "ignore", stderr: "pipe", stdin: "ignore" });
        const timer = setTimeout(() => p.kill("SIGKILL"), 15_000);
        const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
        clearTimeout(timer);
        if (code) return json(req, { error: err.trim() || "herdr-bot failed" }, 502);
        if (await botProvider.refresh()) schedulePush();
        return json(req, { ok: true });
      }
      case "space/new": if (!FEATURES.app) return json(req, { error: "needs the Herdr app (herdr-app)" }, 501);
        return json(req, await newSpace(b, agentCatalog));
      case "intake": {
        const res = await handleIntakeRequest(b, intakeRunner);
        return json(req, res.body, res.status);
      }
      case "attach": {
        const space = (core.doc?.spaces ?? []).find((s: any) => s.id === b.space);
        if (!space) return json(req, { error: "unknown space" }, 400);
        await core.call("terminal.label", { terminal: t, labels: { "herdr.space": space.id } });
        const name = String(b.name ?? "").trim().slice(0, 48);
        if (FEATURES.app && name) {
          // Best-effort rename once Herdr mounts the tab for the newly labeled terminal.
          void (async () => {
            for (let i = 0; i < 15; i++) {
              const found = (core.doc?.spaces ?? [])
                .find((s: any) => s.id === space.id)?.tabs
                ?.find((tb: any) => JSON.stringify(tb.root ?? {}).includes(`"${t}"`));
              if (found?.id) {
                await appDo("tab.rename", { id: found.id, name }).catch(() => {});
                break;
              }
              await new Promise((r) => setTimeout(r, 150));
            }
          })();
        }
        return json(req, { ok: true, terminal: t, space: space.id });
      }
      case "run": {
        const space = (core.doc?.spaces ?? []).find((s: any) => s.id === b.space);
        if (!space) return json(req, { error: "unknown space" }, 400);
        const line = String(b.command ?? "").trim();
        const r = await core.call("terminal.run", {
          ...(line ? { line } : {}),
          cwd: space.folder, keep: true,
          env: { TERM: "xterm-256color", COLORTERM: "truecolor", TERM_PROGRAM: "herdr" },
          labels: { "herdr.space": space.id, "herdr.seen": "0" },
          size: { cols: clamp(b.cols, 20, 400, 100), rows: clamp(b.rows, 5, 200, 40) },
          outlive_parent: true, no_parent: true,
        });
        return json(req, r);
      }
    }
    return json(req, { error: "unknown action" }, 404);
  } catch (e) {
    return json(req, { error: (e as Error).message, data: (e as any).data }, 502);
  }
}

function clamp(n: any, lo: number, hi: number, d: number) { n = Number(n); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, Math.round(n))) : d; }

console.log(`herdr-mobile on http://127.0.0.1:${server.port} (reports: ${reports.source}, roots: ${reports.roots.length})`);
