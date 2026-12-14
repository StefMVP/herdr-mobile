import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  PreparedHtmlCache,
  ensureShareMp4,
  extractInlineVideos,
  extractReportVideosFromHtml,
  parseByteRange,
  resolveCachedMedia,
  serveBytesWithRange,
  serveFileWithRange,
} from "../server/report-media.ts";
import { prepareHtml } from "../server/render.ts";

// Minimal valid ftyp+mdat MP4 header bytes for boundary testing.
const FAKE_MP4 = Uint8Array.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, // 24-byte ftyp box
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
  0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74, // 8-byte mdat box
]);
const FAKE_MP4_B64 = Buffer.from(FAKE_MP4).toString("base64");

test("parseByteRange handles explicit ranges, open-ended ranges, suffix ranges, and 416 errors", () => {
  expect(parseByteRange(null, 100)).toEqual({ kind: "none" });
  expect(parseByteRange("bytes=0-1", 100)).toEqual({ kind: "range", start: 0, end: 1 });
  expect(parseByteRange("bytes=10-19", 100)).toEqual({ kind: "range", start: 10, end: 19 });
  expect(parseByteRange("bytes=90-", 100)).toEqual({ kind: "range", start: 90, end: 99 });
  expect(parseByteRange("bytes=-10", 100)).toEqual({ kind: "range", start: 90, end: 99 });
  expect(parseByteRange("bytes=0-500", 100)).toEqual({ kind: "range", start: 0, end: 99 });
  expect(parseByteRange("bytes=100-120", 100)).toEqual({ kind: "unsatisfiable" });
  expect(parseByteRange("bytes=20-10", 100)).toEqual({ kind: "unsatisfiable" });
  expect(parseByteRange("bytes=0-0", 0)).toEqual({ kind: "unsatisfiable" });
});

test("serveBytesWithRange returns 206 slices, 200 full body, HEAD metadata, and 416", async () => {
  const full = serveBytesWithRange(new Request("http://localhost/v.mp4"), FAKE_MP4, { "content-type": "video/mp4" });
  expect(full.status).toBe(200);
  expect(full.headers.get("accept-ranges")).toBe("bytes");
  expect(full.headers.get("content-length")).toBe(String(FAKE_MP4.length));
  expect(new Uint8Array(await full.arrayBuffer())).toEqual(FAKE_MP4);

  const partial = serveBytesWithRange(
    new Request("http://localhost/v.mp4", { headers: { range: "bytes=4-7" } }),
    FAKE_MP4,
    { "content-type": "video/mp4" },
  );
  expect(partial.status).toBe(206);
  expect(partial.headers.get("content-range")).toBe(`bytes 4-7/${FAKE_MP4.length}`);
  expect(partial.headers.get("content-length")).toBe("4");
  expect(new TextDecoder().decode(await partial.arrayBuffer())).toBe("ftyp");

  const head = serveBytesWithRange(
    new Request("http://localhost/v.mp4", { method: "HEAD" }),
    FAKE_MP4,
    { "content-type": "video/mp4" },
  );
  expect(head.status).toBe(200);
  expect(head.headers.get("accept-ranges")).toBe("bytes");
  expect(head.headers.get("content-length")).toBe(String(FAKE_MP4.length));
  expect((await head.arrayBuffer()).byteLength).toBe(0);

  const bad = serveBytesWithRange(
    new Request("http://localhost/v.mp4", { headers: { range: "bytes=999-1000" } }),
    FAKE_MP4,
    { "content-type": "video/mp4" },
  );
  expect(bad.status).toBe(416);
  expect(bad.headers.get("content-range")).toBe(`bytes */${FAKE_MP4.length}`);
});

