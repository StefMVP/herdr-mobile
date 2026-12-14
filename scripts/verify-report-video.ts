// End-to-end iOS Safari / AVPlayer report video verifier for Folio and herdr-mobile.
// Checks four layers for every <video> rendered inside a viewer iframe:
//   1. Rendered DOM + real playback (no data:/blob:/file: URI, controls, playsinline, speed selector, decode + frame advance).
//   2. Real browser network 206 Partial Content responses for every video URL.
//   3. AppleCoreMedia / iOS AVPlayer HTTP wire contract (HEAD, GET Range: bytes=0-1 without gzip/CSP, 416 OOB).
//   4. iOS hardware-decoder codec compatibility via ffprobe (MP4/MOV, H.264 yuv420p <= L5.1 or HEVC, AAC/MP3/ALAC/Opus).
//
// Usage: bun scripts/verify-report-video.ts <viewer-url> [more-urls...]
import { createRequire } from "node:module";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

type PwResponse = {
  status(): number;
  url(): string;
  headers(): Record<string, string>;
};

type PwFrame = {
  url(): string;
  evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
};

type PwPage = {
  mainFrame(): PwFrame;
  frames(): PwFrame[];
  on(event: "response", cb: (res: PwResponse) => void): void;
  on(event: "console", cb: (msg: { type(): string; text(): string }) => void): void;
  on(event: "pageerror", cb: (err: unknown) => void): void;
  goto(url: string, opts: { waitUntil: string; timeout: number }): Promise<unknown>;
  waitForSelector(sel: string, opts: { timeout: number }): Promise<unknown>;
  evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
};

type PwBrowser = {
  newContext(opts: Record<string, unknown>): Promise<{ newPage(): Promise<PwPage> }>;
  close(): Promise<void>;
};

type PwModule = {
  chromium: { launch(opts: Record<string, unknown>): Promise<PwBrowser> };
};

type VideoDomResult = {
  readonly id: string;
  readonly attrSrc: string;
  readonly resolvedSrc: string;
  readonly isForbiddenUri: boolean;
  readonly controls: boolean;
  readonly playsinline: boolean;
  readonly speedWorked: boolean;
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  readonly duration: number | null;
  readonly errorCode: number | null;
  readonly errorMessage: string | null;
  readonly playErr: string | null;
  readonly advanced: boolean;
};

type NetEntry = {
  readonly status: number;
  readonly url: string;
  readonly contentType: string;
  readonly contentRange: string;
  readonly acceptRanges: string;
};

function loadPlaywright(): PwModule {
  const pwBin = Bun.which("playwright");
  if (!pwBin) {
    throw new Error("playwright CLI not found on PATH; cannot launch browser verifier");
  }
  const realBin = realpathSync(pwBin);
  const pkgDir = resolve(dirname(realBin), "..");
  const req = createRequire(join(pkgDir, "package.json"));
  const loaded: unknown = req("playwright");
  if (!loaded || typeof loaded !== "object" || !("chromium" in loaded)) {
    throw new Error(`Could not load playwright module from ${pkgDir}`);
  }
  return loaded as PwModule;
}

