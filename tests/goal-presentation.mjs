// Offline behavioral coverage of the registered production Goal tool and machine contracts.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const sourceRoot = resolve(process.argv[2] ?? fileURLToPath(new URL("../", import.meta.url)));
const sdkRoot = realpathSync(
  process.argv[3] ?? join(sourceRoot, "node_modules/@earendil-works/pi-coding-agent"),
);
const { createJiti } = await import(pathToFileURL(join(sdkRoot, "node_modules/jiti/lib/jiti.mjs")));
globalThis.fetch = () => {
  throw new Error("Network forbidden in Goal presentation check");
};
const jiti = createJiti(import.meta.url, {
  alias: {
    typebox: join(sdkRoot, "node_modules/typebox/build/index.mjs"),
    "@earendil-works/pi-coding-agent": join(sdkRoot, "dist/index.js"),
    "@earendil-works/pi-ai": join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(sdkRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  },
});
const { goalStateFixture } = await import("./goal-state-fixture.mjs");
await goalStateFixture(jiti, sourceRoot);
const { registerGoalManagement } = await jiti.import(
  join(sourceRoot, "workflows/goal/model-control.ts"),
);
const { GoalRuntime } = await jiti.import(join(sourceRoot, "workflows/goal/runtime.ts"));
const { bindGoalMutations } = await jiti.import(join(sourceRoot, "workflows/goal/mutations.ts"));
const { writeProgress, mutateProgress } = await jiti.import(
  join(sourceRoot, "shared/goal-progress.ts"),
);
const { normalizeGoalManageDisplay } = await jiti.import(
  join(sourceRoot, "workflows/goal/presentation.ts"),
);
const theme = { fg: (_color, text) => text, bold: (text) => text };
function fixture() {
  let tool;
  const entries = [];
  const pi = {
    registerTool(t) {
      tool = t;
    },
    on() {},
    events: new EventEmitter(),
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
    getActiveTools: () => ["goal_complete", "goal_blocked", "goal_wait"],
  };
  const runtime = new GoalRuntime(pi);
  const ctx = {
    cwd: "/nonexistent/offline-goal-presentation",
    model: { id: "offline" },
    sessionManager: {
      getSessionId: () => "offline",
      getBranch: () => entries,
      getEntries: () => entries,
    },
    ui: { setStatus() {}, notify() {} },
    getContextUsage: () => ({ tokens: 0 }),
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort() {},
  };
  runtime.bindWorkflowSession(ctx.sessionManager);
  bindGoalMutations(pi, ctx, runtime, { child: false, busy: () => false });
  registerGoalManagement(pi, runtime);
  // The current goal is created through update_progress; goal_manage create is saved-scope only.
  const create = (params) => mutateProgress(pi, ctx, { action: "create", steps: [], ...params });
  return {
    pi,
    runtime,
    tool,
    ctx,
    create,
    execute: (params) => tool.execute("test", params, undefined, undefined, ctx),
  };
}
test("goal_manage creates paused saved goals and dispatches controls", async () => {
  const f = fixture();
  const calls = [];
  assert.match(JSON.stringify(f.tool.parameters), /"saved"/);
  assert.match(JSON.stringify(f.tool.parameters), /"list"/);
  assert.match(JSON.stringify(f.tool.parameters), /"start"/);
  assert.equal(f.tool.parameters.properties.start, undefined);
  assert.equal(f.tool.parameters.properties.brief.maxLength, 4000);
  globalThis.__paeWorkflowsV1 = {
    protocol: 1,
    sessionId: "offline",
    async manageSavedGoal(params, ctx) {
      calls.push({ params, ctx });
      if (params.action === "create" || params.action === "update")
        return {
          scope: "saved",
          goal: { id: "created-id", status: "paused", child: null, brief: params.brief },
        };
      return { scope: "saved", goals: [{ id: "saved-id", status: "paused", revision: 9 }] };
    },
  };
  try {
    const list = await f.execute({ scope: "saved", action: "list" });
    assert.equal(JSON.parse(plain(list)).goals[0].id, "saved-id");
    assert.equal(f.runtime.activeGoal, undefined);
    assert.equal(calls[0].ctx, f.ctx);
    const created = await f.execute({
      scope: "saved",
      action: "create",
      objective: "Paused saved goal",
      brief: "Coordinator instructions",
    });
    const createdResult = JSON.parse(plain(created));
    assert.equal(createdResult.goal.id, "created-id");
    assert.equal(createdResult.goal.status, "paused");
    assert.equal(createdResult.goal.child, null);
    assert.equal(createdResult.goal.brief, "Coordinator instructions");
    assert.equal(calls[1].params.brief, "Coordinator instructions");
    const updated = await f.execute({
      scope: "saved",
      action: "update",
      goal_id: "created-id",
      brief: "Replacement instructions",
    });
    assert.equal(JSON.parse(plain(updated)).goal.brief, "Replacement instructions");
    assert.equal(calls[2].params.brief, "Replacement instructions");
    const params = { scope: "saved", action: "start", goal_id: "saved-id" };
    await f.execute(params);
    assert.deepEqual(
      calls[3].params,
      { ...params, request_id: "test" },
      "the tool call ID is the request ID",
    );
    assert.equal(f.runtime.activeGoal, undefined);
    await assert.rejects(f.execute({ action: "start", goal_id: "saved-id" }));
    await assert.rejects(f.execute({ action: "update", brief: "saved-only" }));
    globalThis.__paeWorkflowsV1.sessionId = "foreign";
    await assert.rejects(f.execute({ scope: "saved", action: "list" }));
  } finally {
    delete globalThis.__paeWorkflowsV1;
  }
});

test("completion clears the goal status indicator", () => {
  const f = fixture();
  const calls = [];
  f.ctx.ui.setStatus = (...args) => calls.push(args);
  f.runtime.showCompletionStatus(f.ctx);
  assert.deepEqual(calls, [["goal", undefined]]);
});
const context = (args, isError = false) => ({ args, isError });
const text = (component) =>
  component
    .render(2000)
    .map((line) => line.trimEnd())
    .join("\n");
const plain = (result) => result.content.map((b) => b.text).join("\n");

for (const objective of [
  "Validate this outcome.",
  'Quotes: "yes"; path \\tmp; emoji ✓!',
  'First line.\nSecond line: "Objective:" — done?',
]) {
  test(
    `registered goal tool preserves structured result data and private IDs, ` +
      `objective punctuation: ${JSON.stringify(objective)}`,
    async () => {
      const f = fixture();
      try {
        await assert.rejects(
          f.execute({ action: "create", objective, request_id: "create", start: false }),
        );
        f.create({ objective, request_id: "create", start: false });
        for (const action of ["status", "update", "resume", "pause", "clear"]) {
          const previous = f.runtime.activeGoal;
          const args = { action, ...(action === "update" ? { objective } : {}) };
          const result = await f.execute(args);
          const goal = f.runtime.activeGoal;
          if (action === "pause" || action === "clear") {
            assert.equal(result.details.goalId, previous.id);
            assert.equal(result.terminate, action === "pause");
          } else {
            const payload = JSON.parse(plain(result));
            assert.equal(payload.revision, goal.revision);
            if (action === "create") assert.equal(payload.goalId, goal.id);
            else {
              assert.equal(payload.id, goal.id);
              assert.equal(payload.objective, objective);
              assert.deepEqual(result.details.goal.tasks, []);
            }
          }
          const snapshot = structuredClone(result);
          const { goal: summary, ...presentation } = result.details.presentation;
          assert.deepEqual(presentation, {
            version: 1,
            tool: "goal_manage",
            action,
            objective,
          });
          const live = action !== "pause" && action !== "clear";
          if (live) assert.equal(summary.status, goal.status, "a status read shows the status");
          const visible = text(
            f.tool.renderResult(
              result,
              { expanded: false, isPartial: false },
              theme,
              context(args),
            ),
          );
          for (const privateId of [previous?.id, goal?.id].filter(Boolean))
            assert.equal(visible.includes(privateId), false);
          assert.equal(
            normalizeGoalManageDisplay(JSON.parse(JSON.stringify(result))).isError,
            false,
          );
          assert.deepEqual(
            result,
            snapshot,
            "Rendering never mutates full machine-facing content/details/terminate",
          );
        }
        assert.equal(f.runtime.activeGoal, undefined);
        const emptyStatus = await f.execute({ action: "status" });
        assert.equal(emptyStatus.details.goal, null);
        assert.equal(emptyStatus.details.presentation.action, "status");
        assert.equal(normalizeGoalManageDisplay(emptyStatus).isError, false);
      } finally {
        f.runtime.releaseWorkflow();
      }
    },
  );
}

test("paused completion preserves structured verification data", async () => {
  const f = fixture();
  const objective = "Verified paused outcome.";
  f.create({
    objective,
    request_id: "create",
    start: false,
    steps: [{ text: "Verify", status: "completed" }],
  });
  const previous = f.runtime.activeGoal;
  const args = { action: "complete", summary: "Verified all requirements with passing tests." };
  try {
    assert.ok(
      f.tool.parameters.properties.action.anyOf.some((action) => action.const === "complete"),
    );
    assert.equal(f.tool.parameters.properties.summary.maxLength, 4000);
    const result = await f.execute(args),
      snapshot = structuredClone(result);
    assert.equal(result.details.summary, args.summary);
    assert.equal(result.details.goal_id, previous.id);
    assert.equal(result.terminate, true);
    assert.equal(f.runtime.activeGoal, undefined);
    assert.deepEqual(result.details.presentation, {
      version: 1,
      tool: "goal_manage",
      action: "complete",
      objective,
    });
    assert.equal(normalizeGoalManageDisplay(JSON.parse(JSON.stringify(result))).isError, false);
    assert.deepEqual(result, snapshot);
  } finally {
    f.runtime.clearCompletionStatusTimer();
  }
});

test("error normalization retains error classification and result immutability", async () => {
  const f = fixture();
  const args = { action: "resume", goal_id: "stale-id" };
  await assert.rejects(f.execute(args));
  const result = {
    content: [{ type: "text", text: "Goal changed; get status and use the current goal_id" }],
    details: {
      goal: { objective: "Not success" },
      presentation: {
        version: 1,
        tool: "goal_manage",
        action: "resume",
        objective: "Not success",
      },
    },
  };
  for (const errorSource of ["context", "result"]) {
    const errorResult = { ...result, ...(errorSource === "result" ? { isError: true } : {}) };
    const snapshot = structuredClone(errorResult);
    assert.equal(normalizeGoalManageDisplay(errorResult, errorSource === "context").isError, true);
    assert.deepEqual(errorResult, snapshot);
  }
  // Older structured results still render without regex-parsing their machine contract.
  assert.equal(
    normalizeGoalManageDisplay({
      content: result.content,
      details: { goal: { objective: "Legacy goal." } },
    }).isError,
    false,
  );
});

test("required task IDs and full control contract remain machine-facing only", async () => {
  const f = fixture();
  f.create({ objective: "A concise outcome.", request_id: "create", start: false });
  const progress = writeProgress(
    f.pi,
    f.ctx,
    [{ text: "Verify the outcome", status: "pending" }],
    f.runtime.activeGoal.id,
    false,
    false,
  );
  const result = await f.execute({ action: "status" });
  assert.deepEqual(result.details.goal.tasks, progress.steps);
  assert.ok(plain(result).includes(JSON.stringify(progress.steps)));
  assert.equal(JSON.parse(plain(result)).revision, f.runtime.activeGoal.revision);
  const snapshot = structuredClone(result);
  const rendered = text(
    f.tool.renderResult(result, { expanded: true }, theme, context({ action: "status" })),
  );
  assert.equal(rendered.includes(progress.steps[0].id), false);
  assert.deepEqual(result, snapshot);
});

test(
  "current-goal lifecycle actions take no IDs and reject a call when the goal changed since " +
    "last seen",
  async () => {
    const f = fixture();
    try {
      f.create({ objective: "No ID contract.", request_id: "create", start: false });
      const goal = f.runtime.activeGoal,
        shape = { action: "resume" };
      f.runtime.modelSeenGoal = { ...f.runtime.modelSeenGoal, revision: goal.revision - 1 };
      await assert.rejects(f.execute(shape));
      assert.equal(f.runtime.activeGoal.revision, goal.revision, "rejected call changed nothing");
      // The rejection showed the current state, so a deliberate retry goes through.
      await f.execute(shape);
      assert.equal(f.runtime.activeGoal.status, "active");
      await assert.rejects(f.execute(shape));
    } finally {
      f.runtime.releaseWorkflow();
    }
  },
);

test("saved goal results retain structured revisions and private display fields", async () => {
  const f = fixture();
  const view = {
    id: "saved-id",
    objective: "Saved summary outcome",
    status: "paused",
    revision: 4,
    policyRevision: 2,
    child: null,
    taskCount: 2,
    completedTasks: 1,
    brief: "Detailed coordinator-only instructions.",
    tasks: [
      { id: "task-one-id", text: "One", status: "completed" },
      { id: "task-two-id", text: "Two", status: "pending" },
    ],
    observation: { error: "stale observation" },
  };
  const { tasks: _tasks, observation: _observation, brief: _brief, ...brief } = view;
  globalThis.__paeWorkflowsV1 = {
    protocol: 1,
    sessionId: "offline",
    async manageSavedGoal(params) {
      if (params.action === "list") return { scope: "saved", goals: [brief], next_offset: null };
      return { scope: "saved", goal: view };
    },
  };
  try {
    for (const args of [
      { scope: "saved", action: "status", goal_id: "saved-id" },
      { scope: "saved", action: "list" },
    ]) {
      const result = await f.execute(args);
      const payload = JSON.parse(plain(result));
      assert.equal((payload.goal ?? payload.goals[0]).revision, 4, "the model keeps the JSON");
      assert.equal(
        payload.goal?.brief ?? payload.goals?.[0]?.brief,
        args.action === "status" ? view.brief : undefined,
      );
      const collapsed = text(
        f.tool.renderResult(result, { expanded: false }, theme, context(args)),
      );
      const expanded = text(f.tool.renderResult(result, { expanded: true }, theme, context(args)));
      assert.equal(collapsed.includes(view.brief), false);
      assert.equal(expanded.includes("task-one-id"), false);
      assert.equal(expanded.includes("stale observation"), false);
    }
  } finally {
    delete globalThis.__paeWorkflowsV1;
  }
});
test("goal_manage steers toward saved Goals only under full AgentSH", async () => {
  const { classifyAgentSHStartup } = await jiti.import(join(sourceRoot, "shared/agentsh-mode.ts"));
  const guidelines = (env) => {
    let tool;
    const pi = { registerTool: (t) => (tool = t), on() {}, events: new EventEmitter() };
    registerGoalManagement(pi, new GoalRuntime(pi), classifyAgentSHStartup(env));
    return tool.promptGuidelines;
  };
  const native = guidelines({});
  const guardOnly = guidelines({ AGENTSH_PERMISSION_GATE_SOCKET: "/guard" });
  const full = guidelines({ PI_SUPERVISED: "1" });
  assert.deepEqual(guardOnly, native);
  assert.ok(full.length > native.length);
  assert.deepEqual(
    full.filter((line) => native.includes(line)),
    native,
  );
  const extra = full.filter((line) => !native.includes(line));
  assert.ok(extra.some((line) => line.includes("goal_manage") && line.includes("saved")));
});
