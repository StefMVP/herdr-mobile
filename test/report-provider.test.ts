import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createReportProvider,
  folioUrlFromEnv,
  parseFolioReports,
  LocalReportProvider,
  FolioReportProvider,
  FallbackReportProvider,
} from "../server/report-provider.ts";

test("folioUrlFromEnv validates scheme and trims trailing slashes", () => {
  expect(folioUrlFromEnv({})).toBeNull();
  expect(folioUrlFromEnv({ HM_FOLIO_URL: "   " })).toBeNull();
  expect(folioUrlFromEnv({ HM_FOLIO_URL: "ftp://127.0.0.1:7795" })).toBeNull();
  expect(folioUrlFromEnv({ HM_FOLIO_URL: "not-a-url" })).toBeNull();
  expect(folioUrlFromEnv({ HM_FOLIO_URL: "http://127.0.0.1:7795///" })).toBe("http://127.0.0.1:7795");
});

test("parseFolioReports filters invalid items and rejects non-object payloads", () => {
  expect(parseFolioReports(null)).toBeNull();
  expect(parseFolioReports({})).toBeNull();
  expect(parseFolioReports({
    reports: [
      { id: "abc", title: "Valid", rel_path: "a.html", root_label: "local", mtime: 1700000000, size: 120 },
      { id: "", title: "Empty id", rel_path: "b.html", root_label: "local", mtime: 1, size: 1 },
      { id: "bad-mtime", title: "NaN", rel_path: "c.html", root_label: "local", mtime: "nope", size: 1 },
    ],
  })).toEqual([
    { id: "abc", title: "Valid", rel_path: "a.html", root_label: "local", mtime: 1700000000, size: 120 },
  ]);
});