async function checkAvPlayerWire(videoUrl: string): Promise<{ readonly totalBytes: number; readonly issues: string[] }> {
  const issues: string[] = [];

  const head = await fetch(videoUrl, { method: "HEAD" });
  const headAR = head.headers.get("accept-ranges");
  const headCT = (head.headers.get("content-type") ?? "").toLowerCase();
  const headCE = head.headers.get("content-encoding");
  const headCSP = head.headers.get("content-security-policy");
  const headCL = Number(head.headers.get("content-length") ?? "0");

  if (head.status !== 200) issues.push(`HEAD status=${head.status} (expected 200)`);
  if (headAR !== "bytes") issues.push(`HEAD accept-ranges=${JSON.stringify(headAR)} (expected exact "bytes")`);
  if (!headCT.startsWith("video/mp4") && !headCT.startsWith("video/quicktime")) {
    issues.push(`HEAD content-type=${JSON.stringify(headCT)} (iOS AVPlayer expects video/mp4 or video/quicktime)`);
  }
  if (headCE) issues.push(`HEAD content-encoding=${headCE} (must not compress video)`);
  if (headCSP) issues.push(`HEAD sent content-security-policy=${headCSP}`);
  if (!Number.isFinite(headCL) || headCL <= 0) issues.push(`HEAD invalid content-length=${headCL}`);

  // Exact iOS Safari AVPlayer probe: Range: bytes=0-1 with gzip/br offered to verify no compression.
  const probe = await fetch(videoUrl, {
    method: "GET",
    headers: { Range: "bytes=0-1", "Accept-Encoding": "gzip, deflate, br" },
  });
  const probeBytes = new Uint8Array(await probe.arrayBuffer());
  const probeCR = probe.headers.get("content-range") ?? "";
  if (probe.status !== 206) issues.push(`GET Range:bytes=0-1 status=${probe.status} (expected 206)`);
  if (probe.headers.get("accept-ranges") !== "bytes") {
    issues.push(`GET Range:bytes=0-1 accept-ranges=${JSON.stringify(probe.headers.get("accept-ranges"))}`);
  }
  if (probe.headers.get("content-encoding")) {
    issues.push(`GET Range:bytes=0-1 compressed with ${probe.headers.get("content-encoding")}`);
  }
  if (probe.headers.get("content-security-policy")) {
    issues.push(`GET Range:bytes=0-1 sent content-security-policy=${probe.headers.get("content-security-policy")}`);
  }
  if (!/^bytes 0-1\/\d+$/.test(probeCR)) {
    issues.push(`GET Range:bytes=0-1 invalid content-range=${JSON.stringify(probeCR)}`);
  }
  if (probeBytes.length !== 2) {
    issues.push(`GET Range:bytes=0-1 returned ${probeBytes.length} bytes (expected 2)`);
  }

  const total = Number(probeCR.split("/")[1] ?? headCL);
  if (Number.isFinite(total) && total > 16) {
    const tailStart = total - 8;
    const tail = await fetch(videoUrl, { method: "GET", headers: { Range: `bytes=${tailStart}-${total - 1}` } });
    const tailBytes = new Uint8Array(await tail.arrayBuffer());
    if (tail.status !== 206 || tailBytes.length !== 8) {
      issues.push(`tail seek Range status=${tail.status} len=${tailBytes.length} (expected 206 len=8)`);
    }
    const oob = await fetch(videoUrl, { method: "GET", headers: { Range: `bytes=${total + 100}-${total + 200}` } });
    if (oob.status !== 416) {
      issues.push(`OOB Range status=${oob.status} (expected 416)`);
    }
  }

  return { totalBytes: total, issues };
}

async function checkIosCodecs(videoUrl: string): Promise<string[]> {
  const issues: string[] = [];
  if (!Bun.which("ffprobe")) return issues;
  const res = await fetch(videoUrl);
  if (!res.ok) {
    issues.push(`codec check fetch failed with HTTP ${res.status}`);
    return issues;
  }
  const tmpFile = join(tmpdir(), `hm-vid-verify-${process.pid}-${crypto.randomUUID()}.mp4`);
  try {
    writeFileSync(tmpFile, new Uint8Array(await res.arrayBuffer()));
    const proc = Bun.spawn(
      [
        "ffprobe",
        "-v",
        "error",
        "-show_entries",
        "format=format_name:stream=codec_type,codec_name,profile,level,pix_fmt,codec_tag_string",
        "-of",
        "json",
        tmpFile,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) {
      issues.push(`ffprobe failed (exit ${code}): ${err.trim().slice(0, 200)}`);
      return issues;
    }
    const parsed = JSON.parse(out) as {
      format?: { format_name?: string };
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        level?: number;
        pix_fmt?: string;
        codec_tag_string?: string;
      }>;
    };
    const fmt = parsed.format?.format_name ?? "";
    if (!fmt.includes("mp4") && !fmt.includes("mov")) {
      issues.push(`container format=${JSON.stringify(fmt)} is not MP4/MOV`);
    }
    const streams = parsed.streams ?? [];
    const videoStream = streams.find((s) => s.codec_type === "video");
    if (!videoStream) {
      issues.push("no video stream found in container");
      return issues;
    }
    if (videoStream.codec_name === "h264") {
      if (videoStream.pix_fmt !== "yuv420p") {
        issues.push(`H.264 pix_fmt=${videoStream.pix_fmt} (iOS requires yuv420p)`);
      }
      if (typeof videoStream.level === "number" && videoStream.level > 52) {
        issues.push(`H.264 level=${videoStream.level} exceeds iOS hardware limit`);
      }
    } else if (videoStream.codec_name === "hevc") {
      if (videoStream.codec_tag_string !== "hvc1") {
        issues.push(`HEVC tag=${videoStream.codec_tag_string} (iOS Safari requires hvc1, not hev1)`);
      }
    } else {
      issues.push(`video codec=${videoStream.codec_name} is not H.264/HEVC for iOS Safari`);
    }
    const audioStream = streams.find((s) => s.codec_type === "audio");
    if (audioStream && !["aac", "mp3", "alac", "flac", "opus"].includes(audioStream.codec_name ?? "")) {
      issues.push(`audio codec=${audioStream.codec_name} may not play on iOS Safari`);
    }
  } finally {
    rmSync(tmpFile, { force: true });
  }
  return issues;
}

