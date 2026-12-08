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
        return new Response("<html><title>Architecture Map</title><h1>OK</h1></html>", {
          headers: { "content-type": "text/html; charset=utf-8" },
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
      expect(new TextDecoder().decode(raw.bytes)).toContain("<h1>OK</h1>");
    }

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
