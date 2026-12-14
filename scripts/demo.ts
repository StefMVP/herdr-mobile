// Demo server with made-up sample data, for screenshots and for a look at the app without herdr-core.
// Usage: bun run build && bun scripts/demo.ts   (then open http://127.0.0.1:7799)
import { join } from "node:path";
import { encodeMuxFrame } from "../shared/mux.ts";

const DIST = join(import.meta.dir, "../web/dist");
const PORT = Number(process.env.HM_DEMO_PORT ?? 7799);
const now = Date.now();
const min = 60_000;

const t = (a: string, o: Record<string, unknown>) => ({
  a, name: null, title: "", cwd: "/home/user/code", live: true, st: "idle", msg: null, app: "claude-code", turn: 4, seen: 4, pin: false,
  active: Number(o.st === "working"), space: null, tab: null, role: null, parent: null, lead: false, branch: null, cols: 60, rows: 30, created: now - 90 * min, changed: now - 5 * min, ...o,
});
const terminals = [
  t("t1", { space: "s1", lead: true, st: "working", msg: "Adding checkout tests", cwd: "/home/user/code/storefront", branch: "main", changed: now - 20_000 }),
  t("t2", { space: "s1", st: "working", app: "codex", cwd: "/home/user/code/storefront/.worktrees/cart-totals", branch: "feat/cart-totals", changed: now - 2 * min }),
  t("t3", { space: "s1", st: "idle", turn: 6, seen: 6, app: "opencode", cwd: "/home/user/code/storefront/.worktrees/fix-coupon", branch: "fix/coupon-rounding", changed: now - 7 * min }),
  t("t8", { space: "s1", st: "working", cwd: "/home/user/code/storefront/.worktrees/image-cdn", branch: "perf/image-cdn", changed: now - 1 * min }),
  t("t4", { space: "s2", lead: true, st: "working", msg: "Invoice PDFs", cwd: "/home/user/code/billing-api", branch: "feat/invoice-pdf", changed: now - 1 * min }),
  t("t9", { space: "s2", st: "working", app: "codex", cwd: "/home/user/code/billing-api/.worktrees/webhooks", branch: "fix/webhook-retry", changed: now - 3 * min }),
  t("t10", { space: "s6", lead: true, st: "working", msg: "Offline mode", cwd: "/home/user/code/ios-app", branch: "feat/offline", changed: now - 4 * min }),
  t("t11", { space: "s7", lead: true, st: "working", msg: "Pricing page", cwd: "/home/user/code/marketing-site", branch: "feat/pricing", changed: now - 2 * min }),
  t("t12", { space: "s8", lead: true, st: "idle", turn: 5, seen: 5, app: "codex", msg: "Backfill finished", cwd: "/home/user/code/data-pipeline", branch: "main", changed: now - 95 * min }),
  t("t5", { space: "s3", lead: true, st: "idle", turn: 9, seen: 8, msg: "Docs site deployed to staging", cwd: "/home/user/code/docs-site", branch: "main", changed: now - 12 * min }),
  t("t7", { space: "s5", lead: true, st: "idle", turn: 2, seen: 1, app: "codex", msg: "Nightly checks done", cwd: "/home/user/code/infra", changed: now - 40 * min }),
  t("t6", { space: "s4", lead: true, st: "idle", turn: 3, seen: 3, app: "codex", msg: "Benchmarks finished", cwd: "/home/user/code/bench", branch: "main", changed: now - 3 * 3600_000 }),
];
const tab = (id: string, name: string, ...ts: string[]) => ({ id, name, root: { d: "row", c: ts.map((x) => ({ t: x })) } });
const state = {
  up: true, core: "devbox", at: now, terminals, active: { s1: 3, s2: 2, s3: 0, s4: 0, s5: 0, s6: 1, s7: 1, s8: 0 },
  spaces: [
    { id: "s1", name: "storefront", folder: "/home/user/code/storefront", tabs: [tab("a", "Checkout tests", "t1"), tab("b", "cart-totals", "t2"), tab("c", "fix-coupon", "t3"), tab("h", "image-cdn", "t8")] },
    { id: "s2", name: "billing-api", folder: "/home/user/code/billing-api", tabs: [tab("d", "Invoice PDFs", "t4"), tab("i", "webhooks", "t9")] },
    { id: "s6", name: "ios-app", folder: "/home/user/code/ios-app", tabs: [tab("j", "Offline mode", "t10")] },
    { id: "s7", name: "marketing-site", folder: "/home/user/code/marketing-site", tabs: [tab("k", "Pricing page", "t11")] },
    { id: "s8", name: "data-pipeline", folder: "/home/user/code/data-pipeline", tabs: [tab("l", "Backfill", "t12")] },
    { id: "s3", name: "docs-site", folder: "/home/user/code/docs-site", tabs: [tab("e", "Release notes", "t5")] },
    { id: "s4", name: "bench", folder: "/home/user/code/bench", tabs: [tab("f", "1", "t6")] },
    { id: "s5", name: "nightly", folder: "/home/user/code/infra", tabs: [tab("g", "Lead", "t7")] },
  ],
  bots: [
    { name: "nightly", space: "s5", unread: true, summary: "All checks pass. The API error rate is back under 0.1%.", at: now - 40 * min, outcome: "notify" },
    { name: "deps", space: "s9", unread: false, summary: "", at: 0, outcome: null },
  ],
};
const peek: Record<string, string> = {
  t1: "The cart and payment steps pass. I am adding tests for the address form next.",
  t2: "Totals now include tax per line. Running the price tests again.",
  t3: "Coupons now round to the cent. PR #42 is open.",
  t8: "Product images now load from the CDN. Measuring page weight.",
  t4: "The invoice PDF renders. Adding the line-item table.",
  t9: "Webhook retries back off up to 1 hour. 31 tests pass.",
  t10: "Cached orders show with no network. Testing sync on reconnect.",
};
const group = (k: string, n: string, r: string, title: string, m: number, d = 1, i = 0) =>
  ({ k: `0:${k}`, n, r, m: now - m, main: { p: `${k}/index.html`, k: "html", t: title }, d, i });
