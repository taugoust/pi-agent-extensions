import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import assert from "node:assert/strict";
registerHooks({
  resolve(specifier, context, next) {
    // Keep progress parsing and restore real. These imports only construct schemas
    // or assemble SDK context that this fixture must never request.
    if (context.parentURL?.endsWith("/progress/progress-state.ts")) {
      const seams = {
        "@earendil-works/pi-ai": "export const StringEnum=values=>({enum:values});",
        "@earendil-works/pi-coding-agent":
          "export const buildSessionContext=()=>{throw Error('Unexpected SDK context assembly')};",
        typebox: "export const Type=new Proxy({}, {get:(_,type)=>(...args)=>({type,args})});",
      };
      if (Object.hasOwn(seams, specifier))
        return {
          url: `data:text/javascript,${encodeURIComponent(seams[specifier])}`,
          shortCircuit: true,
        };
    }
    if (
      context.parentURL?.endsWith("/workflows/delegated-child.ts") &&
      specifier === "../shared/goal-progress.ts"
    )
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export function readGoalTasks(ctx,goal){return goal.tasks??goal.testTasks??[]};" +
            "export function writeProgress(pi,ctx,tasks,id){" +
            "pi.appendEntry('progress-fixture',{tasks,id})}",
        )}`,
        shortCircuit: true,
      };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file:")
    ) {
      const url = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(url)) return { url: url.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
});
const { createDelegatedChildGoalService } = await import("./delegated-child.ts");
const { mutateSavedGoalTasks } = await import("./saved-goal-tasks.ts");
const { buildGoalPrompt, buildResumePrompt } = await import("./goal/prompts.ts");
const { configureGoalBackend, goalBackendSettings } =
  await import("../shared/goal-backend-settings.ts");
const backendRoot = mkdtempSync(join(tmpdir(), "delegated-child-backend-"));
configureGoalBackend({ taskData: backendRoot });
after(() => {
  configureGoalBackend(undefined);
  rmSync(backendRoot, { recursive: true, force: true });
});

function controlledChildFixture() {
  const entry = {
    id: "11111111-1111-4111-8111-111111111111",
    revision: 1,
    status: "paused",
    child: null,
    text: "Goal",
    tokenBudget: null,
    tokensUsed: 0,
    automaticTurns: 0,
    noProgressTurns: 0,
    summary: null,
    waiting: null,
    tasks: [],
  };
  const entries = [];
  const runtime = {
    activeGoal: undefined,
    policyRevision: 1,
    settings: { continuationLimits: { automaticTurns: 9, noProgressTurns: 8 } },
    get continuationLimits() {
      return this.settings.continuationLimits;
    },
    snapshotSettingsApplicationState: () => ({}),
    persistGoal() {},
  };
  const ctx = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {},
    sessionManager: { getSessionId: () => "session", getBranch: () => entries },
  };
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
  };
  const commands = {
    async startGoal(_text, _budget, _ctx, prepare) {
      runtime.activeGoal = {
        id: "engine",
        activationId: "first",
        status: "active",
        tokensUsed: 0,
        automaticModelTurns: 0,
        toolFreeRepeatCount: 0,
      };
      prepare(runtime.activeGoal);
    },
    pauseGoal() {
      runtime.activeGoal.status = "paused";
    },
    async resumeGoal() {
      runtime.activeGoal = { ...runtime.activeGoal, status: "active", activationId: "next" };
    },
  };
  return { entry, runtime, commands, ctx, pi };
}

test("crash Resume keeps durable progress and counters behind existing fences", async () => {
  const previousBackend = goalBackendSettings();
  const { appendGoalCheckpoint } = await import("../shared/goal-session-state.ts");
  const { loadGoalStateFromSession } = await import("./goal/persistence.ts");
  const { updateGoalUsage } = await import("./goal/accounting.ts");
  const { step: restore } = await import("../shared/goal-restore-policy.ts");
  const { sameGoalWorker } = await import("../subagent/goal-rpc.ts");
  const { initialState, step: registryStep } = await import("./delegated-goal-machine.ts");
  const root = mkdtempSync(join(tmpdir(), "goal-crash-resume-"));
  configureGoalBackend({ taskData: root });
  let service;
  try {
    const f = controlledChildFixture();
    const owner = {
      ...f.entry,
      tasks: [
        { id: "task1", text: "Verify VM work", status: "pending" },
        { id: "hold", text: "HOLD", status: "pending" },
      ],
    };
    f.pi.appendEntry("delegated-goal-child-binding-v1", {
      goalId: owner.id,
      progressId: "retained-lineage",
    });
    appendGoalCheckpoint(f.pi, "goal-state", {
      goal: {
        id: owner.id,
        activationId: "lost-controller",
        progressId: "retained-lineage",
        revision: 17,
        text: owner.text,
        status: "active",
        startedAt: 1,
        updatedAt: 2,
        iteration: 3,
        tokensUsed: 3000,
        timeUsedSeconds: 10,
        baselineTokens: 0,
        automaticModelTurns: 7,
        toolFreeRepeatCount: 2,
        tasks: owner.tasks.map((task, index) => ({
          ...task,
          status: index === 0 ? "completed" : "in_progress",
        })),
      },
    });
    appendGoalCheckpoint(f.pi, "goal-accounting", {
      accounting: {
        id: owner.id,
        tokensUsed: 4000,
        timeUsedSeconds: 11,
        baselineTokens: 0,
        updatedAt: 3,
      },
    });
    // Only persisted usage feeds the established accounting path. No task state
    // is recovered from assistant or tool-result text.
    f.ctx.sessionManager.getBranch().push({
      type: "message",
      message: { role: "assistant", usage: { totalTokens: 92761 } },
    });
    const loaded = loadGoalStateFromSession(f.ctx).goal;
    assert.equal(loaded.tokensUsed, 4000);
    updateGoalUsage(loaded, f.ctx, false);
    f.runtime.activeGoal = restore(undefined, {
      type: "startup-pause",
      goal: loaded,
      metadataOnly: true,
      minimumTokensUsed: loaded.tokensUsed,
      now: loaded.updatedAt,
    });
    f.runtime.persistGoal = (goal) => appendGoalCheckpoint(f.pi, "goal-state", { goal });
    service = createDelegatedChildGoalService(f.pi, f.ctx, f.runtime, f.commands);
    const recovered = structuredClone(f.runtime.activeGoal);
    const entryCount = f.ctx.sessionManager.getBranch().length;
    const resume = (entry = owner, id = owner.id, activation = "lost-controller") =>
      service.resume(owner.id, id, entry, activation);
    for (const rejected of [
      () => resume({ ...owner, id: "22222222-2222-4222-8222-222222222222" }),
      () => service.resume("foreign-owner", owner.id, owner, "lost-controller"),
      () => resume(owner, "foreign-goal"),
      () => resume(owner, owner.id, "stale-activation"),
      () => resume({ ...owner, revision: 0 }),
      () => resume({ ...owner, tasks: owner.tasks.slice(1) }),
      () => service.updateLimits(owner.id, owner.id, 0, owner, "lost-controller"),
    ]) {
      await assert.rejects(rejected);
      assert.deepEqual(f.runtime.activeGoal, recovered);
      assert.equal(f.ctx.sessionManager.getBranch().length, entryCount);
    }
    const sessionId = f.ctx.sessionManager.getSessionId;
    f.ctx.sessionManager.getSessionId = () => "foreign-session";
    await assert.rejects(() => resume());
    f.ctx.sessionManager.getSessionId = sessionId;
    f.runtime.activeGoal = { ...recovered, progressId: "successor-lineage" };
    await assert.rejects(() => resume());
    f.runtime.activeGoal = recovered;
    assert.equal(f.ctx.sessionManager.getBranch().length, entryCount);
    const identity = {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task",
      childId: "child",
      jobId: "job",
      attempt: 1,
      workerEpoch: "worker",
    };
    assert.equal(sameGoalWorker(identity, structuredClone(identity)), true);
    for (const field of Object.keys(identity)) {
      const foreign = { ...identity, [field]: field === "attempt" ? 2 : `foreign-${field}` };
      assert.equal(sameGoalWorker(identity, foreign), false);
    }
    assert.equal(
      registryStep(initialState(), {
        type: "revision",
        entry: owner,
        request: { action: "goals.resume", expectedEntryRevision: owner.revision - 1 },
      }).ok,
      false,
    );
    const edited = {
      ...owner,
      tasks: [
        { ...owner.tasks[1], text: "Keep HOLD until released" },
        { ...owner.tasks[0], text: "Verified VM work" },
        { id: "new-task", text: "Owner follow-up", status: "pending" },
      ],
    };
    const resumed = await resume(edited);
    const expectedTasks = edited.tasks.map((task) => ({
      ...task,
      status: recovered.tasks.find((retained) => retained.id === task.id)?.status ?? task.status,
    }));
    assert.deepEqual(resumed.goal.tasks, expectedTasks);
    const written = f.ctx.sessionManager
      .getBranch()
      .findLast((entry) => entry.customType === "progress-fixture");
    assert.deepEqual(written.data.tasks, expectedTasks);
    assert.equal(resumed.goal.tokensUsed, 92761);
    assert.equal(resumed.goal.automaticTurns, 7);
    assert.equal(resumed.goal.noProgressTurns, 2);
    assert.equal(f.runtime.activeGoal.timeUsedSeconds, recovered.timeUsedSeconds);
    assert.equal(f.runtime.activeGoal.baselineTokens, recovered.baselineTokens);
    assert.equal(resumed.childActivationId, "next");
    await assert.rejects(() => resume());
    assert.deepEqual(
      owner.tasks.map((task) => task.status),
      ["pending", "pending"],
    );
  } finally {
    service?.dispose();
    configureGoalBackend(previousBackend);
    rmSync(root, { recursive: true, force: true });
  }
});

test("serialized lane recovers from rejected activation without a second goal", async () => {
  const f = controlledChildFixture();
  const activated = Promise.withResolvers();
  const release = Promise.withResolvers();
  const start = f.commands.startGoal;
  f.commands.startGoal = async (...args) => {
    await start(...args);
    activated.resolve();
    await release.promise;
    f.runtime.activeGoal.status = "paused";
  };
  const service = createDelegatedChildGoalService(f.pi, f.ctx, f.runtime, f.commands);
  const started = service.bootstrap(f.entry);
  const rejected = assert.rejects(started);
  await activated.promise;
  const queued = service.pause(f.entry.id, f.entry.id, "first");
  release.resolve();
  await rejected;
  assert.equal((await queued).goal.status, "paused");
  await assert.rejects(service.bootstrap(f.entry));
  assert.equal(service.snapshot().childActivationId, "first");
  service.dispose();
});

test("shutdown during start and resume rejects results and queued owner commands", async () => {
  for (const operation of ["start", "resume"]) {
    const f = controlledChildFixture();
    const service = createDelegatedChildGoalService(f.pi, f.ctx, f.runtime, f.commands);
    if (operation === "resume") {
      await service.bootstrap(f.entry);
      await service.pause(f.entry.id, f.entry.id, "first");
    }
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const command = operation === "start" ? "startGoal" : "resumeGoal";
    const original = f.commands[command];
    f.commands[command] = async (...args) => {
      await original(...args);
      entered.resolve();
      await release.promise;
    };
    const pending =
      operation === "start"
        ? service.bootstrap(f.entry)
        : service.resume(f.entry.id, f.entry.id, f.entry, "first");
    const rejected = assert.rejects(pending);
    await entered.promise;
    const queued = assert.rejects(service.pause(f.entry.id, f.entry.id, "first"));
    service.dispose();
    release.resolve();
    await Promise.all([rejected, queued]);
    assert.throws(() => service.snapshot());
    assert.throws(() => service.recordActivity("late", "Late callback"));
  }
});

test(
  "structured child seam uses injected existing engine, binds ownership and seeds " +
    "checklist before dispatch",
  async () => {
    const events = [],
      entries = [],
      prompts = [];
    const runtime = {
      activeGoal: undefined,
      get continuationLimits() {
        return this.settings.continuationLimits;
      },
      settings: { continuationLimits: { automaticTurns: 99, noProgressTurns: 88 } },
      snapshotSettingsApplicationState: () => ({}),
      persistGoal: (goal) => events.push(`persist:${goal.id}`),
    };
    const ctx = {
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: {},
      sessionManager: { getSessionId: () => "child-session", getBranch: () => entries },
    };
    const pi = {
      appendEntry(type, data) {
        entries.push({ type: "custom", customType: type, data });
        events.push(type);
      },
    };
    const commands = {
      async startGoal(text, budget, context, onActivated) {
        assert.deepEqual(runtime.settings.continuationLimits, {
          automaticTurns: 99,
          noProgressTurns: 88,
        });
        runtime.activeGoal = {
          id: "child-goal-id",
          activationId: "first",
          status: "active",
          text,
          tokenBudget: budget,
          tokensUsed: 0,
          automaticModelTurns: 0,
          toolFreeRepeatCount: 0,
        };
        onActivated(runtime.activeGoal);
        assert.equal(runtime.activeGoal.tasks[0].id, "task");
        prompts.push(buildGoalPrompt(runtime.activeGoal));
        events.push("owned-child-prompt");
      },
      pauseGoal() {
        runtime.activeGoal.status = "paused";
      },
      async resumeGoal() {
        assert.deepEqual(runtime.settings.continuationLimits, {
          automaticTurns: 99,
          noProgressTurns: 88,
        });
        runtime.activeGoal.status = "active";
        runtime.activeGoal.progressId ??= runtime.activeGoal.id;
        runtime.activeGoal.activationId =
          runtime.activeGoal.activationId === "first" ? "resumed" : "resumed-again";
        prompts.push(buildResumePrompt(runtime.activeGoal, "paused"));
        events.push("owned-child-resume");
      },
    };
    const service = createDelegatedChildGoalService(pi, ctx, runtime, commands);
    const entry = {
      id: "11111111-1111-4111-8111-111111111111",
      revision: 1,
      status: "paused",
      child: null,
      text: "objective",
      brief: "Inspect <details> & verify.",
      tokenBudget: 100,
      tokensUsed: 7,
      automaticTurns: 2,
      noProgressTurns: 1,
      summary: null,
      waiting: null,
      tasks: [{ id: "task", text: "check", status: "pending" }],
    };
    let result = await service.bootstrap(entry);
    assert.equal(result.entryId, entry.id);
    assert.equal(result.childGoalId, entry.id);
    assert.equal(result.goal.status, "active");
    assert.equal(result.goal.tasks[0].id, "task");
    assert.equal(result.goal.tokensUsed, 7);
    assert.equal(result.goal.automaticTurns, 2);
    assert.equal(result.goal.noProgressTurns, 1);
    assert.equal(runtime.activeGoal.brief, entry.brief);
    assert.ok(prompts[0].includes("<goal_objective>\nobjective\n</goal_objective>"));
    assert.ok(
      prompts[0].includes("<goal_brief>\nInspect &lt;details&gt; &amp; verify.\n</goal_brief>"),
    );
    runtime.activeGoal.lastBlocker = {
      at: 100,
      reason: "External dependency",
      evidence: "Recorded tool failure",
      repeatedTurns: 2,
    };
    runtime.activeGoal.lastWake = { at: 200, reason: "explicit_resume" };
    assert.deepEqual(
      service.snapshot().goal.diagnostics.lastBlocker,
      runtime.activeGoal.lastBlocker,
    );
    assert.deepEqual(service.snapshot().goal.diagnostics.lastWake, runtime.activeGoal.lastWake);
    const persistedBinding = entries.find(
      (e) => e.customType === "delegated-goal-child-binding-v1" && e.data.progressId,
    );
    assert.equal(persistedBinding.data.progressId, entry.id);
    assert.ok(entries.indexOf(persistedBinding) >= 0);
    assert.deepEqual(result.limits, { automaticTurns: 99, noProgressTurns: 88 });
    await assert.rejects(service.bootstrap({ ...entry, id: "foreign" }));
    await assert.rejects(service.pause("foreign", "child-goal-id"));
    await assert.rejects(service.pause(entry.id, "stale-child"));
    result = await service.pause(entry.id, entry.id, "first");
    assert.equal(result.goal.status, "paused");
    runtime.settings.continuationLimits = { automaticTurns: 55, noProgressTurns: 66 };
    const editedTasks = mutateSavedGoalTasks(
      entry.tasks,
      [
        { id: "task", text: "check edited scope" },
        { text: "Create worktrees first", before_task_id: "task" },
      ],
      [],
    );
    const resumedEntry = {
      ...entry,
      text: "edited while paused",
      brief: "Updated <details> & verify.",
      tokenBudget: null,
      tasks: editedTasks,
    };
    result = await service.resume(entry.id, entry.id, resumedEntry, "first");
    assert.equal(result.goal.status, "active");
    assert.equal(runtime.activeGoal.text, "edited while paused");
    assert.equal(runtime.activeGoal.brief, "Updated <details> & verify.");
    assert.ok(
      prompts.at(-1).includes("<goal_brief>\nUpdated &lt;details&gt; &amp; verify.\n</goal_brief>"),
    );
    assert.equal(runtime.activeGoal.tokenBudget, undefined);
    const synchronized = entries.filter((e) => e.customType === "progress-fixture").at(-1);
    assert.deepEqual(synchronized.data.tasks, editedTasks);
    assert.equal(editedTasks[1].id, entry.tasks[0].id);
    assert.equal(editedTasks[1].status, entry.tasks[0].status);
    assert.ok(events.lastIndexOf("progress-fixture") < events.lastIndexOf("owned-child-resume"));
    assert.equal(result.childGoalId, entry.id);
    assert.equal(result.childActivationId, "resumed");

    await service.pause(entry.id, entry.id, "resumed");
    const clearedEntry = { ...resumedEntry };
    delete clearedEntry.brief;
    result = await service.resume(entry.id, entry.id, clearedEntry, "resumed");
    assert.equal(runtime.activeGoal.brief, undefined);
    assert.ok(!prompts.at(-1).includes("<goal_brief>"));
    assert.equal(result.childActivationId, "resumed-again");
    await assert.rejects(service.pause(entry.id, entry.id, "first"));
    service.dispose();
    assert.throws(() => service.snapshot());
  },
);

test("bootstrap seeds migrated statuses and PR metadata", async () => {
  const entry = {
    id: "11111111-1111-4111-8111-111111111111",
    revision: 1,
    status: "paused",
    child: null,
    text: "Migrated goal",
    tokenBudget: null,
    tokensUsed: 0,
    automaticTurns: 0,
    noProgressTurns: 0,
    summary: null,
    waiting: null,
    tasks: [
      { id: "done-task", text: "Already completed", status: "completed" },
      { id: "working-task", text: "Continue work", status: "in_progress" },
    ],
    prs: [
      {
        ref: "github.com/acme/demo#42",
        url: "https://github.com/acme/demo/pull/42",
        title: "Migration PR",
        state: "open",
        ci: "pending",
        checkedAt: 123,
      },
    ],
    checks: [
      {
        command: "forge-pr -R github.com/acme/demo check 42 --ci-green",
        verdict: "pending",
        detail: "CI running",
        at: 123,
      },
    ],
  };
  const entries = [];
  const runtime = {
    activeGoal: undefined,
    settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    get continuationLimits() {
      return this.settings.continuationLimits;
    },
    snapshotSettingsApplicationState: () => ({}),
  };
  const ctx = {
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {},
    sessionManager: { getSessionId: () => "migration-child", getBranch: () => entries },
  };
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
  };
  const commands = {
    async startGoal(_text, _budget, _ctx, onActivated) {
      runtime.activeGoal = {
        id: "child-goal",
        activationId: "activation",
        status: "active",
        tokensUsed: 0,
        automaticModelTurns: 0,
        toolFreeRepeatCount: 0,
      };
      onActivated(runtime.activeGoal);
      assert.deepEqual(runtime.activeGoal.tasks, entry.tasks);
      assert.deepEqual(runtime.activeGoal.prs, entry.prs);
      assert.deepEqual(runtime.activeGoal.checks, entry.checks);
    },
  };
  const service = createDelegatedChildGoalService(pi, ctx, runtime, commands);
  try {
    const observed = await service.bootstrap(entry);
    assert.deepEqual(observed.goal.tasks, entry.tasks);
    assert.deepEqual(observed.goal.prs, entry.prs);
    assert.deepEqual(observed.goal.checks, entry.checks);
    assert.deepEqual(service.snapshot().goal.prs, entry.prs);
    assert.deepEqual(service.snapshot().goal.checks, entry.checks);
  } finally {
    service.dispose();
  }
});

test(
  "legacy paused execution keeps its original engine/progress IDs and counters on " + "Resume",
  async () => {
    const entry = {
      id: "11111111-1111-4111-8111-111111111111",
      revision: 4,
      status: "paused",
      child: null,
      text: "Legacy retained Goal",
      tokenBudget: null,
      tokensUsed: 17,
      automaticTurns: 3,
      noProgressTurns: 2,
      summary: null,
      waiting: null,
      tasks: [],
    };
    const entries = [
      {
        type: "custom",
        customType: "delegated-goal-child-binding-v1",
        data: { goalId: entry.id, progressId: "legacy-lineage" },
      },
    ];
    const runtime = {
      activeGoal: {
        id: "legacy-engine",
        progressId: "legacy-lineage",
        activationId: "old-activation",
        status: "paused",
        text: entry.text,
        tokensUsed: 17,
        automaticModelTurns: 3,
        toolFreeRepeatCount: 2,
        tasks: [],
      },
      settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      get continuationLimits() {
        return this.settings.continuationLimits;
      },
      persistGoal() {},
      snapshotSettingsApplicationState: () => ({}),
    };
    const ctx = {
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: {},
      sessionManager: { getSessionId: () => "legacy-child", getBranch: () => entries },
    };
    const pi = {
      appendEntry(customType, data) {
        entries.push({ type: "custom", customType, data });
      },
    };
    const commands = {
      async resumeGoal() {
        runtime.activeGoal = {
          ...runtime.activeGoal,
          status: "active",
          activationId: "new-activation",
        };
      },
    };
    const service = createDelegatedChildGoalService(pi, ctx, runtime, commands);
    const result = await service.resume(entry.id, "legacy-engine", entry, "old-activation");
    assert.equal(result.childGoalId, "legacy-engine");
    assert.equal(runtime.activeGoal.progressId, "legacy-lineage");
    assert.equal(result.goal.tokensUsed, 17);
    assert.equal(result.goal.automaticTurns, 3);
    assert.equal(result.goal.noProgressTurns, 2);
  },
);

test(
  "terminal projection requires persisted parent lineage and exact successful engine " +
    "completion, not latest history or text",
  async () => {
    const summary = "Verified linked child completion",
      goalId = "rotated-final-contract",
      progressId = "stable-first-instance";
    const contract = {
      type: "custom_message",
      customType: "goal-contract",
      details: { state: "active", goalId },
    };
    const state = {
      id: goalId,
      progressId,
      status: "complete",
      tokensUsed: 4,
      automaticModelTurns: 1,
      toolFreeRepeatCount: 0,
    };
    const history = {
      type: "custom",
      customType: "goal-history",
      data: { version: 1, id: goalId, progressId, status: "completed", summary },
    };
    const result = {
      type: "message",
      message: {
        role: "toolResult",
        toolName: "goal_complete",
        toolCallId: "accepted-call",
        isError: false,
        details: { goal_id: goalId, summary },
        content: [{ type: "text", text: `Goal complete: ${summary}` }],
      },
    };
    const entries = [
      {
        type: "custom",
        customType: "delegated-goal-child-binding-v1",
        data: { goalId: "parent-entry", progressId },
      },
      contract,
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "accepted-call",
              name: "goal_complete",
              arguments: { goal_id: goalId, summary },
            },
          ],
        },
      },
      { type: "custom", customType: "goal-state", data: { goal: state } },
      history,
      { type: "custom", customType: "goal-state", data: { goal: null } },
      result,
      { type: "custom_message", customType: "goal-contract", details: { state: "inactive" } },
      {
        type: "custom",
        customType: "goal-history",
        data: {
          id: "unrelated",
          progressId: "foreign",
          status: "completed",
          summary: "not this goal",
        },
      },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Goal complete: ordinary text is not evidence" }],
        },
      },
    ];
    const runtime = {
      activeGoal: undefined,
      get continuationLimits() {
        return this.settings.continuationLimits;
      },
      settings: { continuationLimits: { automaticTurns: 7, noProgressTurns: 5 } },
      snapshotSettingsApplicationState: () => ({}),
    };
    const ctx = { sessionManager: { getSessionId: () => "child", getBranch: () => entries } };
    const service = createDelegatedChildGoalService({ appendEntry() {} }, ctx, runtime, {});
    const completed = service.snapshot();
    assert.equal(completed.entryId, "parent-entry");
    assert.equal(completed.childGoalId, goalId);
    assert.equal(completed.goal.status, "complete");
    assert.equal(completed.goal.summary, summary);
    const pauseRace = await service.pause("parent-entry", goalId, goalId);
    assert.equal(pauseRace.goal.status, "complete");
    await assert.rejects(service.pause("parent-entry", "foreign-contract"));
    assert.deepEqual(
      completed.limits,
      { automaticTurns: 7, noProgressTurns: 5 },
      "snapshot exposes actual runtime limits, not advertised constants",
    );
    result.message.isError = true;
    assert.equal(service.snapshot().goal, null);
    result.message.isError = false;
    result.message.details.goal_id = "stale";
    assert.equal(service.snapshot().goal, null);
    result.message.details.goal_id = goalId;
    contract.details.goalId = "stale";
    assert.equal(service.snapshot().goal, null);
    contract.details.goalId = goalId;
    state.progressId = "foreign";
    assert.equal(service.snapshot().goal, null);
    state.progressId = progressId;
    history.data.progressId = "foreign";
    assert.equal(service.snapshot().goal, null);
    history.data.progressId = progressId;
    result.message.role = "assistant";
    assert.equal(service.snapshot().goal, null);
    result.message.role = "toolResult";
    assert.equal(service.snapshot().goal.status, "complete");
  },
);

test(
  "verified completion before bootstrap/resume dispatch returns preserves accepted " +
    "child linkage",
  async () => {
    const entry = {
      id: "11111111-1111-4111-8111-111111111111",
      revision: 1,
      status: "paused",
      child: null,
      text: "fast objective",
      tokenBudget: null,
      tokensUsed: 0,
      automaticTurns: 0,
      noProgressTurns: 0,
      summary: null,
      waiting: null,
      tasks: [],
    };
    function fixture(fastBootstrap) {
      const entries = [];
      let dispatches = 0;
      const runtime = {
        activeGoal: undefined,
        get continuationLimits() {
          return this.settings.continuationLimits;
        },
        settings: { continuationLimits: { automaticTurns: 3, noProgressTurns: 2 } },
        snapshotSettingsApplicationState: () => ({}),
        persistGoal(goal) {
          entries.push({
            type: "custom",
            customType: "goal-state",
            data: { goal: structuredClone(goal ?? null) },
          });
        },
      };
      const pi = {
        appendEntry(type, data) {
          entries.push({ type: "custom", customType: type, data });
        },
      };
      const ctx = {
        isIdle: () => true,
        hasPendingMessages: () => false,
        ui: {},
        sessionManager: { getSessionId: () => "fast-child", getBranch: () => entries },
      };
      function completeBeforeReply() {
        const goal = runtime.activeGoal,
          summary = "Verified fast fixture completion",
          callId = `complete-${goal.id}`;
        assert(
          entries.some(
            (e) =>
              e.customType === "delegated-goal-child-binding-v1" &&
              e.data.progressId === (goal.progressId ?? goal.id),
          ),
          "binding is persisted before dispatch/completion",
        );
        entries.push({
          type: "custom_message",
          customType: "goal-contract",
          details: { state: "active", goalId: goal.id, activationId: goal.activationId },
        });
        entries.push({
          type: "message",
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: callId, name: "goal_complete", arguments: { summary } },
            ],
          },
        });
        runtime.persistGoal({ ...goal, status: "complete" });
        entries.push({
          type: "custom",
          customType: "goal-history",
          data: {
            version: 1,
            id: goal.id,
            progressId: goal.progressId ?? goal.id,
            status: "completed",
            summary,
          },
        });
        runtime.activeGoal = undefined;
        runtime.persistGoal(undefined);
        entries.push({
          type: "message",
          message: {
            role: "toolResult",
            toolName: "goal_complete",
            toolCallId: callId,
            isError: false,
            details: { goal_id: goal.id, summary },
            content: [{ type: "text", text: `Goal complete: ${summary}` }],
          },
        });
      }
      const commands = {
        async startGoal(text, budget, _ctx, onActivated) {
          dispatches++;
          runtime.activeGoal = {
            id: "fast-start",
            activationId: "fast-first",
            status: "active",
            text,
            tokenBudget: budget,
            tokensUsed: 0,
            automaticModelTurns: 0,
            toolFreeRepeatCount: 0,
          };
          onActivated(runtime.activeGoal);
          if (fastBootstrap) completeBeforeReply();
        },
        pauseGoal() {
          runtime.activeGoal.status = "paused";
        },
        async resumeGoal() {
          const prior = runtime.activeGoal;
          runtime.activeGoal = {
            ...prior,
            activationId: "fast-resumed-contract",
            progressId: prior.progressId ?? prior.id,
            status: "active",
          };
          completeBeforeReply();
        },
      };
      return {
        runtime,
        entries,
        get dispatches() {
          return dispatches;
        },
        service: createDelegatedChildGoalService(pi, ctx, runtime, commands),
      };
    }
    const started = fixture(true);
    const completedStart = await started.service.bootstrap(entry);
    assert.equal(started.runtime.activeGoal, undefined);
    assert.equal(completedStart.childGoalId, entry.id);
    assert.equal(completedStart.goal.status, "complete");
    const entriesBeforeReplay = started.entries.length;
    await assert.rejects(started.service.bootstrap(entry));
    assert.equal(started.dispatches, 1, "bootstrap replay cannot dispatch any new prompt");
    assert.equal(
      started.entries.length,
      entriesBeforeReplay,
      "bootstrap replay cannot mutate persisted state",
    );
    assert.equal(started.runtime.activeGoal, undefined);
    assert.deepEqual(
      started.service.snapshot(),
      completedStart,
      "verified completion remains unchanged after replay",
    );
    const resumed = fixture(false);
    await resumed.service.bootstrap(entry);
    await resumed.service.pause(entry.id, entry.id, "fast-first");
    const completedResume = await resumed.service.resume(entry.id, entry.id, entry, "fast-first");
    assert.equal(resumed.runtime.activeGoal, undefined);
    assert.equal(completedResume.childGoalId, entry.id);
    assert.equal(completedResume.childActivationId, "fast-resumed-contract");
    assert.equal(completedResume.goal.status, "complete");
  },
);