test("createReportProvider uses LocalReportProvider when HM_FOLIO_URL is unset", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-local-prov-"));
  try {
    mkdirSync(join(dir, "audit"), { recursive: true });
    writeFileSync(join(dir, "audit/index.html"), "<html><title>Local Audit</title><body>hi</body></html>");
    const provider = createReportProvider({ env: { HM_REPORT_ROOTS: dir } });
    expect(provider).toBeInstanceOf(LocalReportProvider);
    await provider.refresh();
    expect(provider.source).toBe("local");
    expect(provider.groups.length).toBe(1);
    expect(provider.groups[0].main?.title).toBe("Local Audit");

    const file = await provider.readFile("0", "audit/index.html", "/f/0/audit/index.html");
    expect(file.kind).toBe("file");
    const dirRedirect = await provider.readFile("0", "audit", "/f/0/audit");
    expect(dirRedirect).toEqual({ kind: "redirect", location: "/f/0/audit/index.html" });
    const escaped = await provider.readFile("0", "../etc/passwd", "/f/0/../etc/passwd");
    expect(escaped.kind).toBe("not_found");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FolioReportProvider delegates listing and raw HTML serving over HTTP and FallbackReportProvider recovers cleanly", async () => {
  const localDir = mkdtempSync(join(tmpdir(), "hm-fallback-local-"));
  mkdirSync(join(localDir, "fallback-run"), { recursive: true });
  writeFileSync(join(localDir, "fallback-run/report.html"), "<html><title>Local Fallback</title></html>");

  let failFolio = false;
  const folioServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (failFolio) return new Response("unavailable", { status: 503 });
      const url = new URL(req.url);
      if (url.pathname === "/api/reports") {
        return Response.json({
          reports: [
            {
              id: "rep-1",
              title: "Architecture Map",
              rel_path: "arch-map.html",
              root_label: "local-reports",
              mtime: 1796733102,
              size: 42,
            },
            {
              id: "rep-2",
              title: "Perf Summary",
              rel_path: "perf/report.html",
              root_label: "z",
              mtime: 1796733000,
              size: 55,
            },
          ],
        });
      }
      if (url.pathname === "/api/reports/rep-1/raw") {
        return new Response(
          '<html><title>Architecture Map</title><h1>OK</h1><video playsinline controls src="/api/reports/_media/0123456789abcdef01234567.mp4"></video></html>',
          {
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      }
      if (url.pathname === "/api/reports/_media/0123456789abcdef01234567.mp4") {
        if (url.searchParams.get("share") === "1") {
          return new Response(new Uint8Array([42, 43, 44]), {
            status: 200,
            headers: { "content-type": "video/mp4", "x-folio-share": "1" },
          });
        }
        const payload = new Uint8Array([9, 8, 7, 6, 5, 4]);
        if (req.headers.get("range") === "bytes=0-1") {
          return new Response(payload.subarray(0, 2), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "accept-ranges": "bytes",
              "content-range": "bytes 0-1/6",
              "content-length": "2",
            },
          });
        }
        return new Response(payload, { status: 200, headers: { "content-type": "video/mp4" } });
      }
      if (url.pathname === "/api/reports/rep-1/videos") {
        return Response.json({
          videos: [
            {
              url: "/api/reports/_media/0123456789abcdef01234567.mp4",
              share_url: "/api/reports/_media/0123456789abcdef01234567.mp4?share=1",
              label: "Inline Walkthrough",
              filename: "inline-walkthrough.mp4",
              size_bytes: 1024,
            },
          ],
        });
      }
      if (url.pathname === "/api/reports/rep-2/videos") {
        return Response.json({
          videos: [
            {
              url: "/api/reports/rep-2/media/clip.mp4",
              share_url: "/api/reports/rep-2/media/clip.mp4?share=1",
              label: "Perf Clip",
              filename: "perf-clip.webm",
              size: 2048,
            },
          ],
        });
      }
      if (url.pathname === "/api/reports/rep-2/media/clip.mp4") {
        if (url.searchParams.get("share") === "1") {
          return new Response(new Uint8Array([55, 56]), {
            status: 200,
            headers: { "content-type": "video/mp4", "x-folio-share": "1" },
          });
        }
        const payload = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);
        const range = req.headers.get("range");
        if (range === "bytes=2-5") {
          return new Response(payload.subarray(2, 6), {
            status: 206,
            headers: {
              "content-type": "video/mp4",
              "accept-ranges": "bytes",
              "content-range": "bytes 2-5/8",
              "content-length": "4",
            },
          });
        }
        return new Response(payload, {
          status: 200,
          headers: { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": "8" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  try {
    const baseUrl = `http://127.0.0.1:${folioServer.port}`;
    let fallbacks = 0;
    const provider = createReportProvider({
      env: { HM_FOLIO_URL: baseUrl, HM_REPORT_ROOTS: localDir },
      timeoutMs: 2000,
      onFallback: () => { fallbacks++; },
    });
    expect(provider).toBeInstanceOf(FallbackReportProvider);

    // 1. Folio reachable: serves from Folio without hitting local roots.
    await provider.refresh();
    expect(provider.source).toBe("folio");
    expect(provider.roots.map((r) => [r.id, r.label])).toEqual([["f0", "local-reports"], ["f1", "z"]]);
    expect(provider.groups.length).toBe(2);
    expect(provider.groups[0].name).toBe("Architecture Map");
    expect(provider.groups[0].mtime).toBe(1796733102 * 1000);
    expect(provider.groups[1].name).toBe("perf");
    expect(provider.groups[1].main?.title).toBe("Perf Summary");

    const raw = await provider.readFile("f0", "arch-map.html", "/f/f0/arch-map.html");
    expect(raw.kind).toBe("content");
    if (raw.kind === "content") {
      const decoded = new TextDecoder().decode(raw.bytes);
      expect(decoded).toContain("<h1>OK</h1>");
      expect(decoded).toContain('src="/f/_folio_media/0123456789abcdef01234567.mp4"');
      // Prepared-HTML cache hit skips re-fetching raw HTML from Folio.
      const hit = await provider.readFile("f0", "arch-map.html", "/f/f0/arch-map.html", {
        hasPreparedHtml: (k) => k === raw.cacheKey,
      });
      expect(hit).toEqual({ kind: "prepared_hit", etag: raw.etag, cacheKey: raw.cacheKey });
      // Matching If-None-Match returns not_modified immediately.
      const notMod = await provider.readFile("f0", "arch-map.html", "/f/f0/arch-map.html", {
        ifNoneMatch: raw.etag,
      });
      expect(notMod).toEqual({ kind: "not_modified", etag: raw.etag });
    }

    // Folio-extracted _media asset streams through /f/_folio_media/<hash>.mp4 with Range forwarding.
    const folioMedia = await provider.readFile(
      "_folio_media",
      "0123456789abcdef01234567.mp4",
      "/f/_folio_media/0123456789abcdef01234567.mp4",
      { range: "bytes=0-1", method: "GET" },
    );
    expect(folioMedia.kind).toBe("stream");
    if (folioMedia.kind === "stream") {
      expect(folioMedia.response.status).toBe(206);
      expect(folioMedia.response.headers.get("content-range")).toBe("bytes 0-1/6");
      expect(new Uint8Array(await folioMedia.response.arrayBuffer())).toEqual(new Uint8Array([9, 8]));
    }
    expect(await provider.readFile("_folio_media", "not-a-hash.mp4", "/f/_folio_media/not-a-hash.mp4")).toEqual({
      kind: "not_found",
      message: "not found",
    });

    // Sidecar video asset under perf/ streams via Folio's /api/reports/{id}/{*asset} with Range forwarding.
    const sidecar = await provider.readFile("f1", "perf/media/clip.mp4", "/f/f1/perf/media/clip.mp4", {
      range: "bytes=2-5",
      method: "GET",
    });
    expect(sidecar.kind).toBe("stream");
    if (sidecar.kind === "stream") {
      expect(sidecar.response.status).toBe(206);
      expect(sidecar.response.headers.get("content-range")).toBe("bytes 2-5/8");
      expect(new Uint8Array(await sidecar.response.arrayBuffer())).toEqual(new Uint8Array([2, 3, 4, 5]));
    }

    // ?share=1 forwards to Folio for both _folio_media and sidecar assets.
    const mediaShare = await provider.readFile(
      "_folio_media",
      "0123456789abcdef01234567.mp4",
      "/f/_folio_media/0123456789abcdef01234567.mp4",
      { method: "GET", share: true },
    );
    expect(mediaShare.kind).toBe("stream");
    if (mediaShare.kind === "stream") {
      expect(mediaShare.response.headers.get("x-folio-share")).toBe("1");
      expect(new Uint8Array(await mediaShare.response.arrayBuffer())).toEqual(new Uint8Array([42, 43, 44]));
    }
    const sidecarShare = await provider.readFile("f1", "perf/media/clip.mp4", "/f/f1/perf/media/clip.mp4", {
      method: "GET",
      share: true,
    });
    expect(sidecarShare.kind).toBe("stream");
    if (sidecarShare.kind === "stream") {
      expect(sidecarShare.response.headers.get("x-folio-share")).toBe("1");
      expect(new Uint8Array(await sidecarShare.response.arrayBuffer())).toEqual(new Uint8Array([55, 56]));
    }

    // listVideos rewrites Folio _media and sidecar URLs into /f/... paths.
    const rep1Videos = await provider.listVideos("f0", "arch-map.html");
    expect(rep1Videos).toEqual([
      {
        url: "/f/_folio_media/0123456789abcdef01234567.mp4",
        share_url: "/f/_folio_media/0123456789abcdef01234567.mp4?share=1",
        label: "Inline Walkthrough",
        filename: "inline-walkthrough.mp4",
        size: 1024,
      },
    ]);
    const rep2Videos = await provider.listVideos("f1", "perf/report.html");
    expect(rep2Videos).toEqual([
      {
        url: "/f/f1/perf/media/clip.mp4",
        share_url: "/f/f1/perf/media/clip.mp4?share=1",
        label: "Perf Clip",
        filename: "perf-clip.mp4",
        size: 2048,
      },
    ]);
    expect(await provider.listVideos("f0", "missing.html")).toBeNull();
    // Path traversal is blocked before hitting Folio.
    expect(await provider.readFile("f1", "perf/../../etc/passwd", "/f/f1/perf/../../etc/passwd")).toEqual({
      kind: "not_found",
      message: "not found",
    });

    const detail = await provider.groupDetail(provider.groups[1].key);
    expect(detail?.docs.length).toBe(1);

    // 2. Folio returns 503: falls back cleanly to local roots.
    failFolio = true;
    await provider.refresh();
    expect(provider.source).toBe("local");
    expect(fallbacks).toBe(1);
    expect(provider.groups.map((g) => g.name)).toEqual(["fallback-run"]);

    // Repeated failures during the same outage do not spam onFallback.
    await provider.refresh();
    expect(fallbacks).toBe(1);

    // 3. Folio comes back up: resumes serving from Folio.
    failFolio = false;
    await provider.refresh();
    expect(provider.source).toBe("folio");
    expect(provider.groups.length).toBe(2);

    // 4. Hard connection refusal (stopped server): falls back cleanly to local roots.
    folioServer.stop(true);
    await provider.refresh();
    expect(provider.source).toBe("local");
    expect(fallbacks).toBe(2);
    expect(provider.groups[0].main?.title).toBe("Local Fallback");
  } finally {
    folioServer.stop(true);
    rmSync(localDir, { recursive: true, force: true });
  }
});

test("FolioReportProvider returns not_found for unknown files", async () => {
  const folio = new FolioReportProvider({ baseUrl: "http://127.0.0.1:1" });
  expect(await folio.readFile("f0", "missing.html", "/f/f0/missing.html")).toEqual({
    kind: "not_found",
    message: "not found",
  });
});