const reports = {
  scannedAt: now,
  roots: [{ id: "0", label: "storefront", path: "/home/user/code/storefront/reports" }],
  groups: [
    group("perf", "perf", "storefront", "Checkout speed: before and after", 25 * min, 3, 12),
    group("a11y", "a11y", "storefront", "Accessibility review of the cart", 2 * 3600_000),
    group("invoices", "invoices", "billing-api", "Invoice PDF samples", 3 * 3600_000, 2, 6),
    group("deps", "deps", "billing-api", "Dependency update plan", 5 * 3600_000, 2),
    group("offline", "offline", "ios-app", "Offline sync test matrix", 9 * 3600_000),
    group("errors", "errors", "billing-api", "Error budget for November", 26 * 3600_000),
    group("release", "release", "docs-site", "Release 2.4 notes", 3 * 86400_000, 1, 4),
  ],
};
const C = (s: string) => `\x1b[36m●\x1b[0m ${s}`, DIM = (s: string) => `\x1b[2m${s}\x1b[0m`, ADD = (s: string) => `\x1b[32m${s}\x1b[0m`;
const TRANSCRIPT = [
  "\x1b[1m> Add tests for the checkout page\x1b[0m", "",
  '<hc from="t79n checkout-worker">Landed PR #57 (30b79abc) across src/cart/totals.ts. /home/user/code/storefront/reports/checkout-worker.md</hc>', "",
  C("I read the checkout flow and verified:"),
  "- Cart line-item tax totals across USD and EUR",
  "  - Handles rounding without floating-point drift",
  "- Address validation and postal code normalization",
  "- Payment confirmation with long link https://example.com/storefront/reports/checkout/2026-12-12/summary.html", "",
  C("Update(test/checkout.test.ts)"),
  DIM("  ⎿  Added 24 lines"),
  ADD("     + test(\"keeps the cart\", async () => {"),
  ADD("     +   await pay(card(\"4242\"));"),
  ADD("     +   expect(cart.items).toHaveLength(3);"),
  ADD("     + });"), "",
  C("Bash(bun test checkout)"),
  DIM("  ⎿  12 pass, 0 fail (1.4s)"), "",
  C("The cart and payment steps pass on main (2f080980)."),
  "  Adding tests for the address form.", "",
  "\x1b[35m✻\x1b[0m Writing tests… \x1b[2m(42s)\x1b[0m", "",
].join("\r\n");
const DICTATED = "Good. Also cover a declined card, then open a PR.";
const REPLY = [
  C("Adding a declined-card test."), "",
  C("Bash(bun test checkout)"),
  DIM("  ⎿  14 pass, 0 fail (1.6s)"), "",
  C("All checkout tests pass. PR #57 is open."), "",
];
const REPORT = `<!doctype html><meta name="viewport" content="width=device-width"><style>
body{font:15px/1.5 -apple-system,system-ui,sans-serif;margin:0;padding:20px;color:#1c1c1e;background:#fff}h1{font-size:22px;margin:0 0 4px}p{color:#6e6e73;margin:0 0 18px}
.k{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:22px}.k div{background:#f2f2f7;border-radius:12px;padding:12px}.k b{display:block;font-size:24px}.k small{color:#6e6e73}
.r{display:grid;grid-template-columns:72px 1fr 52px;align-items:center;gap:8px;margin:10px 0;font-size:13px}.r i{display:block;height:10px;border-radius:5px}
.a{background:#d1d1d6}.b{background:#30a46c}h2{font-size:15px;margin:20px 0 6px}li{margin:4px 0}</style>
<h1>Checkout speed</h1><p>Before and after the image CDN change, 50 runs each.</p>
<div class="k"><div><b>-38%</b><small>Time to interactive</small></div><div><b>-412 KB</b><small>Page weight</small></div></div>
<div class="r"><span>Cart</span><i class="a" style="width:90%"></i><span>2.1 s</span></div>
<div class="r"><span></span><i class="b" style="width:55%"></i><span>1.3 s</span></div>
<div class="r"><span>Address</span><i class="a" style="width:70%"></i><span>1.6 s</span></div>
<div class="r"><span></span><i class="b" style="width:46%"></i><span>1.1 s</span></div>
<div class="r"><span>Payment</span><i class="a" style="width:80%"></i><span>1.9 s</span></div>
<div class="r"><span></span><i class="b" style="width:50%"></i><span>1.2 s</span></div>
<h2>Changes</h2><ul><li>Product images load from the CDN at the size shown.</li><li>The payment form loads after the cart paints.</li></ul>`;

