// Boots scripts/demo.ts on an ephemeral port and runs `design lint ui` on /inbox and /t/t1 at 390x844.
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const designBin = Bun.which("design");
if (!designBin) {
  console.error("design CLI not found on PATH");
  process.exit(1);
}

const port = 17800 + Math.floor(Math.random() * 1000);
const demo = Bun.spawn(["bun", join(root, "scripts/demo.ts")], {
  cwd: root,
  env: { ...process.env, HM_DEMO_PORT: String(port) },
  stdout: "pipe",
  stderr: "pipe",
});

async function waitReady(url: string, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`demo server did not become ready at ${url}`);
}

const routes = ["/inbox", "/settings", "/reports", "/t/t1", "/t/t2"];
let failed = false;

try {
  await waitReady(`http://127.0.0.1:${port}/api/me`);
  for (const route of routes) {
    const url = `http://127.0.0.1:${port}${route}`;
    const proc = Bun.spawn(
      [designBin, "lint", "ui", url, "--profile", "dev-utility", "--vw", "390", "--vh", "844", "--json"],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    let summary = "";
    let errorCount = code === 0 ? 0 : 1;
    try {
      const parsed = JSON.parse(out) as { errors?: unknown[]; findings?: { severity?: string; rule?: string; message?: string }[] };
      if (Array.isArray(parsed.findings)) {
        const errs = parsed.findings.filter((f) => f.severity === "error");
        errorCount = errs.length;
        summary = `${parsed.findings.length} findings (${errs.length} errors)`;
        for (const e of errs) console.error(`  [error] ${route} ${e.rule ?? ""}: ${e.message ?? ""}`);
      } else if (Array.isArray(parsed.errors)) {
        errorCount = parsed.errors.length;
        summary = `${errorCount} errors`;
      }
    } catch {
      summary = out.trim().slice(0, 200) || err.trim().slice(0, 200);
    }
    if (errorCount > 0 || code !== 0) {
      failed = true;
      console.error(`FAIL design lint ui ${route} (exit ${code}): ${summary}`);
      if (err.trim()) console.error(err.trim());
    } else {
      console.log(`PASS design lint ui ${route} (390x844): ${summary || "0 errors"}`);
    }
  }
} finally {
  demo.kill();
  await demo.exited;
}

if (failed) process.exit(1);
