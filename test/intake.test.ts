import { test, expect } from "bun:test";
import {
  buildIntakeArgv,
  FleetIntakeRunner,
  handleIntakeRequest,
  parseIntakeResult,
  type IntakeResult,
  type IntakeRunner,
} from "../server/intake.ts";
import { buildConfirmChoices, classifyIntakeReply, notifyIntakeRouted, type IntakeReply } from "../web/src/intake.ts";

function fakeResult(overrides: Partial<IntakeResult>): IntakeResult {
  return {
    status: "routed",
    action: "send_to_lead",
    space_id: "s-fleet",
    space_name: "fleet",
    folder: "/home/user/Work/fleet",
    lead_terminal: "t6d0",
    client: "herdr-mobile",
    confidence: 0.94,
    reason: "Matched active fleet space",
    router_source: "llm",
    alternatives: [],
    undo_hint: null,
    ...overrides,
  };
}

test("buildIntakeArgv passes execute and optional flags cleanly", () => {
  expect(buildIntakeArgv("/usr/bin/fleet", { text: "fix flaky test" })).toEqual([
    "/usr/bin/fleet",
    "intake",
    "--text",
    "fix flaky test",
    "--json",
    "--execute",
  ]);
  expect(
    buildIntakeArgv("/usr/bin/fleet", {
      text: "check deploy",
      execute: false,
      confirm_space: "s1",
      folder: "/home/user/Work/fleet",
      client: "herdr-mobile",
    }),
  ).toEqual([
    "/usr/bin/fleet",
    "intake",
    "--text",
    "check deploy",
    "--json",
    "--confirm-space",
    "s1",
    "--folder",
    "/home/user/Work/fleet",
    "--client",
    "herdr-mobile",
  ]);
});

test("handleIntakeRequest validates missing or empty text", async () => {
  const runner: IntakeRunner = {
    async run() {
      throw new Error("should not run");
    },
  };
  const missing = await handleIntakeRequest({}, runner);
  expect(missing.status).toBe(400);
  expect(missing.body.status).toBe("error");
  expect(missing.body.error).toContain("text");

  const blank = await handleIntakeRequest({ text: "   " }, runner);
  expect(blank.status).toBe(400);
  expect(blank.body.status).toBe("error");
});

test("handleIntakeRequest handles routed, created, planned, and needs_confirm", async () => {
  const routedPayload = fakeResult({ status: "routed", space_name: "fleet", lead_terminal: "t6d0" });
  const routed = await handleIntakeRequest(
    { text: "check queue depth", execute: true },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async (argv) => {
        expect(argv).toContain("--execute");
        return { code: 0, out: JSON.stringify(routedPayload), err: "", timedOut: false };
      },
    }),
  );
  expect(routed.status).toBe(200);
  expect(routed.body).toEqual(routedPayload);

  const createdPayload = fakeResult({
    status: "created",
    action: "create_space",
    space_id: "s-new",
    space_name: "staging-fix",
    lead_terminal: "t9a1",
    undo_hint: "close space staging-fix",
  });
  const created = await handleIntakeRequest(
    { text: "spin up staging fix" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async () => ({ code: 0, out: JSON.stringify(createdPayload), err: "", timedOut: false }),
    }),
  );
  expect(created.status).toBe(200);
  expect(created.body.status).toBe("created");
  expect(created.body.space_name).toBe("staging-fix");
  expect(created.body.undo_hint).toBe("close space staging-fix");

  const confirmPayload = fakeResult({
    status: "needs_confirm",
    action: "confirm_space",
    confidence: 0.54,
    alternatives: [
      {
        action: "append_existing",
        space_id: "s1",
        space_name: "storefront",
        folder: "/home/user/code/storefront",
        lead_terminal: "t1",
        confidence: 0.54,
        reason: "Recent checkout work",
      },
      {
        action: "create_space",
        space_id: null,
        space_name: "invoice-fix",
        folder: "/home/user/code/billing-api",
        lead_terminal: null,
        confidence: 0.41,
        reason: "New space in billing-api",
      },
    ],
  });
  const confirm = await handleIntakeRequest(
    { text: "fix invoice total" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async () => ({ code: 0, out: JSON.stringify(confirmPayload), err: "", timedOut: false }),
    }),
  );
  expect(confirm.status).toBe(200);
  expect(confirm.body.status).toBe("needs_confirm");
  expect(confirm.body.alternatives).toHaveLength(2);
  expect(confirm.body.alternatives[0].space_name).toBe("storefront");
  expect(confirm.body.alternatives[0].action).toBe("append_existing");
  expect(confirm.body.alternatives[1].action).toBe("create_space");
});