const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
const demoMe = {
  login: "demo@example.com",
  device: "phone",
  core: "devbox",
  up: true,
  home: null,
  links: [],
  features: { app: true, dictate: true, botRead: true, intake: true },
  defaults: { notifications: "all" as const, terminalView: "clean" as const, inboxReportsLimit: 5 },
};
for (const term of terminals) {
  const p = peek[String(term.a)];
  if (p) (term as Record<string, unknown>).peek = p;
}
const demoActionLog: Array<{ path: string; body: unknown }> = [];
const recordDemoAction = (path: string, body: unknown) => {
  demoActionLog.push({ path, body });
  if (demoActionLog.length > 64) demoActionLog.shift();
};

Bun.serve<{ timer?: Timer }>({
  hostname: "127.0.0.1", port: PORT,
  async fetch(req, server) {
    const p = new URL(req.url).pathname;
    if (p === "/ws/mux") return server.upgrade(req, { data: {} }) ? undefined : new Response("upgrade", { status: 400 });
    if (p === "/api/state") return json(state);
    if (p === "/api/me") return json(demoMe);
    if (p === "/api/diag") return json({ now: Date.now(), uptimeSec: 120, wsClients: 1, coreUp: true, logPolicy: { maxFiles: 3, maxBytes: 2 * 1024 * 1024, maxAgeDays: 7 }, events: [{ at: Date.now() - 4000, ev: "ws.open", conn: 1, device: "phone" }, { at: Date.now() - 1200, ev: "ws.attach", conn: 1, term: "t1", ms: 3.4, history: 400, ok: true }] });
    if (p === "/api/reports") return json(reports);
    if (p === "/api/reports/videos") {
      const u = new URL(req.url);
      const rel = u.searchParams.get("p") ?? "";
      if (rel === "perf/index.html") {
        return json({
          videos: [
            {
              url: "/f/0/perf/checkout-demo.mp4",
              share_url: "/f/0/perf/checkout-demo.mp4?share=1",
              label: "Checkout Speed Demo",
              filename: "checkout-speed-demo.mp4",
              size: 1_800_000,
            },
          ],
        });
      }
      if (rel === "invoices/index.html") {
        return json({
          videos: [
            {
              url: "/f/0/invoices/before.mp4",
              share_url: "/f/0/invoices/before.mp4?share=1",
              label: "Before Fix",
              filename: "before-fix.mp4",
              size: 1_200_000,
            },
            {
              url: "/f/0/invoices/after.mp4",
              share_url: "/f/0/invoices/after.mp4?share=1",
              label: "After Fix",
              filename: "after-fix.mp4",
              size: 2_400_000,
            },
          ],
        });
      }
      return json({ videos: [] });
    }
    if (p === "/api/folders") return json({
      recent: [{ path: "/home/user/code/storefront", name: "storefront" }, { path: "/home/user/code/ios-app", name: "ios-app" }],
      projects: [{ path: "/home/user/code/billing-api", name: "billing-api" }, { path: "/home/user/code/docs-site", name: "docs-site" }],
    });
    if (p === "/api/read") {
      const tid = new URL(req.url).searchParams.get("t") ?? "t1";
      const linesParam = new URL(req.url).searchParams.get("lines");
      const linesReq = linesParam !== null && linesParam !== "" ? Number(linesParam) : 0;
      const term = terminals.find((x) => x.a === tid);
      const olderPrefix = linesReq > 0
        ? [
            "> Earlier architecture check before checkout tests",
            "● Read 2 files, ran 1 shell command",
            "- Confirmed zero regressions in shipping calculator",
            "- Verified tax table seed in fixtures/rates.json",
            "",
          ].join("\n")
        : "";
      const how = linesReq > 0 ? "stitched" : "screen";
      if (term?.app === "codex") {
        return json({
          how,
          complete: true,
          text: olderPrefix + [
            "› Fix cart tax rounding and verify checkout tests",
            "",
            '<hc from="t78q tax-audit">Completed rounding check across 140 fixtures. /home/user/code/storefront/reports/tax-audit.md</hc>',
            '› [fleet-signal] {"kind":"event-wake","summary":"watch w-1 (job:q1212-tax) -> completed: exit=0"}',
            "    ▸ Read totals.ts",
            "",
            "• Edited src/cart/totals.ts (+4 -2)",
            "    18 -  return Math.round(subtotal * rate);",
            "    18 +  return Math.round(subtotal * rate * 100) / 100;",
            "    + Show details",
            "    ▸ Ran 2 commands",
            "",
            "• Totals now include per-line tax on t78q and all 14 checkout tests pass (5f946820f2).",
            "",
            "• Waiting for background terminal (1m 12s • esc to interrupt) · 2 background terminals running · /ps to view",
            "⚠ weekly limit: 23% left · resets at 10:37 PM on 18 Dec · /status",
            "› Ask Codex to do anything",
            "  GPT-6.3-Astra medium · ~/code/storefront",
            "  ← for agents · ? for shortcuts",
          ].join("\n"),
        });
      }
      return json({ how, complete: true, text: olderPrefix + TRANSCRIPT.replace(/\x1b\[[0-9;]*m/g, "") });
    }
    if (p === "/api/_demo_log") return json(demoActionLog);
    if (p === "/api/_demo_log/reset" && req.method === "POST") {
      demoActionLog.length = 0;
      return json({ ok: true });
    }
    if (p === "/api/put") {
      const b = await req.json().catch(() => ({})) as Record<string, unknown>;
      const safeName = String(b.name ?? "demo-photo.jpg").replace(/[^a-zA-Z0-9._-]/g, "_") || "demo-photo.jpg";
      const outPath = `/tmp/${safeName}`;
      recordDemoAction(p, { terminal: b.terminal, name: safeName, bytes: typeof b.data === "string" ? b.data.length : 0 });
      return json({ path: outPath });
    }
    if (p === "/api/keys" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      recordDemoAction(p, b);
      return json({ ok: true });
    }
    if (p === "/api/send" && req.method === "POST") {
      const b = await req.json().catch(() => ({}));
      recordDemoAction(p, b);
      return json({ ok: true });
    }
    if (p === "/api/intake/photo" && req.method === "POST") {
      const b = await req.json().catch(() => ({})) as Record<string, unknown>;
      const safeName = String(b.name ?? "demo-photo.jpg").replace(/[^a-zA-Z0-9._-]/g, "_") || "demo-photo.jpg";
      const outPath = `/tmp/${safeName}`;
      recordDemoAction(p, { name: safeName, bytes: typeof b.data === "string" ? b.data.length : 0 });
      return json({ path: outPath });
    }
    if (p === "/api/dictate") return (await req.arrayBuffer(), await Bun.sleep(600), json({ text: DICTATED }));
    if (p === "/api/intake" && req.method === "POST") {
      const b = await req.json().catch(() => ({})) as Record<string, unknown>;
      recordDemoAction(p, b);
      const text = String(b.text ?? "").trim();
      const confirmSpace = typeof b.confirm_space === "string" ? b.confirm_space : "";
      if (confirmSpace === "new") {
        const folder = typeof b.folder === "string" && b.folder ? b.folder : "/home/user/code/billing-api";
        return json({ status: "created", action: "create_space", space_id: "s2", space_name: "invoice-fix", folder, lead_terminal: "t4", client: null, confidence: 1.0, reason: "Confirmed new space", router_source: "confirm", alternatives: [], undo_hint: "Close invoice-fix" });
      }
      if (confirmSpace) {
        const sp = state.spaces.find((s) => s.id === confirmSpace || s.name === confirmSpace) ?? state.spaces[0];
        const lead = terminals.find((x) => x.space === sp.id && x.lead)?.a ?? "t1";
        return json({ status: "routed", action: "append_existing", space_id: sp.id, space_name: sp.name, folder: sp.folder, lead_terminal: lead, client: null, confidence: 0.99, reason: "Confirmed by user", router_source: "confirm", alternatives: [], undo_hint: null });
      }
      if (/ambiguous|unsure|invoice|billing or/i.test(text)) {
        return json({
          status: "needs_confirm", action: "append_existing", space_id: "s1", space_name: "storefront", folder: "/home/user/code/storefront", lead_terminal: "t1", client: null, confidence: 0.54, reason: "Multiple spaces match", router_source: "llm", undo_hint: null,
          alternatives: [
            { action: "append_existing", space_id: "s1", space_name: "storefront", folder: "/home/user/code/storefront", lead_terminal: "t1", confidence: 0.54, reason: "Checkout tests" },
            { action: "create_space", space_id: null, space_name: "invoice-fix", folder: "/home/user/code/billing-api", lead_terminal: null, confidence: 0.42, reason: "New space in billing-api" },
          ],
        });
      }
      if (/new|staging|spin up/i.test(text)) {
        return json({ status: "created", action: "create_space", space_id: "s1", space_name: "staging-fix", folder: "/home/user/code/storefront", lead_terminal: "t1", client: null, confidence: 0.91, reason: "Created new space", router_source: "llm", alternatives: [], undo_hint: "Close staging-fix" });
      }
      return json({ status: "routed", action: "append_existing", space_id: "s1", space_name: "storefront", folder: "/home/user/code/storefront", lead_terminal: "t1", client: null, confidence: 0.94, reason: "Matched storefront", router_source: "llm", alternatives: [], undo_hint: null });
    }
    if (req.method === "POST") return json({ ok: true });
    if (p.startsWith("/f/")) {
      if (p.endsWith(".mp4")) {
        const fakeMp4 = Uint8Array.from([
          0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
          0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
          0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31,
          0x00, 0x00, 0x00, 0x08, 0x6d, 0x64, 0x61, 0x74,
        ]);
        return new Response(fakeMp4, { headers: { "content-type": "video/mp4", "accept-ranges": "bytes" } });
      }
      return new Response(REPORT, { headers: { "content-type": "text/html" } });
    }
    const file = Bun.file(join(DIST, p === "/" ? "index.html" : p.slice(1)));
    return (await file.exists()) && !p.includes("..") ? new Response(file) : new Response(Bun.file(join(DIST, "index.html")));
  },
  websocket: {
    open(ws) {
      ws.sendText(JSON.stringify({ t: "me", data: demoMe }));
      ws.sendText(JSON.stringify({ t: "state", data: state }));
      const tick = Number(process.env.HM_DEMO_TICK ?? 0);
      if (tick) ws.data.timer = setInterval(() => { try { ws.sendText(JSON.stringify({ t: "state", data: { ...state, at: Date.now() } })); } catch { clearInterval(ws.data.timer); } }, tick);
    },
    message(ws, msg) {
      if (typeof msg !== "string") return;
      const m = JSON.parse(msg);
      if (m.t === "ping") {
        ws.sendText('{"t":"pong"}');
        return;
      }
      if (m.t === "attach") {
        ws.sendText(JSON.stringify({ t: "attached", id: m.id, terminal: m.terminal }));
        ws.sendBinary(encodeMuxFrame(m.id, new TextEncoder().encode(TRANSCRIPT)));
        return;
      }
      if (m.t === "paste") {
        const clean = String(m.data ?? "").replace(/\x1b\[20[01]~/g, "");
        ws.sendBinary(encodeMuxFrame(m.id, new TextEncoder().encode(`\r\n\x1b[1m> ${clean}\x1b[0m\r\n`)));
        ws.sendText(JSON.stringify({ t: "ack", req: m.req, ok: true }));
        const out = (x: string) => { try { ws.sendBinary(encodeMuxFrame(m.id, new TextEncoder().encode(x))); } catch {} };
        REPLY.forEach((line, i) => setTimeout(() => out(`\r\n${line}`), 700 + i * 260));
      }
    },
    close(ws) { clearInterval(ws.data.timer); },
  },
});
console.log(`demo on http://127.0.0.1:${PORT}`);
