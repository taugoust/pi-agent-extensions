import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import assert from "node:assert/strict";
registerHooks({
  resolve(specifier, context, next) {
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
    await assert.rejects(service.bootstrap({ ...entry, id: "foreign" }), /another goal/);
    await assert.rejects(service.pause("foreign", "child-goal-id"), /ownership/);
    await assert.rejects(service.pause(entry.id, "stale-child"), /identity/);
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
    await assert.rejects(service.pause(entry.id, entry.id, "first"), /activation/);
    service.dispose();
    assert.throws(() => service.snapshot(), /Stale/);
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
    await assert.rejects(service.pause("parent-entry", "foreign-contract"), /identity changed/);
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
    await assert.rejects(started.service.bootstrap(entry), /already bound.*Resume/);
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
