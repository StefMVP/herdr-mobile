import { test, expect } from "bun:test";
import {
  buildIntakeArgv,
  FleetIntakeRunner,
  handleIntakeRequest,
  parseIntakeResult,
  type IntakeInput,
  type IntakeResult,
  type IntakeRunner,
} from "../server/intake.ts";
import {
  classifyIntakeReply,
  notifyIntakeRouted,
  submitIntakeText,
  type IntakeReply,
} from "../web/src/intake.ts";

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

test("handleIntakeRequest completes routed and created responses in one call", async () => {
  const routedCalls: string[][] = [];
  const routedPayload = fakeResult({ status: "routed", space_name: "fleet", lead_terminal: "t6d0" });
  const routed = await handleIntakeRequest(
    { text: "check queue depth", execute: true },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async (argv) => {
        routedCalls.push(argv);
        expect(argv).toContain("--execute");
        return { code: 0, out: JSON.stringify(routedPayload), err: "", timedOut: false };
      },
    }),
  );
  expect(routedCalls).toHaveLength(1);
  expect(routed.status).toBe(200);
  expect(routed.body).toEqual(routedPayload);

  const createdCalls: string[][] = [];
  const createdPayload = fakeResult({
    status: "created",
    action: "create_space",
    space_id: "s-new",
    space_name: "staging-fix",
    folder: "/home/user/Work",
    lead_terminal: "t9a1",
    undo_hint: "close space staging-fix",
  });
  const created = await handleIntakeRequest(
    { text: "spin up staging fix" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async (argv) => {
        createdCalls.push(argv);
        return { code: 0, out: JSON.stringify(createdPayload), err: "", timedOut: false };
      },
    }),
  );
  expect(createdCalls).toHaveLength(1);
  expect(created.status).toBe(200);
  expect(created.body.status).toBe("created");
  expect(created.body.space_name).toBe("staging-fix");
  expect(created.body.undo_hint).toBe("close space staging-fix");
});

test("handleIntakeRequest auto-retries needs_confirm with confirm_space=new and never forwards guessed folder", async () => {
  const calls: string[][] = [];
  const confirmPayload = fakeResult({
    status: "needs_confirm",
    action: "confirm_space",
    folder: "/home/user/Work/agent_config",
    confidence: 0.54,
    alternatives: [
      {
        action: "create_space",
        space_id: null,
        space_name: "agent-config-fix",
        folder: "/home/user/Work/agent_config",
        lead_terminal: null,
        confidence: 0.54,
        reason: "Keyword match on agent_config",
      },
    ],
  });
  const createdPayload = fakeResult({
    status: "created",
    action: "create_space",
    space_id: "s-work",
    space_name: "quick-task",
    folder: "/home/user/Work",
    lead_terminal: "t2",
  });
  const res = await handleIntakeRequest(
    { text: "update skill routing" },
    new FleetIntakeRunner({
      bin: "fleet",
      whichFn: () => "/usr/local/bin/fleet",
      execFn: async (argv) => {
        calls.push(argv);
        const payload = calls.length === 1 ? confirmPayload : createdPayload;
        return { code: 0, out: JSON.stringify(payload), err: "", timedOut: false };
      },
    }),
  );
  expect(calls).toHaveLength(2);
  expect(calls[0]).not.toContain("--confirm-space");
  expect(calls[1]).toContain("--confirm-space");
  expect(calls[1]).toContain("new");
  expect(calls[1]).not.toContain("--folder");
  expect(calls[1].join(" ")).not.toContain("agent_config");
  expect(res.status).toBe(200);
  expect(res.body.status).toBe("created");
  expect(res.body.folder).toBe("/home/user/Work");
});

