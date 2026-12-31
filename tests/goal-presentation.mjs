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
const workflow = await jiti.import(join(sourceRoot, "workflows/service-contract.ts"));
const execution = await jiti.import(join(sourceRoot, "workflows/goal-execution.ts"));
const modelControl = await jiti.import(join(sourceRoot, "workflows/goal/model-control.ts"));
const { createLifetime } = await jiti.import(join(sourceRoot, "shared/runtime-lifetime.ts"));
const { bindGoalMutations } = await jiti.import(join(sourceRoot, "workflows/goal/mutations.ts"));
const { mutateProgress } = await jiti.import(join(sourceRoot, "shared/goal-progress.ts"));
const { normalizeGoalManageDisplay } = await jiti.import(
  join(sourceRoot, "workflows/goal/presentation.ts"),
);
const theme = { fg: (_color, text) => text, bold: (text) => text };
function fixture() {
  let tool;
  const entries = [];
  const handlers = new Map();
  const pi = {
    registerTool(t) {
      tool = t;
    },
    on(event, handler) {
      handlers.set(event, handler);
    },
    events: new EventEmitter(),
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    sendMessage() {},
    getActiveTools: () => ["goal_complete", "goal_blocked", "goal_wait"],
  };
  const runtime = Object.assign(new GoalRuntime(pi), { lifetime: createLifetime() });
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
    handlers,
    create,
    execute: (params) => tool.execute("test", params, undefined, undefined, ctx),
  };
}
test("attached full mode steers Goal and PR requests from update_progress to saved Goals", (t) => {
  // Install one executor and vary its answer. Workers keep update_progress create.
  for (const key of ["PI_TUI_WORKER_MANIFEST", "PI_SUBAGENT_ID"]) {
    const previous = process.env[key];
    delete process.env[key];
    t.after(() => {
      if (previous !== undefined) process.env[key] = previous;
    });
  }
  let full = false;
  t.after(
    execution.installDelegatedGoalExecutor({
      sessionId: "offline",
      hasLocalAuthenticatedFullBridge: () => full,
    }),
  );
  for (const [attached, setting, steered] of [
    [false, undefined, false],
    [false, true, false],
    [true, undefined, true],
    [true, true, true],
    [true, false, false],
  ]) {
    full = attached;
    const f = fixture();
    f.runtime.settings = {
      ...f.runtime.settings,
      experimental: setting === undefined ? {} : { piAutoCoordinator: setting },
    };
    const toolGuidelines = { goal_manage: ["existing"], update_progress: ["existing"] };
    f.handlers.get("before_agent_start")({ systemPromptOptions: { toolGuidelines } });
    assert.deepEqual(
      toolGuidelines,
      steered
        ? {
            goal_manage: ["existing", modelControl.PI_AUTO_SAVED_GOAL_GUIDELINE],
            update_progress: ["existing", modelControl.PI_AUTO_PROGRESS_GUIDELINE],
          }
        : { goal_manage: ["existing"], update_progress: ["existing"] },
      `attached=${attached} piAutoCoordinator=${setting}`,
    );
    const toolCall = f.handlers.get("tool_call");
    assert.deepEqual(
      toolCall({ toolName: "update_progress", input: { action: "create", steps: [] } }),
      steered ? { block: true, reason: modelControl.PI_AUTO_CURRENT_GOAL_BLOCK } : undefined,
    );
    assert.equal(toolCall({ toolName: "update_progress", input: { action: "update" } }), undefined);
    assert.equal(toolCall({ toolName: "goal_manage", input: { action: "create" } }), undefined);
  }
});

test("goal_manage creates paused saved goals and dispatches controls", async () => {
  const f = fixture();
  const calls = [];
  assert.match(JSON.stringify(f.tool.parameters), /"saved"/);
  assert.match(JSON.stringify(f.tool.parameters), /"list"/);
  assert.match(JSON.stringify(f.tool.parameters), /"start"/);
  assert.equal(f.tool.parameters.properties.start, undefined);
  assert.equal(f.tool.parameters.properties.brief.maxLength, 4000);
  const releaseWorkflow = workflow.installWorkflowService({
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
  });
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
    workflow.workflowService.sessionId = "foreign";
    await assert.rejects(f.execute({ scope: "saved", action: "list" }));
  } finally {
    releaseWorkflow();
  }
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

test(
  "current-goal lifecycle actions take no IDs and apply when the goal changed since it was " +
    "last seen",
  async () => {
    const f = fixture();
    try {
      f.create({ objective: "No ID contract.", request_id: "create", start: false });
      const goal = f.runtime.activeGoal,
        shape = { action: "resume" };
      // A newer revision than the model saw is not a reason to refuse.
      f.runtime.modelSeenGoal = { ...f.runtime.modelSeenGoal, revision: goal.revision - 1 };
      await f.execute(shape);
      assert.equal(f.runtime.activeGoal.status, "active");
      await assert.rejects(f.execute(shape));
    } finally {
      f.runtime.releaseWorkflow();
    }
  },
);
