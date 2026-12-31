import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GuidanceBroker,
  guidanceLaunchEnvironment,
  guidanceTarget,
  requestGuidance,
} from "./guidance.ts";
import {
  workerInteractionsService,
  installWorkerInteractions,
  type WorkerInteractionsService,
} from "../shared/foreground-tasks.ts";
import { GUIDANCE_ENV } from "../shared/guidance-contract.ts";
import guidanceWorker, { upstreamGuidance } from "./guidance-worker.ts";
import { currentGuidanceScope, rebindGuidance } from "./guidance-binding.ts";
import { guidanceRebinding } from "./guidance.ts";
import { installGuidance } from "./guidance-extension.ts";

// The Nix check supplies the SDK and render fixtures. Load source-relative TS
// siblings and JSON imports without Pi's extension loader.
registerHooks({
  load(url, context, next) {
    return next(
      url,
      url.endsWith(".json") ? { ...context, importAttributes: { type: "json" } } : context,
    );
  },
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.endsWith(".js") && (specifier.startsWith(".") || specifier.startsWith("/")))
        return next(specifier.slice(0, -3) + ".ts", context);
      throw error;
    }
  },
});

function harness(sessionId: string) {
  const tools = new Map<string, any>(),
    handlers = new Map<string, Function[]>(),
    entries: any[] = [],
    messages: any[] = [];
  const ctx: any = {
    mode: "tui",
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => entries },
  };
  const pi: any = {
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data });
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    sendMessage(message: any) {
      messages.push(message);
    },
    on(name: string, fn: Function) {
      handlers.set(name, [...(handlers.get(name) ?? []), fn]);
    },
  };
  return {
    pi,
    ctx,
    tools,
    messages,
    async event(name: string) {
      const event = {};
      for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
    },
  };
}
function inbox() {
  const queue: any[] = [],
    waiters: Function[] = [];
  return {
    put(value: any) {
      const next = waiters.shift();
      next ? next(value) : queue.push(value);
    },
    next(): Promise<any> {
      return queue.length
        ? Promise.resolve(queue.shift())
        : new Promise((resolve) => waiters.push(resolve));
    },
  };
}
const identity = (ownerSessionId: string, n = 1) => ({
  ownerSessionId,
  taskId: `task-${n}`,
  childId: `child-${n}`,
  attempt: 1,
  workerEpoch: `worker-${n}`,
});

async function setup(t: any, jobs?: import("./guidance.ts").ParentJobHandler) {
  const root = await mkdtemp(join(tmpdir(), "guidance-integration-")),
    savedEnv = process.env[GUIDANCE_ENV];
  delete process.env[GUIDANCE_ENV];
  const owner = harness("owner"),
    notices = inbox();
  installGuidance(owner.pi, root, (_ctx, record) => notices.put(record), jobs);
  await owner.event("session_start");
  const worker = harness("worker-session");
  process.env[GUIDANCE_ENV] = guidanceLaunchEnvironment(identity("owner"))[GUIDANCE_ENV];
  guidanceWorker(worker.pi);
  await worker.event("session_start");
  t.after(async () => {
    await worker.event("session_shutdown");
    await owner.event("session_shutdown");
    if (savedEnv === undefined) delete process.env[GUIDANCE_ENV];
    else process.env[GUIDANCE_ENV] = savedEnv;
    await rm(root, { recursive: true, force: true });
  });
  const execute = (
    h: ReturnType<typeof harness>,
    name: string,
    params: any,
    signal?: AbortSignal,
  ) => h.tools.get(name).execute("tool-call", params, signal, undefined, h.ctx);
  return { owner, worker, notices, execute, root };
}

