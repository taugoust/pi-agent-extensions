import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import backgroundSubagentExtension, {
  backgroundChildProgress,
  backgroundChildStatus,
  decorateChildResultIdentities,
  validateBackgroundOperation,
  resolveSubagentProfiles,
} from "./index.js";
import {
  BackgroundSubagentManager,
  MAX_STATE_BYTES,
  sharedBackgroundSubagentChildTracker,
  sharedBackgroundSubagentManager,
  handoffBackgroundRuntime,
} from "./background.js";
import { createSubagentChildId } from "./child-identity.js";

const jobId = "subagent-job-0123456789abcdef01234567";
const childId = "subagent-child-0123456789abcdef01234567";
const taskId = "subagent-task-0123456789abcdef01234567";
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "resume", task_id: taskId, message: "continue" }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: taskId, cwd: "/other" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: taskId, compact: "false" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: "../session" }),
  Error,
);
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "tasks", limit: 20 }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "cancel", child_id: childId }));
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "cancel", job_id: jobId, child_id: childId }),
);
assert.throws(() => validateBackgroundOperation({ operation: "cancel", child_id: "bad" }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "verify", job_id: jobId }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "verify", child_id: childId }));
assert.throws(() => validateBackgroundOperation({ operation: "verify" }), Error);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "reap",
    job_id: jobId,
    force: true,
    reason: "retain failed checks",
  }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "reap", job_id: jobId, force: false }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "reap", job_id: jobId, cleanup_worktree: true }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "reap",
    job_id: jobId,
    cleanup_worktree: false,
    force: true,
    reason: "preserve",
  }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, cleanup_worktree: "true" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ task: "not reap", cleanup_worktree: true }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, force: "false" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, force: true }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({ operation: "reap", job_id: jobId, force: false, reason: "no" }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({ operation: "status", job_id: jobId, force: true, reason: "no" }),
  Error,
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "profiles", agentScope: "user" }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "profiles", task: "unexpected" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "profiles", agentScope: "untrusted" }),
  Error,
);
assert.throws(() => validateBackgroundOperation({ operation: "list", agent: "scout" }), Error);
assert.throws(() => validateBackgroundOperation({ operation: "wait_everything" }), Error);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "prompt", child_id: childId, message: "continue" }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "prompt",
    child_id: childId,
    message: "continue",
    control_mode: "interrupt",
  }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "prompt",
    child_id: childId,
    message: "continue",
    job_id: jobId,
  }),
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      job_id: "../group",
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      task: "replacement",
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      unexpected: true,
    }),
  { name: "Error" },
);
// Exact reported resume misuse: consequential launch fields must not be ignored
// or interpreted as a fresh launch. The advertised correction is message.
const resumeMisuse = {
  operation: "resume",
  task_id: taskId,
  model: "provider/model:high",
  task: "Continue validation",
};
assert.throws(() => validateBackgroundOperation(resumeMisuse), { name: "Error" });
for (const override of [
  { agent: "scout" },
  { agentScope: "user" },
  { model: "provider/model:high" },
  { task: "continue" },
  { job_id: jobId },
  { wait_for_response: true },
]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "resume", task_id: taskId, ...override }),
    Error,
  );
}
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "resume", task_id: taskId }));
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "resume",
    task_id: taskId,
    message: "Continue validation",
    compact: false,
  }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "prompt", child_id: childId, message: "" }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      control_mode: "later",
    }),
  Error,
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "result", job_id: jobId, child_id: childId }),
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "result",
      job_id: jobId,
      child: 1,
      child_id: childId,
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      wait_for_response: "false",
    }),
  Error,
);
assert.throws(() => validateBackgroundOperation({ operation: 42 }), Error);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      control_mode: 1,
    }),
  Error,
);
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "list", limit: 50 }));
for (const limit of [0, 51, 1.5, "5", Number.NaN]) {
  assert.throws(() => validateBackgroundOperation({ operation: "list", limit }), Error);
}
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "result",
    job_id: jobId,
    child: 8,
    offset: Number.MAX_SAFE_INTEGER,
    limit: 48 * 1024,
  }),
);
for (const child of [0, 9, 1.5, "1"]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, child }),
    Error,
  );
}
for (const offset of [-1, 1.5, "0", Number.POSITIVE_INFINITY]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, offset }),
    Error,
  );
}
for (const limit of [3, 48 * 1024 + 1, 4.5, "4"]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, limit }),
    Error,
  );
}