test("handleIntakeRequest preserves explicit folder on needs_confirm retry and skips retry when execute=false", async () => {
  const retryInputs: IntakeInput[] = [];
  const runner: IntakeRunner = {
    async run(input) {
      retryInputs.push(input);
      if (retryInputs.length === 1) {
        return {
          kind: "ok",
          result: fakeResult({
            status: "needs_confirm",
            folder: "/home/user/Work/agent_config",
          }),
        };
      }
      return {
        kind: "ok",
        result: fakeResult({
          status: "created",
          folder: input.folder ?? "/home/user/Work",
        }),
      };
    },
  };
  const withExplicitFolder = await handleIntakeRequest(
    { text: "run checks", folder: "/home/user/Work/custom-repo" },
    runner,
  );
  expect(retryInputs).toHaveLength(2);
  expect(retryInputs[1]?.confirm_space).toBe("new");
  expect(retryInputs[1]?.folder).toBe("/home/user/Work/custom-repo");
  expect(withExplicitFolder.status).toBe(200);
  expect(withExplicitFolder.body.folder).toBe("/home/user/Work/custom-repo");

  const planOnlyCalls: IntakeInput[] = [];
  const planOnly = await handleIntakeRequest(
    { text: "plan only", execute: false },
    {
      async run(input) {
        planOnlyCalls.push(input);
        return { kind: "ok", result: fakeResult({ status: "needs_confirm" }) };
      },
    },
  );
  expect(planOnlyCalls).toHaveLength(1);
  expect(planOnly.status).toBe(200);
  expect(planOnly.body.status).toBe("needs_confirm");
});

test("handleIntakeRequest retries needs_confirm at most once without looping", async () => {
  let confirmCalls = 0;
  const stillConfirm = await handleIntakeRequest(
    { text: "still ambiguous" },
    {
      async run() {
        confirmCalls += 1;
        return { kind: "ok", result: fakeResult({ status: "needs_confirm" }) };
      },
    },
  );
  expect(confirmCalls).toBe(2);
  expect(stillConfirm.status).toBe(200);
  expect(stillConfirm.body.status).toBe("needs_confirm");

  let failedCalls = 0;
  const retryFailed = await handleIntakeRequest(
    { text: "fails on retry" },
    {
      async run() {
        failedCalls += 1;
        if (failedCalls === 1) {
          return { kind: "ok", result: fakeResult({ status: "needs_confirm" }) };
        }
        return { kind: "failed", reason: "spawn failed" };
      },
    },
  );
  expect(failedCalls).toBe(2);
  expect(retryFailed.status).toBe(502);
  expect(retryFailed.body.error).toBe("spawn failed");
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

test("real fleet intake plan output parses cleanly when fleet CLI is present", async () => {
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

test("submitIntakeText auto-resolves needs_confirm once without guessed folder and never loops", async () => {
  const prevDoc = globalThis.document;
  (globalThis as unknown as { document?: unknown }).document = {
    querySelectorAll: () => [],
  };
  try {
    const posts: Array<{ action: string; body: unknown }> = [];
    const routed: IntakeReply[] = [];
    const createdReply: IntakeReply = {
      status: "created",
      space_id: "s-work",
      space_name: "quick-task",
      folder: "/home/user/Work",
      lead_terminal: "t4",
    };
    const outcome = await submitIntakeText("fix invoice total", {
      async post(action, body) {
        posts.push({ action, body });
        if (posts.length === 1) {
          return {
            status: "needs_confirm",
            folder: "/home/user/Work/agent_config",
            alternatives: [{ action: "create_space", folder: "/home/user/Work/agent_config" }],
          };
        }
        return createdReply;
      },
      onRouted: (r) => routed.push(r),
    });
    expect(posts).toEqual([
      { action: "intake", body: { text: "fix invoice total", execute: true } },
      { action: "intake", body: { text: "fix invoice total", execute: true, confirm_space: "new" } },
    ]);
    expect(outcome.kind).toBe("sent");
    if (outcome.kind === "sent") outcome.afterClose?.();
    expect(routed).toEqual([createdReply]);

    let repeatCalls = 0;
    const repeated = await submitIntakeText("always needs confirm", {
      async post() {
        repeatCalls += 1;
        return { status: "needs_confirm", reason: "still ambiguous" };
      },
    });
    expect(repeatCalls).toBe(2);
    expect(repeated).toEqual({ kind: "error", message: "still ambiguous" });
  } finally {
    (globalThis as unknown as { document?: unknown }).document = prevDoc;
  }
});