test("native full child job tools use their authenticated guidance binding", async (t) => {
  const saved = { ...process.env },
    calls: string[] = [];
  t.after(() => {
    process.env = saved;
  });
  const f = await setup(t, async (scope, _id, params) => {
    assert.equal(scope.childId, "child-1");
    calls.push(params.action);
    return {
      content: [],
      details: {
        action: params.action,
        job_id: params.job_id,
        status: params.action === "start" ? "running" : "completed",
      },
    };
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  process.env.AGENTSH_CHILD_CAPABILITY = "fixture-child";
  process.env.PI_CODING_AGENT_DIR = f.root;
  const { default: backgroundJob, supervisedLaunch } = await import("../background-job/index.ts");
  Object.assign(f.worker.ctx, { cwd: f.root, isIdle: () => false });
  const { installQuietState } = await import("../shared/quiet-state.ts");
  const quiet = installQuietState(f.worker.pi);
  backgroundJob(f.worker.pi);
  await f.worker.event("session_start");
  assert.equal(
    quiet.enqueue(f.worker.ctx, { kind: "job", id: `job-${"a".repeat(24)}`, completion: true }),
    true,
  );
  const jobId = `job-${"a".repeat(24)}`,
    watchId = `watch-${"b".repeat(24)}`;
  const requests = [
    { action: "start", command: ":" },
    ...["status", "output", "cancel", "reap"].map((action) => ({ action, job_id: jobId })),
    { action: "adopt", pid: process.pid, log_path: join(f.root, "log") },
    { action: "signal", job_id: jobId, signal: "SIGTERM" },
    { action: "watch", log_path: join(f.root, "log"), patterns: [{ name: "x", match: "x" }] },
    { action: "events", watch_id: watchId },
    { action: "ack", watch_id: watchId, through_sequence: 0 },
    { action: "unwatch", watch_id: watchId },
    ...["list", "yield", "watches"].map((action) => ({ action })),
  ];
  for (const params of requests) {
    const result = await f.worker.tools
      .get("background_job")
      .execute(params.action, params, undefined, undefined, f.worker.ctx);
    assert.equal(result.details.action, params.action);
  }
  f.worker.ctx.isIdle = () => true;
  await f.worker.event("agent_settled");
  t.mock.timers.tick(1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.worker.messages.length, 0);
  delete process.env[GUIDANCE_ENV];
  assert.throws(() => supervisedLaunch({} as any, f.root, "unverified"));
  assert.deepEqual(
    calls,
    requests.map((params) => params.action),
  );
});

test("direct and escalated guidance share the worker runtime epoch", async (t) => {
  const { worker, owner, notices, execute } = await setup(t);
  const direct = execute(worker, "request_guidance", { prompt: "First direct request?" });
  const directRecord = await notices.next();
  await execute(owner, "guidance", {
    operation: "reply",
    target: guidanceTarget(directRecord),
    replyId: "before-escalation",
    guidance: "Direct guidance works.",
  });
  await direct;

  const root = await mkdtemp(join(tmpdir(), "guidance-runtime-epoch-"));
  const forwarded = inbox();
  const middle = new GuidanceBroker(
    "middle",
    root,
    (record) => forwarded.put(record),
    upstreamGuidance(),
  );
  await middle.start();
  t.after(async () => {
    await middle.close();
    await rm(root, { recursive: true, force: true });
  });

  const child = requestGuidance(middle.bind(identity("middle", 2)), "descendant-runtime", {
    kind: "guidance",
    prompt: "Escalate this decision?",
  });
  const childRecord = await forwarded.next();
  const escalation = middle.forward(guidanceTarget(childRecord));
  const parentRecord = await notices.next();
  assert.equal(parentRecord.workerRuntimeEpoch, directRecord.workerRuntimeEpoch);
  await execute(owner, "guidance", {
    operation: "reply",
    target: guidanceTarget(parentRecord),
    replyId: "after-escalation",
    guidance: "Escalation works.",
  });
  await escalation;
  assert.equal((await child).guidance, "Escalation works.");

  const after = execute(worker, "request_guidance", { prompt: "Second direct request?" });
  const afterRecord = await notices.next();
  await execute(owner, "guidance", {
    operation: "reply",
    target: guidanceTarget(afterRecord),
    replyId: "after-direct",
    guidance: "Direct guidance still works.",
  });
  await after;
});

test(
  "registered worker guidance tool awaits real coordinator tool reply, " + "not prompt acceptance",
  async (t) => {
    const { worker, owner, notices, execute } = await setup(t);
    const waiting = execute(worker, "request_guidance", { prompt: "Which helper?" });
    const record = await notices.next();
    const listed = await execute(owner, "guidance", { operation: "list" });
    await execute(owner, "guidance", {
      operation: "reply",
      target: guidanceTarget(record),
      replyId: "reply",
      guidance: "Reuse existingHelper.",
    });
    await waiting;
    await assert.rejects(
      execute(owner, "guidance", {
        operation: "human",
        target: guidanceTarget(record),
        guidance: "model consent",
      }),
      Error,
    );
  },
);

/** Restart the owner runtime without letting it inherit the worker's binding. */
async function restartOwner(owner: ReturnType<typeof harness>) {
  const workerBinding = process.env[GUIDANCE_ENV];
  delete process.env[GUIDANCE_ENV];
  try {
    await owner.event("session_start");
  } finally {
    process.env[GUIDANCE_ENV] = workerBinding;
  }
}

test("a live worker gets guidance again after its owner restarts and rebinds it", async (t) => {
  const { worker, owner, notices, execute } = await setup(t);
  await restartOwner(owner);
  await assert.rejects(execute(worker, "request_guidance", { prompt: "Still there?" }), {
    name: "Error",
  });
  const binding = guidanceRebinding(currentGuidanceScope()!);
  assert.ok(binding);
  rebindGuidance(binding);
  assert.equal(guidanceRebinding(currentGuidanceScope()!), undefined);
  const waiting = execute(worker, "request_guidance", { prompt: "Still there?" });
  const record = await notices.next();
  await execute(owner, "guidance", {
    operation: "reply",
    target: guidanceTarget(record),
    replyId: "after-restart",
    guidance: "Yes.",
  });
  await waiting;
});

test("a worker refuses a rebinding for a different worker", async (t) => {
  await setup(t);
  const scope = currentGuidanceScope()!;
  const foreign = { socket: "/tmp/x", token: "a".repeat(64), scope: { ...scope, taskId: "other" } };
  assert.throws(() => rebindGuidance(foreign), Error);
});

for (const cancelled of [false, true])
  test(
    `actual questionnaire ${cancelled ? "human Cancel" : "success"} returns from top level ` +
      `to exact worker waiter`,
    async (t) => {
      const { default: questionnaire } = await import("../questionnaire/index.ts");
      const { worker, owner, notices, execute } = await setup(t);
      questionnaire(worker.pi);
      questionnaire(owner.pi);
      const questions = [
        {
          id: "format",
          prompt: "Which user-preferred format?",
          options: [{ value: "compact", label: "Compact" }],
          allowOther: false,
        },
      ];
      const waiting = execute(worker, "questionnaire", { questions });
      const record = await notices.next();
      assert.equal(record.input.kind, "human");
      let humanCalls = 0;
      owner.ctx.executeTool = async (name: string, params: any, options: any) => {
        assert.equal(name, "questionnaire");
        humanCalls++;
        // Simulate the root process's existing authenticated human interaction,
        // isolated from the worker process global/environment in this one-process test.
        const binding = process.env[GUIDANCE_ENV];
        delete process.env[GUIDANCE_ENV];
        const releaseRoot = installWorkerInteractions({
          mode: "headless",
          workerEpoch: "root-human-ui",
          request: async () => ({
            kind: "questionnaire",
            cancelled,
            answers: cancelled ? [] : [{ id: "format", value: "compact", wasCustom: false }],
          }),
        });
        try {
          return { isError: false, result: await execute(owner, name, params, options.signal) };
        } finally {
          process.env[GUIDANCE_ENV] = binding;
          releaseRoot();
        }
      };
      const settled = await execute(owner, "guidance", {
        operation: "human",
        target: guidanceTarget(record),
      });
      assert.equal(
        JSON.parse(settled.content[0].text).status,
        cancelled ? "cancelled" : "answered",
      );
      const result = await waiting;
      assert.equal(humanCalls, 1);
      assert.equal(result.details.cancelled, cancelled);
      if (!cancelled) assert.equal(result.details.answers[0].value, "compact");
      else {
        assert.equal(result.isError, false);
        assert.equal(result.details.cancelledByHuman, true);
      }
    },
  );

test(
  "worker questionnaire deadline releases its real coordinator waiter " +
    "without an answer or agent pause",
  async (t) => {
    const { default: questionnaire } = await import("../questionnaire/index.ts");
    const { worker, owner, notices, execute } = await setup(t);
    questionnaire(worker.pi);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const waiting = execute(worker, "questionnaire", {
      questions: [
        {
          id: "scope",
          prompt: "Which scope?",
          options: [{ value: "small", label: "Small" }],
          allowOther: false,
        },
      ],
    });
    const record = await notices.next();
    owner.ctx.executeTool = async (_name: string, _params: unknown, options: any) =>
      new Promise((resolve) => {
        options.signal.addEventListener(
          "abort",
          () =>
            resolve({
              isError: true,
              result: {
                details: { cancelled: true },
                content: [{ type: "text", text: "Questionnaire aborted" }],
              },
            }),
          { once: true },
        );
      });
    const human = execute(owner, "guidance", {
      operation: "human",
      target: guidanceTarget(record),
    });
    const rejected = assert.rejects(human);
    t.mock.timers.tick(300000);
    const result = await waiting;
    assert.equal(result.details.timedOut, true);
    assert.equal(result.details.cancelledByHuman, undefined);
    assert.deepEqual(result.details.answers, []);
    await rejected;
    const listed = JSON.parse(
      (await execute(owner, "guidance", { operation: "list" })).content[0].text,
    );
    assert.equal(listed.records[0].status, "cancelled");
    assert.equal(listed.records[0].receipt, undefined);
  },
);

test("top-level timeout is never submitted as a human answer or cancellation", async (t) => {
  const { default: questionnaire } = await import("../questionnaire/index.ts");
  const { worker, owner, notices, execute } = await setup(t);
  questionnaire(worker.pi);
  const waiting = execute(worker, "questionnaire", {
    questions: [{ id: "scope", prompt: "Which scope?", options: [], allowOther: true }],
  });
  const record = await notices.next();
  owner.ctx.executeTool = async () => ({
    isError: false,
    result: {
      content: [{ type: "text", text: "Questionnaire timed out." }],
      details: { timedOut: true, cancelled: false, answers: [] },
    },
  });
  await assert.rejects(
    execute(owner, "guidance", { operation: "human", target: guidanceTarget(record) }),
    Error,
  );
  await worker.event("session_shutdown");
  await waiting;
});

test("unavailable top-level questionnaire is not fabricated as human cancellation", async (t) => {
  const { default: questionnaire } = await import("../questionnaire/index.ts");
  const { worker, owner, notices, execute } = await setup(t);
  questionnaire(worker.pi);
  questionnaire(owner.pi);
  const waiting = execute(worker, "questionnaire", {
    questions: [{ id: "choice", prompt: "Human preference?", options: [], allowOther: true }],
  });
  const record = await notices.next();
  owner.ctx.executeTool = async (name: string, params: any) => {
    const binding = process.env[GUIDANCE_ENV];
    delete process.env[GUIDANCE_ENV];
    try {
      const result = await execute(owner, name, params);
      return { result, isError: result.isError === true };
    } finally {
      process.env[GUIDANCE_ENV] = binding;
    }
  };
  await assert.rejects(
    execute(owner, "guidance", { operation: "human", target: guidanceTarget(record) }),
  );
  owner.ctx.executeTool = async () => ({
    isError: false,
    result: {
      details: { cancelled: true, answers: [] },
      content: [{ type: "text", text: "User cancelled (untrusted legacy prose)" }],
    },
  });
  await assert.rejects(
    execute(owner, "guidance", { operation: "human", target: guidanceTarget(record) }),
  );
  const listed = await execute(owner, "guidance", { operation: "list" });
  assert.equal(JSON.parse(listed.content[0].text).records[0].status, "pending");
  await worker.event("session_shutdown");
  await waiting;
});

test(
  "resolver never intercepts permissions/root human; " +
    "stale/foreign/absent worker capability fails closed",
  async (t) => {
    const { worker } = await setup(t);
    const legacy: WorkerInteractionsService = {
      mode: "headless",
      workerEpoch: "legacy",
      async request() {
        throw new Error("Direct human fallback must not run");
      },
    };
    t.after(installWorkerInteractions(legacy));
    assert.equal(workerInteractionsService("permission"), legacy);
    assert.notEqual(workerInteractionsService("questionnaire"), legacy);
    worker.ctx.sessionManager.getSessionId = () => "foreign-session";
    assert.throws(() => workerInteractionsService("questionnaire"), { name: "Error" });
    worker.ctx.sessionManager.getSessionId = () => "worker-session";
    const saved = process.env[GUIDANCE_ENV];
    process.env[GUIDANCE_ENV] = "foreign-binding";
    assert.throws(() => workerInteractionsService("questionnaire"), { name: "Error" });
    delete process.env[GUIDANCE_ENV];
    assert.equal(
      workerInteractionsService("questionnaire"),
      legacy,
      "root keeps existing human lane",
    );
    process.env[GUIDANCE_ENV] = saved;
    await worker.event("session_shutdown");
    assert.throws(() => workerInteractionsService("questionnaire"), { name: "Error" });
  },
);

test(
  "new worker with absent owner cannot fall back " + "to a direct human or ancestor lane",
  async (t) => {
    const { execute } = await setup(t);
    process.env[GUIDANCE_ENV] = guidanceLaunchEnvironment(identity("missing-owner"))[GUIDANCE_ENV];
    const unavailable = harness("unavailable-worker");
    guidanceWorker(unavailable.pi);
    await unavailable.event("session_start");
    let legacyCalls = 0;
    t.after(
      installWorkerInteractions({
        mode: "headless",
        workerEpoch: "legacy",
        async request() {
          legacyCalls++;
          throw new Error("Direct human fallback must not run");
        },
      }),
    );
    await assert.rejects(
      execute(unavailable, "request_guidance", { prompt: "Implementation question" }),
      Error,
    );
    await assert.rejects(
      workerInteractionsService("questionnaire")!.request({
        kind: "questionnaire",
        questions: [{ id: "q", prompt: "Human preference?", options: [], allowOther: true }],
      }),
      { name: "Error" },
    );
    assert.equal(legacyCalls, 0);
    await unavailable.event("session_shutdown");
  },
);

test(
  "worker shutdown cancels actual structured promise; " + "late coordinator reply rejected",
  async (t) => {
    const { worker, owner, notices, execute } = await setup(t);
    const waiting = execute(worker, "request_guidance", { prompt: "Implementation question" });
    const record = await notices.next();
    const rejected = assert.rejects(waiting);
    await worker.event("session_shutdown");
    await rejected;
    for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
    await assert.rejects(
      execute(owner, "guidance", {
        operation: "reply",
        target: guidanceTarget(record),
        replyId: "late",
        guidance: "Too late",
      }),
      Error,
    );
  },
);