assert.doesNotThrow(() => validateBackgroundOperation({ operation: "yield" }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "yield", job_id: jobId }));
assert.throws(() => validateBackgroundOperation({ operation: "yield", job_id: "../group" }), Error);
for (const operation of ["wait", "wait_group", "wait_any", "wait_all"]) {
  assert.throws(() => validateBackgroundOperation({ operation }), Error);
}
assert.throws(() => validateBackgroundOperation({ operation: "yield", wait_ms: 10 }), Error);

assert.equal(backgroundChildStatus({ exitCode: -1, backgroundState: "pending" }), "pending");
assert.equal(backgroundChildStatus({ exitCode: -1, backgroundState: "running" }), "running");
assert.equal(
  backgroundChildStatus({ exitCode: -1, stopReason: "aborted", backgroundState: "running" }),
  "running",
);
assert.equal(
  backgroundChildStatus({ terminal: { state: "failed" }, exitCode: 0, stopReason: "completed" }),
  "failed",
);
assert.equal(
  backgroundChildStatus({ terminal: { state: "completed" }, exitCode: 1, stopReason: "error" }),
  "completed",
);
assert.equal(backgroundChildStatus({ exitCode: 130, stopReason: "aborted" }), "cancelled");
assert.equal(backgroundChildStatus({ exitCode: 0, stopReason: "completed" }), "completed");
assert.equal(backgroundChildStatus({ exitCode: 1, stopReason: "error" }), "failed");
assert.deepEqual(
  backgroundChildProgress(
    {
      results: [
        { label: "task 2", exitCode: 0 },
        { label: "task 1", exitCode: -1 },
      ],
    },
    [{ label: "task 1" }, { label: "task 2" }],
  ).map((child) => [child.child, child.label, child.status]),
  [
    [2, "task 2", "completed"],
    [1, "task 1", "running"],
  ],
);
const preIdentityProgress = backgroundChildProgress(
  { results: [{ child: 1, label: "subagent", exitCode: -1 }] },
  [{ label: "subagent" }],
);
assert.equal(
  Object.hasOwn(preIdentityProgress[0], "childId"),
  false,
  "pre-identity progress fabricated a child identity",
);

const ordinalChildren = [
  { child: 1, childId: "subagent-child-111111111111111111111111", label: "worker", task: "same" },
  { child: 2, childId: "subagent-child-222222222222222222222222", label: "worker", task: "same" },
];
const ordinalDetails: any = decorateChildResultIdentities(
  {
    results: [
      { index: 1, label: "worker", task: "same" },
      { index: 0, label: "worker", task: "same" },
    ],
  },
  ordinalChildren,
);
assert.deepEqual(
  ordinalDetails.results.map((result: any) => [result.child, result.child_id]),
  [
    [2, ordinalChildren[1].childId],
    [1, ordinalChildren[0].childId],
  ],
);
assert.throws(
  () =>
    decorateChildResultIdentities(
      {
        results: [
          { label: "worker", task: "same" },
          { label: "worker", task: "same" },
        ],
      },
      ordinalChildren,
      true,
    ),
  Error,
);
assert.throws(
  () =>
    decorateChildResultIdentities({ results: [{ child: 1 }, { child: 1 }] }, ordinalChildren, true),
  Error,
);
assert.throws(
  () => decorateChildResultIdentities({ results: [{ index: null }] }, ordinalChildren, true),
  Error,
);
assert.throws(
  () =>
    decorateChildResultIdentities(
      {
        results: [{ child: 2, child_id: ordinalChildren[0].childId }],
      },
      ordinalChildren,
      true,
    ),
  Error,
);