test("extractInlineVideos extracts base64 videos to disk cache, deduplicates by hash, leaves images intact, and streams 206 over real HTTP", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-media-test-"));
  try {
    const html = [
      `<!doctype html><head><title>Biscoff</title></head><body>`,
      `<img src="data:image/png;base64,iVBORw0KGgo=" alt="poster">`,
      `<video id="v1" controls src="data:video/mp4;base64,${FAKE_MP4_B64}" poster="data:image/jpeg;base64,/9j/"></video>`,
      `<video id="v2" controls playsinline><source src='data:video/mp4;base64,${FAKE_MP4_B64}' type='video/mp4'></video>`,
      `</body>`,
    ].join("");

    const extracted = await extractInlineVideos({ html, cacheDir: dir });
    expect(extracted.extractedCount).toBe(2);
    expect(extracted.urls[0]).toBe(extracted.urls[1]);
    expect(extracted.urls[0]).toMatch(/^\/f\/_media\/[0-9a-f]{24}\.mp4$/);
    expect(extracted.html).not.toContain("data:video/mp4");
    expect(extracted.html).toContain("data:image/png;base64,iVBORw0KGgo=");
    expect(extracted.html).toContain("data:image/jpeg;base64,/9j/");

    const prepared = prepareHtml(extracted.html);
    // v1 received playsinline; v2 kept a single playsinline without duplication.
    expect(prepared).toContain(`<video playsinline id="v1" controls src="${extracted.urls[0]}"`);
    expect(prepared.match(/playsinline/gi)?.length).toBe(2);

    const filename = basename(extracted.urls[0]!);
    const resolved = await resolveCachedMedia(dir, filename);
    expect(resolved).not.toBeNull();
    expect(new Uint8Array(readFileSync(resolved!))).toEqual(FAKE_MP4);

    // Path traversal or non-hash filenames must be rejected.
    expect(await resolveCachedMedia(dir, "../etc/passwd")).toBeNull();
    expect(await resolveCachedMedia(dir, "not-a-hash.mp4")).toBeNull();

    // Real Bun.serve HTTP 206 byte-range verification on the extracted file via serveFileWithRange.
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const name = new URL(req.url).pathname.replace(/^\/f\/_media\//, "");
        const p = await resolveCachedMedia(dir, name);
        if (!p) return new Response("not found", { status: 404 });
        return serveFileWithRange(req, p, statSync(p).size, { "content-type": "video/mp4" });
      },
    });
    try {
      const probe = await fetch(`http://127.0.0.1:${srv.port}${extracted.urls[0]}`, {
        headers: { range: "bytes=0-1" },
      });
      expect(probe.status).toBe(206);
      expect(probe.headers.get("accept-ranges")).toBe("bytes");
      expect(probe.headers.get("content-range")).toBe(`bytes 0-1/${FAKE_MP4.length}`);
      expect(probe.headers.get("content-length")).toBe("2");
      expect(new Uint8Array(await probe.arrayBuffer())).toEqual(FAKE_MP4.subarray(0, 2));

      const head = await fetch(`http://127.0.0.1:${srv.port}${extracted.urls[0]}`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("accept-ranges")).toBe("bytes");
      expect(head.headers.get("content-length")).toBe(String(FAKE_MP4.length));

      const badRange = await fetch(`http://127.0.0.1:${srv.port}${extracted.urls[0]}`, {
        headers: { range: "bytes=999-1000" },
      });
      expect(badRange.status).toBe(416);
      expect(badRange.headers.get("content-range")).toBe(`bytes */${FAKE_MP4.length}`);
    } finally {
      srv.stop(true);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractInlineVideos enforces bounded disk cache eviction of oldest entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-media-evict-"));
  try {
    const a = new Uint8Array(64).fill(1);
    const b = new Uint8Array(64).fill(2);
    const first = await extractInlineVideos({
      html: `<video src="data:video/mp4;base64,${Buffer.from(a).toString("base64")}"></video>`,
      cacheDir: dir,
      maxCacheBytes: 80,
    });
    const firstPath = await resolveCachedMedia(dir, basename(first.urls[0]!));
    expect(firstPath).not.toBeNull();
    // Backdate first file so second write deterministically evicts it.
    utimesSync(firstPath!, new Date(1000), new Date(1000));

    const second = await extractInlineVideos({
      html: `<video src="data:video/mp4;base64,${Buffer.from(b).toString("base64")}"></video>`,
      cacheDir: dir,
      maxCacheBytes: 80,
    });
    expect(readdirSync(dir)).toEqual([basename(second.urls[0]!)]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PreparedHtmlCache evicts least-recently-used entries beyond byte cap", () => {
  const cache = new PreparedHtmlCache(2, 20);
  cache.set("a", "1234567890"); // 10 bytes
  cache.set("b", "abcdefghij"); // 10 bytes
  expect(cache.get("a")).toBe("1234567890"); // promote "a"
  cache.set("c", "klmnopqrst"); // evicts "b"
  expect(cache.get("b")).toBeUndefined();
  expect(cache.get("a")).toBe("1234567890");
  expect(cache.get("c")).toBe("klmnopqrst");
});

test("extractInlineVideos extracts large raster data:image/* URIs above threshold while keeping tiny icons inline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-media-img-"));
  try {
    const bigPng = new Uint8Array(70_000).fill(0xab);
    const bigPngB64 = Buffer.from(bigPng).toString("base64");
    const html = `<img class="tiny" src="data:image/png;base64,iVBORw0KGgo="><img class="big" src="data:image/png;base64,${bigPngB64}">`;
    const extracted = await extractInlineVideos({ html, cacheDir: dir });
    expect(extracted.extractedCount).toBe(1);
    expect(extracted.urls[0]).toMatch(/^\/f\/_media\/[0-9a-f]{24}\.png$/);
    expect(extracted.html).toContain('class="tiny" src="data:image/png;base64,iVBORw0KGgo="');
    expect(extracted.html).toContain(`class="big" src="${extracted.urls[0]}"`);
    const resolved = await resolveCachedMedia(dir, basename(extracted.urls[0]!));
    expect(resolved).not.toBeNull();
    expect(readFileSync(resolved!).byteLength).toBe(bigPng.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureShareMp4 passes through iOS-safe MP4s and atomically transcodes + deduplicates others", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-share-mp4-"));
  try {
    const safeMp4 = join(dir, "safe.mp4");
    const webmSrc = join(dir, "clip.webm");
    await Bun.write(safeMp4, FAKE_MP4);
    await Bun.write(webmSrc, new Uint8Array([1, 2, 3, 4, 5]));

    let transcodeCalls = 0;
    // 1. Passthrough when already .mp4, <= maxBytes, and iOS-safe.
    const pass = await ensureShareMp4({
      sourcePath: safeMp4,
      cacheDir: dir,
      maxBytes: 1024,
      probeIosSafe: async () => true,
      transcode: async () => { transcodeCalls++; },
    });
    expect(pass).toEqual({ path: safeMp4, size: FAKE_MP4.length, transcoded: false });
    expect(transcodeCalls).toBe(0);

    // 2. Non-MP4 transcodes once atomically into <cacheDir>/share/ with in-flight deduplication.
    const [r1, r2] = await Promise.all([
      ensureShareMp4({
        sourcePath: webmSrc,
        cacheDir: dir,
        maxBytes: 1024,
        transcode: async (_src, tmpDst) => {
          transcodeCalls++;
          await Bun.sleep(20);
          await Bun.write(tmpDst, FAKE_MP4);
        },
      }),
      ensureShareMp4({
        sourcePath: webmSrc,
        cacheDir: dir,
        maxBytes: 1024,
        transcode: async (_src, tmpDst) => {
          transcodeCalls++;
          await Bun.sleep(20);
          await Bun.write(tmpDst, FAKE_MP4);
        },
      }),
    ]);
    expect(transcodeCalls).toBe(1);
    expect(r1.transcoded).toBe(true);
    expect(r1.path).toBe(r2.path);
    expect(r1.path).toContain(join(dir, "share"));
    expect(r1.size).toBe(FAKE_MP4.length);

    // 3. Subsequent call hits disk cache without re-transcoding.
    const r3 = await ensureShareMp4({
      sourcePath: webmSrc,
      cacheDir: dir,
      maxBytes: 1024,
      transcode: async () => { transcodeCalls++; },
    });
    expect(transcodeCalls).toBe(1);
    expect(r3.path).toBe(r1.path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extractReportVideosFromHtml extracts deduplicated video URLs, labels, filenames, and share_url", () => {
  const html = [
    `<figure><video controls src="/f/_media/0123456789abcdef01234567.mp4"></video><figcaption>Checkout Demo</figcaption></figure>`,
    `<video aria-label="Cart Flow" controls><source src="media/cart_flow.webm" type="video/webm"></video>`,
    `<video src="/f/_media/0123456789abcdef01234567.mp4"></video>`,
  ].join("\n");
  const videos = extractReportVideosFromHtml(html, "/f/0/perf/");
  expect(videos).toEqual([
    {
      url: "/f/_media/0123456789abcdef01234567.mp4",
      share_url: "/f/_media/0123456789abcdef01234567.mp4?share=1",
      label: "Checkout Demo",
      filename: "Checkout-Demo.mp4",
      size: null,
    },
    {
      url: "/f/0/perf/media/cart_flow.webm",
      share_url: "/f/0/perf/media/cart_flow.webm?share=1",
      label: "Cart Flow",
      filename: "Cart-Flow.mp4",
      size: null,
    },
  ]);
});