test("FleetIntakeRunner returns clean 501 when fleet intake subcommand is missing", async () => {
  const runner = new FleetIntakeRunner({
    bin: "fleet",
    whichFn: () => "/home/user/.local/bin/fleet",
    execFn: async () => ({
      code: 2,
      out: "",
      err: "error: unrecognized subcommand 'intake'\n\nUsage: fleet <COMMAND>",
      timedOut: false,
    }),
  });
  const res = await handleIntakeRequest({ text: "route this" }, runner);
  expect(res.status).toBe(501);
  expect(res.body.status).toBe("error");
  expect(res.body.error).toContain("not yet available");
});

test("FleetIntakeRunner returns 501 when fleet binary is absent and 502 on error/timeout", async () => {
  const missingBin = await handleIntakeRequest(
    { text: "route this" },
    new FleetIntakeRunner({ bin: "fleet", whichFn: () => null }),
  );
  expect(missingBin.status).toBe(501);
  expect(missingBin.body.status).toBe("error");

  const timedOut = await handleIntakeRequest(
    { text: "route this" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async () => ({ code: 137, out: "", err: "", timedOut: true }),
    }),
  );
  expect(timedOut.status).toBe(502);
  expect(timedOut.body.error).toContain("timed out");

  const errJson = await handleIntakeRequest(
    { text: "route this" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async () => ({
        code: 1,
        out: JSON.stringify(fakeResult({ status: "error", reason: "no spaces available", error: "no spaces available" })),
        err: "",
        timedOut: false,
      }),
    }),
  );
  expect(errJson.status).toBe(502);
  expect(errJson.body.status).toBe("error");
  expect(errJson.body.error).toBe("no spaces available");
});

test("real fleet intake plan output parses cleanly into confirm choices when fleet CLI is present", async () => {
  const fleetBin = Bun.which(process.env.HM_FLEET ?? "fleet");
  if (!fleetBin) return;
  const proc = Bun.spawn([fleetBin, "intake", "--text", "brainstorm Q3 roadmap", "--no-llm", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    stdin: "ignore",
  });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  expect(code).toBe(0);
  const parsed = parseIntakeResult(JSON.parse(out));
  expect(parsed).not.toBeNull();
  expect(parsed!.status).toBe("planned");
  const choices = buildConfirmChoices({ ...parsed!, status: "needs_confirm" });
  expect(choices.length).toBeGreaterThan(0);
});

test("notifyIntakeRouted invokes row-glow callback without creating a receipt popup", () => {
  const routed: IntakeReply[] = [];
  const reply: IntakeReply = {
    status: "routed",
    space_id: "s1",
    space_name: "storefront",
    lead_terminal: "t1",
  };
  // Works in headless test runtime without DOM receipt elements.
  const prevDoc = globalThis.document;
  (globalThis as unknown as { document?: unknown }).document = {
    querySelectorAll: () => [],
  };
  try {
    notifyIntakeRouted(reply, { onRouted: (r) => routed.push(r) });
  } finally {
    (globalThis as unknown as { document?: unknown }).document = prevDoc;
  }
  expect(routed).toEqual([reply]);
});

test("classifyIntakeReply maps completed, needs_confirm, error, and invalid payloads cleanly", () => {
  const routed = fakeResult({ status: "routed" });
  expect(classifyIntakeReply(routed)).toEqual({ kind: "completed", reply: routed });

  const confirm = fakeResult({ status: "needs_confirm" });
  expect(classifyIntakeReply(confirm)).toEqual({ kind: "needs_confirm", reply: confirm });

  const err = fakeResult({ status: "error", error: "no match" });
  expect(classifyIntakeReply(err)).toEqual({ kind: "error", message: "no match" });

  expect(classifyIntakeReply({ status: "bogus" })).toEqual({
    kind: "error",
    message: "Unexpected routing response",
  });
});