function createPi() {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const tools = new Map<string, any>();
  const messages: any[] = [];
  const entries: any[] = [];
  return {
    messages,
    entries,
    handlers,
    tools,
    on(event: string, handler: (event: any, ctx: any) => any) {
      const registered = handlers.get(event) ?? [];
      registered.push(handler);
      handlers.set(event, registered);
    },
    registerTool(tool: any) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    sendMessage(message: any) {
      messages.push(message);
    },
    appendEntry(customType: string, data: unknown) {
      entries.push({ type: "custom", customType, data, timestamp: Date.now() });
    },
  };
}

async function emit(pi: ReturnType<typeof createPi>, event: string, value: any, ctx: any) {
  for (const handler of pi.handlers.get(event) ?? []) await handler(value, ctx);
}

async function profileContractCheck() {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-profile-contract-"));
  try {
    const agents = path.join(root, "agents");
    await mkdir(agents);
    await writeFile(
      path.join(agents, "fixture.md"),
      "---\nname: fixture\ndescription: Contract fixture\nmodel: fixture-model\nthinking: high\n" +
        "tools: read, bash\ncleanupWorktreesOnReap: true\n---\nPROFILE_INSTRUCTIONS\n",
    );
    const ctx = { cwd: root, isProjectTrusted: () => false };
    const task = {
      agent: "fixture",
      task: "Inspect",
      acceptance: ["Concrete acceptance"],
      systemPrompt: "EXPLICIT_EXTRA",
      tools: ["read"],
    };
    for (const kind of ["tasks", "chain"]) {
      const resolved = await resolveSubagentProfiles(
        { [kind]: [task], agentScope: "user" },
        ctx,
        root,
      );
      assert.equal(
        "agentScope" in resolved,
        false,
        "profile scope must not leak to backend adapters",
      );
      const item = resolved[kind][0];
      assert.equal("agent" in item, false);
      assert.equal("agentScope" in item, false);
      assert.equal(item.model, "fixture-model:high");
      assert.deepEqual(item.tools, ["read"]);
      assert.match(item.systemPrompt, /PROFILE_INSTRUCTIONS[\s\S]*EXPLICIT_EXTRA/);
      assert.equal(item.cleanupWorktreesOnReap, true);
      assert.deepEqual(
        item.acceptance,
        task.acceptance,
        "profiles do not supply or replace acceptance",
      );
    }
    await assert.rejects(
      resolveSubagentProfiles({ tasks: [task], agent: "fixture" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ task: "Plain", agentScope: "user" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ ...task, agentScope: "project" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ action: "review", agent: "fixture" }, ctx, root),
      Error,
    );
    assert.equal(
      (await resolveSubagentProfiles({ task: "Plain" }, ctx, root)).cleanupWorktreesOnReap,
      false,
    );
    assert.equal(
      (await resolveSubagentProfiles({ agent: "coordinator", task: "Coordinate" }, ctx, root))
        .cleanupWorktreesOnReap,
      true,
    );
    await assert.rejects(
      resolveSubagentProfiles({ task: "forged", cleanupWorktreesOnReap: true }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles(
        { tasks: [{ task: "forged", cleanupWorktreesOnReap: true }] },
        ctx,
        root,
      ),
      Error,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
await profileContractCheck();

async function operationCheck() {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-wait-api-"));
  const agentDir = path.join(root, "agent");
  const sessionId = "background-wait-api-session";
  const pi = createPi();
  const ctx = {
    cwd: root,
    mode: "rpc",
    hasUI: false,
    isIdle: () => false,
    ui: { setStatus() {}, notify() {}, theme: { fg: (_color: string, text: string) => text } },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => path.join(agentDir, "sessions", "session.jsonl"),
      getBranch: () => pi.entries,
    },
    modelRegistry: { getAll: () => [] },
  };
  backgroundSubagentExtension(pi as any);
  await emit(pi, "session_start", { reason: "startup" }, ctx);
  const tool = pi.tools.get("subagent");
  assert(tool, "subagent tool was not registered");
  assert.match(tool.parameters.properties.operation.pattern, /yield/);
  for (const removedOperation of ["wait", "wait_group", "wait_any", "wait_all"]) {
    assert.doesNotMatch(tool.parameters.properties.operation.pattern, new RegExp(removedOperation));
  }
  assert.match(tool.parameters.properties.operation.pattern, /prompt/);
  assert.match(tool.parameters.properties.child_id.pattern, /subagent-child/);
  assert.match(tool.parameters.properties.control_mode.pattern, /follow_up/);
  assert.equal(
    Object.hasOwn(tool.parameters.properties, "wait_ms"),
    false,
    "tool schema still exposes wait_ms",
  );
  // Validation must run before looking up or launching the retained task.
  await assert.rejects(tool.execute("resume-misuse", resumeMisuse, undefined, undefined, ctx), {
    name: "Error",
  });
  await assert.rejects(
    tool.execute(
      "resume-unknown",
      { operation: "resume", task_id: taskId },
      undefined,
      undefined,
      ctx,
    ),
    (error) => error instanceof Error && !error.message.includes("native-tasks-v1"),
  );

  const managerRoot = path.join(agentDir, "state", "background-subagents-v1");
  const manager = sharedBackgroundSubagentManager(managerRoot);
  const reloadedBackground = await import("./background.js?background-wait-v4-reload");
  handoffBackgroundRuntime(ctx.sessionManager);
  await reloadedBackground.restoreBackgroundRuntime(ctx.sessionManager, () => {});
  assert.equal(
    reloadedBackground.sharedBackgroundSubagentManager(managerRoot),
    manager,
    "same-process reload replaced the V4 manager",
  );
  const tracker = sharedBackgroundSubagentChildTracker();

  const persistedChildId = createSubagentChildId();
  const identityGroup = await manager.start(
    {
      sessionId,
      backend: "native",
      mode: "single",
      summary: "stable child identity",
      children: [{ childId: persistedChildId, label: "subagent", task: "identity check" }],
    },
    async () => ({ text: "identity complete", failed: false }),
  );
  const identityRecord = (await manager.wait(identityGroup.id, 500)).record;
  assert.equal(identityRecord.children?.[0]?.childId, persistedChildId);
  const reloadedIdentityManager = new BackgroundSubagentManager(
    path.join(agentDir, "state", "background-subagents-v1"),
  );
  await reloadedIdentityManager.initialize();
  assert.equal(
    (await reloadedIdentityManager.get(identityGroup.id)).children?.[0]?.childId,
    persistedChildId,
  );
  const identityStatus = await tool.execute(
    "identity-status",
    {
      operation: "status",
      job_id: identityGroup.id,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(identityStatus.details.children[0].child_id, persistedChildId);

  let releaseEscaped!: () => void;
  const escapedText = `\u0001"\\`.repeat(20_000);
  const escapedChildren = Array.from({ length: 8 }, (_unused, index) => ({
    childId: createSubagentChildId(),
    label: `escaped child ${index + 1} "\\`,
    task: `\u0002"\\`.repeat(680),
  }));
  const escapedGroup = await manager.start(
    {
      sessionId,
      backend: "native",
      mode: "parallel",
      summary: `"\\`.repeat(1024),
      children: escapedChildren,
    },
    async (_signal, update) => {
      update(escapedText);
      await new Promise<void>((resolve) => {
        releaseEscaped = resolve;
      });
      return { text: escapedText, failed: false };
    },
  );
  const escapedStatePath = path.join(managerRoot, "jobs", escapedGroup.id, "state.json");
  let escapedPersisted: any;
  const escapedDeadline = Date.now() + 2_000;
  do {
    escapedPersisted = JSON.parse(await readFile(escapedStatePath, "utf8"));
    if (escapedPersisted.latest !== "(starting…)") break;
    if (Date.now() >= escapedDeadline) throw new Error("escaped progress was not persisted");
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (true);
  assert(
    (await stat(escapedStatePath)).size <= MAX_STATE_BYTES,
    "running state exceeded its hard serialized byte limit",
  );
  assert.equal(escapedPersisted.status, "running");
  releaseEscaped();
  assert.equal((await manager.wait(escapedGroup.id, 1000)).record.status, "completed");
  assert(
    (await stat(escapedStatePath)).size <= MAX_STATE_BYTES,
    "terminal state exceeded its hard serialized byte limit",
  );
  const escapedReload = new BackgroundSubagentManager(managerRoot);
  await escapedReload.initialize();
  assert.equal(
    (await escapedReload.get(escapedGroup.id)).status,
    "completed",
    "bounded escaped state disappeared on reload",
  );

  let releaseYield!: () => void;
  const yieldGroup = await manager.start(
    { sessionId, backend: "native", mode: "parallel", summary: "yield snapshot" },
    async () => {
      await new Promise<void>((resolve) => {
        releaseYield = resolve;
      });
      return { text: "yield complete", failed: false };
    },
  );
  tracker.register(yieldGroup, [{ label: "task 1" }]);
  tracker.update(yieldGroup.id, [{ child: 1, label: "task 1", status: "running" }]);
  const snapshot = await tool.execute(
    "yield",
    { operation: "yield", job_id: yieldGroup.id },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(snapshot.details.operation, "yield");
  assert.equal(snapshot.details.groups[0].job_id, yieldGroup.id);
  assert.equal(snapshot.terminate, true);
  assert.equal(JSON.stringify(snapshot.details).includes('"accepted_delivery":true'), false);
  assert.equal(
    (await manager.get(yieldGroup.id)).status,
    "running",
    "yield cancelled the running group",
  );
  releaseYield();
  assert.equal((await manager.wait(yieldGroup.id, 1000)).record.status, "completed");
  await assert.rejects(
    tool.execute("yield-unknown", { operation: "yield", job_id: jobId }, undefined, undefined, ctx),
    Error,
  );

  const foreign = await manager.start(
    { sessionId: "another-session", backend: "native", mode: "single", summary: "foreign" },
    async (signal) => {
      await new Promise<void>((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
      );
      return { text: "unexpected", failed: false };
    },
  );
  await assert.rejects(
    tool.execute(
      "foreign-status",
      { operation: "status", job_id: foreign.id },
      undefined,
      undefined,
      ctx,
    ),
    Error,
  );
  await assert.rejects(
    tool.execute(
      "yield-foreign",
      { operation: "yield", job_id: foreign.id },
      undefined,
      undefined,
      ctx,
    ),
    Error,
  );
  await manager.cancel(foreign.id);

  const notificationJob = await manager.start(
    { sessionId, backend: "native", mode: "single", summary: "visible report" },
    async () => ({ text: "completed report body", failed: false }),
  );
  ctx.isIdle = () => true;
  await emit(pi, "agent_settled", {}, ctx);
  const notificationDeadline = Date.now() + 5000;
  while (
    !pi.messages.some((message) =>
      message.details?.updates?.some((update: any) => update.id === notificationJob.id),
    )
  ) {
    assert(Date.now() < notificationDeadline, "completion notification was not delivered");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const completion = pi.messages.find((message) =>
    message.details?.updates?.some((update: any) => update.id === notificationJob.id),
  );
  assert.equal(completion.display, false, "routine completion leaked into the transcript");
  assert.doesNotMatch(completion.content, /completed report body/);
  assert.equal(completion.customType, "harness-state");
  const completionReceipt = () =>
    pi.entries.findLast(
      (entry: any) =>
        entry.customType === "harness-state-receipt" &&
        entry.data?.update?.id === notificationJob.id,
    );
  // Accepting a send is not delivery. Pi must journal the message first.
  assert.equal(completionReceipt()?.data.state, "queued");
  pi.entries.push({
    type: "custom_message",
    customType: completion.customType,
    details: completion.details,
  });
  await emit(pi, "message_end", { message: { ...completion, role: "custom" } }, ctx);
  const completionReceiptDelivered = pi.entries.some(
    (entry: any) =>
      entry.customType === "harness-state-receipt" &&
      entry.data?.update?.id === notificationJob.id &&
      entry.data?.state === "delivered",
  );
  assert.equal(
    completionReceiptDelivered,
    true,
    "completion delivery must persist its durable receipt",
  );
  assert.equal(
    pi.messages.filter((message) =>
      message.details?.updates?.some((update: any) => update.id === notificationJob.id),
    ).length,
    1,
  );

  await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
  await emit(pi, "session_start", { reason: "startup" }, ctx);
  await emit(pi, "agent_settled", {}, ctx);
  assert.equal(completionReceipt()?.data.state, "delivered");
  const replayDeadline = Date.now() + 1500;
  while (Date.now() < replayDeadline) {
    assert.equal(
      pi.messages.filter((message) =>
        message.details?.updates?.some((update: any) => update.id === notificationJob.id),
      ).length,
      1,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
  await rm(root, { recursive: true, force: true });
}

async function agentSHIdentityCheck() {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-child-identity-api-"));
  const agentDir = path.join(root, "agent");
  const sessionId = "background-child-identity-session";
  const pi = createPi();
  const ctx = {
    model: { provider: "fixture-provider", id: "parent-main" },
    cwd: root,
    mode: "rpc",
    hasUI: false,
    isIdle: () => false,
    ui: { setStatus() {}, notify() {}, theme: { fg: (_color: string, text: string) => text } },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => path.join(agentDir, "sessions", "session.jsonl"),
      getBranch: () => [],
    },
    modelRegistry: {
      getAll: () =>
        ["gpt-6-luna", "configured-default"].map((id) => ({
          provider: "fixture-provider",
          id,
          api: "fixture",
        })),
      find: (provider: string, id: string) => ({ provider, id, api: "fixture" }),
    },
  };
  let releaseAdapter!: () => void;
  let adapterStarted!: () => void;
  const adapterReady = new Promise<void>((resolve) => {
    adapterStarted = resolve;
  });
  const releaseBridge = installAgentSH({
    getSupervisorState: () => ({ configured: true, active: true }),
    subagentAdapter: {
      async execute(_toolCallId: string, params: any) {
        await new Promise<void>((resolve) => {
          releaseAdapter = resolve;
          adapterStarted();
        });
        return {
          content: [{ type: "text", text: "parallel preview" }],
          details: {
            mode: "parallel",
            // Deliberately duplicate labels and tasks and report in completion
            // order. Only the supervisor's launch ordinal may assign identity.
            results: [
              {
                child: 2,
                label: "worker",
                task: params.tasks[1].task,
                final: "second child artifact",
                terminal: { state: "completed" },
              },
              {
                child: 1,
                label: "worker",
                task: params.tasks[0].task,
                final: "first child artifact",
                terminal: { state: "completed" },
              },
            ],
          },
        };
      },
      detailsFailed: () => false,
      renderCall() {},
      renderResult() {},
    },
  });

  try {
    backgroundSubagentExtension(pi as any);
    await emit(pi, "session_start", { reason: "startup" }, ctx);
    const tool = pi.tools.get("subagent");
    const started = await tool.execute(
      "identity-background",
      {
        background: true,
        tasks: [
          {
            task: "duplicate source task",
            acceptance: ["First child result retains its identity"],
          },
          {
            task: "duplicate source task",
            acceptance: ["Second child result retains its identity"],
          },
        ],
      },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(started.details.backend, "agentsh");
    assert.deepEqual(
      started.details.children.map((child: any) => child.child),
      [1, 2],
    );
    const [firstChildId, secondChildId] = started.details.children.map(
      (child: any) => child.child_id,
    );
    assert.match(firstChildId, /^subagent-child-[0-9a-f]{24}$/);
    assert.match(secondChildId, /^subagent-child-[0-9a-f]{24}$/);
    assert.notEqual(firstChildId, secondChildId);

    const yieldSnapshot = await tool.execute(
      "identity-yield",
      { operation: "yield", job_id: started.details.job_id },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(yieldSnapshot.details.operation, "yield");
    assert.equal(yieldSnapshot.terminate, true);
    const terminalBeforeYieldResult = await tool.execute(
      "identity-status",
      { operation: "status", job_id: started.details.job_id },
      undefined,
      undefined,
      ctx,
    );
    assert.notEqual(
      terminalBeforeYieldResult.details.status,
      "failed",
      "yield incorrectly treated the child as accepted/rejected",
    );
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        adapterReady,
        new Promise<void>((_, reject) => {
          readyTimer = setTimeout(
            () => reject(new Error("Background adapter never started")),
            4000,
          );
        }),
      ]);
    } finally {
      if (readyTimer) clearTimeout(readyTimer);
    }
    releaseAdapter();
    await sharedBackgroundSubagentManager(
      path.join(agentDir, "state", "background-subagents-v1"),
    ).wait(started.details.job_id, 5000);

    const firstByNumber = await tool.execute(
      "identity-result-number",
      {
        operation: "result",
        job_id: started.details.job_id,
        child: 1,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(firstByNumber.content[0].text, /first child artifact/);
    assert.equal(firstByNumber.details.child, 1);
    assert.equal(firstByNumber.details.child_id, firstChildId);

    const secondById = await tool.execute(
      "identity-result-id",
      {
        operation: "result",
        job_id: started.details.job_id,
        child_id: secondChildId,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.match(secondById.content[0].text, /second child artifact/);
    assert.equal(secondById.details.child, 2);
    assert.equal(secondById.details.child_id, secondChildId);

    const status = await tool.execute(
      "identity-result-metadata",
      {
        operation: "status",
        job_id: started.details.job_id,
      },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(
      status.details.result_children.map((child: any) => [child.child, child.child_id]),
      [
        [1, firstChildId],
        [2, secondChildId],
      ],
      "retained artifacts lost their launch identities",
    );
    await emit(pi, "session_shutdown", { reason: "quit" }, ctx);
  } finally {
    releaseBridge();
    await rm(root, { recursive: true, force: true });
  }
}

async function reloadOwnershipCheck() {
  const root = await mkdtemp(path.join(os.tmpdir(), "background-reload-"));
  const owner = {};
  const original = sharedBackgroundSubagentManager(root);
  let manager = original;
  const entered = Promise.withResolvers<void>();
  let starts = 0,
    aborts = 0;
  try {
    original.activateSession("reload-owner");
    const record = await original.start(
      {
        sessionId: "reload-owner",
        backend: "native",
        mode: "single",
        summary: "reload",
      },
      async (signal) => {
        starts++;
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener(
            "abort",
            () => {
              aborts++;
              resolve();
            },
            { once: true },
          ),
        );
        return { text: "finished", failed: false };
      },
    );
    await entered.promise;
    original.beginReloadAdoption("reload-owner");
    handoffBackgroundRuntime(owner);
    const replacement: typeof import("./background.js") = await import(
      import.meta.url.replace(/background-wait\.test\.(ts|js)$/, "background.$1?replacement")
    );
    await replacement.restoreBackgroundRuntime(owner, () => {
      manager = replacement.sharedBackgroundSubagentManager(root);
    });
    await manager.initialize();
    manager.activateSession("reload-owner");
    assert.equal((await manager.get(record.id)).status, "running");
    await manager.cancel(record.id);
    assert.equal((await manager.wait(record.id, 5000)).record.status, "cancelled");
    assert.deepEqual([starts, aborts], [1, 1]);
  } finally {
    original.requestCancelSession("reload-owner");
    await rm(root, { recursive: true, force: true });
  }
}

import { installAgentSH } from "../sandbox/api.ts";
await reloadOwnershipCheck();
await operationCheck();
await agentSHIdentityCheck();

console.log("background subagent yield API checks passed");
