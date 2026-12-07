// Check the running service end to end: after its last core (re)connect, did a terminal stream stay open?
// Usage: bun scripts/smoke.ts [--since <ms epoch>]. Run after a deploy or a `herdr-core server restart`.
// Exit 0: a passing core.selftest at or after --since. Exit 1: it failed or did not come in 20 s.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const i = process.argv.indexOf("--since");
const since = i > 0 ? Number(process.argv[i + 1]) : 0;
const file = join(process.env.HM_LOG_DIR ?? join(homedir(), ".cache/herdr-mobile/logs"), "events.jsonl");

function latest() {
  let text = "";
  try { text = readFileSync(file, "utf8"); } catch { return null; }
  const lines = text.trimEnd().split("\n").reverse();
  for (const l of lines) {
    if (!l.includes('"core.selftest"')) continue;
    const e = JSON.parse(l);
    return e.at >= since ? e : null;
  }
  return null;
}

const deadline = Date.now() + 20_000;
for (;;) {
  const e = latest();
  if (e?.ok) { console.log(`smoke ok: ${e.term ?? "-"} stream stayed open (${e.bytes ?? 0} bytes, ${e.ms} ms)`); process.exit(0); }
  if (e) { console.error(`smoke FAILED: ${e.why} (${e.term}). The service reconnects once; see ${file}`); process.exit(1); }
  if (Date.now() > deadline) { console.error(`smoke FAILED: no core.selftest since ${new Date(since).toISOString()} in ${file}`); process.exit(1); }
  await Bun.sleep(250);
}