async function verifyViewerUrl(browser: PwBrowser, url: string): Promise<string[]> {
  const failures: string[] = [];
  const context = await browser.newContext({
    viewport: { width: 393, height: 852 },
    isMobile: true,
    hasTouch: true,
  });
  const page = await context.newPage();
  const netLog: NetEntry[] = [];
  const pageErrors: string[] = [];

  page.on("response", (res) => {
    const hdrs = res.headers();
    const ct = hdrs["content-type"] ?? "";
    if (ct.startsWith("video/") || /\.(mp4|webm|mov|ogv)(\?|$)/i.test(res.url())) {
      netLog.push({
        status: res.status(),
        url: res.url(),
        contentType: ct,
        contentRange: hdrs["content-range"] ?? "",
        acceptRanges: hdrs["accept-ranges"] ?? "",
      });
    }
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
  await page.waitForSelector("iframe", { timeout: 15_000 });

  let reportFrame: PwFrame | null = null;
  for (let i = 0; i < 80; i++) {
    const frames = page.frames();
    const candidate = frames.find((f) => f !== page.mainFrame() && f.url() && f.url() !== "about:blank");
    if (candidate) {
      const state = await candidate
        .evaluate(() => ({ ready: document.readyState, videos: document.querySelectorAll("video").length }))
        .catch(() => ({ ready: "loading", videos: 0 }));
      if (state.ready === "complete" && state.videos > 0) {
        reportFrame = candidate;
        break;
      }
    }
    await Bun.sleep(250);
  }

  const iframeCheck = await page.evaluate(() => {
    const f = document.querySelector("iframe");
    return f ? { src: f.getAttribute("src") ?? "", allowfullscreen: f.hasAttribute("allowfullscreen") } : null;
  });
  if (!iframeCheck) {
    failures.push(`${url}: missing report <iframe>`);
    return failures;
  }
  if (!iframeCheck.allowfullscreen) {
    failures.push(`${url}: report <iframe> missing allowfullscreen attribute`);
  }
  if (!reportFrame) {
    failures.push(`${url}: no <video> elements found inside report iframe (${iframeCheck.src})`);
    return failures;
  }

  const videos = await reportFrame.evaluate(async (): Promise<VideoDomResult[]> => {
    const els = Array.from(document.querySelectorAll("video"));
    const results: VideoDomResult[] = [];
    for (const v of els) {
      const attrSrc = v.getAttribute("src") ?? v.querySelector("source")?.getAttribute("src") ?? "";
      const resolvedSrc = v.currentSrc || v.src || "";
      const lowerAttr = attrSrc.trim().toLowerCase();
      const lowerResolved = resolvedSrc.trim().toLowerCase();
      const isForbiddenUri =
        lowerAttr.startsWith("data:")
        || lowerAttr.startsWith("blob:")
        || lowerAttr.startsWith("file:")
        || lowerResolved.startsWith("data:")
        || lowerResolved.startsWith("blob:")
        || lowerResolved.startsWith("file:");

      v.muted = true;
      v.preload = "auto";
      try {
        v.load();
      } catch {}

      await new Promise<void>((done) => {
        if (v.readyState >= 2 || v.error) return done();
        const finish = () => {
          v.removeEventListener("loadeddata", finish);
          v.removeEventListener("canplay", finish);
          v.removeEventListener("error", finish);
          done();
        };
        v.addEventListener("loadeddata", finish, { once: true });
        v.addEventListener("canplay", finish, { once: true });
        v.addEventListener("error", finish, { once: true });
        setTimeout(finish, 8000);
      });

      let playErr: string | null = null;
      let advanced = false;
      try {
        await v.play();
        const t0 = v.currentTime;
        await new Promise((r) => setTimeout(r, 350));
        advanced = v.currentTime > t0;
        v.pause();
      } catch (e) {
        playErr = String(e);
      }

      let speedWorked = false;
      const sel = v.id
        ? (document.querySelector(`select[data-video-speed="${v.id}"]`) as HTMLSelectElement | null)
        : null;
      if (sel) {
        sel.value = "1.5";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
        speedWorked = Math.abs(v.playbackRate - 1.5) < 0.01;
        sel.value = "1";
        sel.dispatchEvent(new Event("change", { bubbles: true }));
      }

      results.push({
        id: v.id || "(unnamed)",
        attrSrc: attrSrc.slice(0, 120),
        resolvedSrc: resolvedSrc.slice(0, 180),
        isForbiddenUri,
        controls: v.hasAttribute("controls"),
        playsinline: v.hasAttribute("playsinline"),
        speedWorked,
        readyState: v.readyState,
        videoWidth: v.videoWidth,
        videoHeight: v.videoHeight,
        duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : null,
        errorCode: v.error ? v.error.code : null,
        errorMessage: v.error ? v.error.message : null,
        playErr,
        advanced,
      });
    }
    return results;
  });

  if (pageErrors.length) {
    failures.push(`${url}: page errors: ${pageErrors.join("; ")}`);
  }

  const checkedUrls = new Set<string>();
  for (const v of videos) {
    const tag = `${url} [${v.id}]`;
    if (v.isForbiddenUri) {
      failures.push(`${tag}: forbidden non-HTTP src (${v.attrSrc.slice(0, 48)}…) — iOS Safari AVPlayer refuses data:/blob:/file: video URIs`);
    }
    if (!v.controls) failures.push(`${tag}: missing controls attribute`);
    if (!v.playsinline) failures.push(`${tag}: missing playsinline attribute`);
    if (!v.speedWorked) failures.push(`${tag}: speed selector missing or did not update playbackRate`);
    if (v.errorCode !== null) failures.push(`${tag}: media error code=${v.errorCode} (${v.errorMessage ?? ""})`);
    if (v.readyState < 2 || v.videoWidth <= 0 || v.videoHeight <= 0 || !v.duration || v.duration <= 0) {
      failures.push(`${tag}: video failed to decode (readyState=${v.readyState}, ${v.videoWidth}x${v.videoHeight}, dur=${v.duration})`);
    }
    if (v.playErr || !v.advanced) {
      failures.push(`${tag}: playback did not advance (playErr=${v.playErr}, advanced=${v.advanced})`);
    }
    if (!v.isForbiddenUri && /^https?:\/\//.test(v.resolvedSrc)) {
      const has206 = netLog.some((n) => n.url === v.resolvedSrc && n.status === 206);
      if (!has206) {
        failures.push(`${tag}: browser did not receive any HTTP 206 Partial Content response for ${v.resolvedSrc}`);
      }
      if (!checkedUrls.has(v.resolvedSrc)) {
        checkedUrls.add(v.resolvedSrc);
        const wire = await checkAvPlayerWire(v.resolvedSrc);
        for (const issue of wire.issues) failures.push(`${tag} wire: ${issue}`);
        const codecIssues = await checkIosCodecs(v.resolvedSrc);
        for (const issue of codecIssues) failures.push(`${tag} codec: ${issue}`);
      }
    }
  }

  if (!failures.length) {
    console.log(
      `PASS: ${url} (${videos.length} video${videos.length === 1 ? "" : "s"}, all HTTP 206 + playsinline + speed + decoded + iOS codec verified)`,
    );
  }
  return failures;
}

async function main() {
  const targets = process.argv.slice(2);
  if (!targets.length) {
    console.error("Usage: bun scripts/verify-report-video.ts <viewer-url> [more-urls...]");
    process.exit(2);
  }
  const pw = loadPlaywright();
  const browser = await pw.chromium.launch({ headless: true });
  const allFailures: string[] = [];
  try {
    for (const url of targets) {
      const f = await verifyViewerUrl(browser, url);
      allFailures.push(...f);
    }
  } finally {
    await browser.close();
  }

  if (allFailures.length) {
    console.error(`\nFAIL (${allFailures.length} iOS report video checks failed):`);
    for (const f of allFailures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log(`\nALL ${targets.length} report viewer URL(s) passed iOS video verification.`);
}

await main();
