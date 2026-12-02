import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegatedGoalExecutor, type GoalChildHandle } from "./goal-executor.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import type { DelegatedGoalEntry } from "../workflows/delegated-goals.ts";
import { createGoalQuestions } from "../workflows/goal-questions.ts";
const entry = (id: string): DelegatedGoalEntry => ({
  id,
  revision: 1,
  text: id,
  status: "paused",
  tasks: [],
  child: null,
  tokenBudget: null,
  tokensUsed: 0,
  automaticTurns: 0,
  noProgressTurns: 0,
  summary: null,
  waiting: null,
});
for (const stoppedStatus of ["blocked", "usage_limited", "budget_limited", "complete"] as const)
  test(
    `automatic ${stoppedStatus} stop captures actual question ` + `cancellation before teardown`,
    async () => {
      const questions = createGoalQuestions("e", "epoch", [], () => {});
      const pending = questions.request({
        kind: "questionnaire",
        questions: [
          { id: "q", prompt: "Choose", options: [{ value: "a", label: "A" }], allowOther: false },
        ],
      });
      const rejected = assert.rejects(pending, /cancelled/);
      let status: "active" | typeof stoppedStatus = "active",
        stopped = false;
      const snapshot = () => ({
        goalId: "g",
        activationId: "activation",
        status,
        executionStopped: status !== "active",
        waiting: null,
        story: { version: 1 as const, timeline: [], activity: [], questions: questions.snapshot() },
      });
      const executor = createDelegatedGoalExecutor({
        sessionId: "s",
        runtimeId: "r",
        async launch() {
          return {
            identity: {
              sessionId: "s",
              runtimeId: "r",
              taskId: "task",
              childId: "child",
              jobId: "job",
              attempt: 1,
              workerEpoch: "epoch",
            },
            model: "actual",
            start: async () => snapshot(),
            resume: async () => snapshot(),
            pause: async () => snapshot(),
            observe: async () => snapshot(),
            settle: async (goalId, activationId) => {
              assert.equal(goalId, "g");
              assert.equal(activationId, "activation");
              questions.cancelPending();
              return snapshot();
            },
            stop: async () => {
              assert.equal(questions.snapshot()[0].status, "cancelled");
              stopped = true;
            },
          };
        },
      });
      const e = entry("e");
      e.child = await executor.start(e);
      status = stoppedStatus;
      const observed = await executor.observe(e);
      await rejected;
      assert.equal(stopped, true);
      assert.equal(observed?.story?.questions?.[0].status, "cancelled");
      assert.equal(observed?.status, stoppedStatus);
      questions.dispose();
    },
  );

test(
  "normal managed Goal recovers an active task across parent reload " +
    "and resumes its idle worker without duplication",
  async () => {
    let launches = 0,
      activation = 0,
      status: "active" | "paused" = "paused";
    const snapshot = () => ({
      goalId: "logical-goal",
      activationId: `activation-${activation}`,
      status,
      executionStopped: status !== "active",
      waiting: null,
    });
    const handle: GoalChildHandle = {
      managed: true,
      model: "owning-provider/model",
      identity: {
        sessionId: "owner",
        runtimeId: "worker-runtime",
        taskId: "task",
        childId: "child",
        jobId: "normal-group",
        attempt: 1,
        workerEpoch: "worker-epoch",
      },
      async start() {
        status = "active";
        activation++;
        return snapshot();
      },
      async resume() {
        status = "active";
        activation++;
        return snapshot();
      },
      async pause() {
        status = "paused";
        return snapshot();
      },
      async observe() {
        return snapshot();
      },
      async stop() {
        assert.equal(status, "paused");
      },
    };
    const make = (runtimeId: string) =>
      createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId,
        async launch() {
          launches++;
          return handle;
        },
        async recover() {
          return handle;
        },
        async verifyStopped() {
          assert.equal(status, "paused");
        },
      });
    const e = entry("catalog-goal");
    const first = make("parent-one");
    e.child = await first.start(e);
    const oldChild = structuredClone(e.child);
    const restored = make("parent-two");
    assert.equal((await restored.observe(e))?.status, "active");
    assert.equal(launches, 1, "Reload is observation/rebind, not another launch");
    await restored.pause(e);
    const resumed = await restored.resume(e);
    assert.deepEqual(resumed, oldChild);
    assert.equal(activation, 2);
    assert.equal((await restored.observe({ ...e, child: resumed }))?.status, "active");
  },
);

test("resume pauses a stale active goal left by a stopped coordinator", async () => {
  let activation = 1,
    status: "active" | "paused" = "active",
    paused = 0;
  const snapshot = () => ({
    goalId: "logical-goal",
    activationId: `activation-${activation}`,
    status,
    executionStopped: status !== "active",
    waiting: null,
  });
  // A fresh worker restored the session of a coordinator that was cancelled
  // or lost while its goal was active. That old process is gone.
  const handle: GoalChildHandle = {
    managed: true,
    model: "owning-provider/model",
    identity: {
      sessionId: "owner",
      runtimeId: "worker-runtime",
      taskId: "task",
      childId: "child",
      jobId: "normal-group",
      attempt: 1,
      workerEpoch: "worker-epoch",
    },
    async start() {
      return snapshot();
    },
    async resume() {
      assert.equal(status, "paused", "resume starts from a paused goal");
      status = "active";
      activation++;
      return snapshot();
    },
    async pause() {
      paused++;
      status = "paused";
      return snapshot();
    },
    async observe() {
      return snapshot();
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "parent",
    async launch() {
      return handle;
    },
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("stale-active-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  const resumed = await executor.resume(e);
  assert.equal(resumed.childId, "child");
  assert.equal(paused, 1);
  assert.equal(status, "active");
});

test("resume stops a fresh worker that is busy with an already paused goal", async () => {
  let activation = 1,
    status: "active" | "paused" = "paused",
    busy = true,
    paused = 0;
  const snapshot = () => ({
    goalId: "logical-goal",
    activationId: `activation-${activation}`,
    status,
    executionStopped: status !== "active" && !busy,
    waiting: null,
  });
  const handle: GoalChildHandle = {
    managed: true,
    model: "owning-provider/model",
    identity: {
      sessionId: "owner",
      runtimeId: "worker-runtime",
      taskId: "task",
      childId: "child",
      jobId: "normal-group",
      attempt: 1,
      workerEpoch: "worker-epoch",
    },
    async start() {
      return snapshot();
    },
    async resume() {
      assert.equal(busy, false, "resume starts from a stopped worker");
      status = "active";
      activation++;
      return snapshot();
    },
    async pause() {
      // The managed pause also stops the worker's current run.
      paused++;
      status = "paused";
      busy = false;
      return snapshot();
    },
    async observe() {
      return snapshot();
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "parent",
    async launch() {
      return handle;
    },
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("busy-paused-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  const resumed = await executor.resume(e);
  assert.equal(resumed.childId, "child");
  assert.equal(paused, 1);
  assert.equal(status, "active");
});

test("a failed resume reports no effect after a verified stop", async () => {
  let stopped = 0;
  const handle: GoalChildHandle = {
    managed: true,
    model: "owning-provider/model",
    identity: {
      sessionId: "owner",
      runtimeId: "worker-runtime",
      taskId: "task",
      childId: "child",
      jobId: "normal-group",
      attempt: 1,
      workerEpoch: "worker-epoch",
    },
    async start() {
      throw new Error("unused");
    },
    async resume() {
      throw new Error("the goal must not be resumed");
    },
    // This worker never becomes idle, so resume must refuse.
    async pause() {
      return {
        goalId: "g",
        activationId: "a",
        status: "paused",
        executionStopped: false,
        waiting: null,
      };
    },
    async observe() {
      return {
        goalId: "g",
        activationId: "a",
        status: "paused",
        executionStopped: false,
        waiting: null,
      };
    },
    async stop() {
      stopped++;
    },
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "parent",
    async launch() {
      return handle;
    },
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("never-idle-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  await assert.rejects(executor.resume(e), (error) => isDelegatedGoalNoEffectError(error));
  assert.equal(stopped, 1);
});

test("one goal observation failure does not disable unrelated goal execution", async () => {
  const handles = new Map<string, GoalChildHandle>();
  const makeHandle = (goal: DelegatedGoalEntry): GoalChildHandle => ({
    model: "fixture",
    identity: {
      sessionId: "s",
      runtimeId: "r",
      taskId: `task-${goal.id}`,
      childId: `child-${goal.id}`,
      jobId: `job-${goal.id}`,
      attempt: 1,
      workerEpoch: `epoch-${goal.id}`,
    },
    async start() {
      return {
        goalId: goal.id,
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async resume() {
      throw Error("unexpected resume");
    },
    async pause() {
      throw Error("unexpected pause");
    },
    async observe() {
      if (goal.id === "affected") throw Error("child endpoint unavailable");
      return {
        goalId: goal.id,
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async stop() {},
  });
  const executor = createDelegatedGoalExecutor({
    sessionId: "s",
    runtimeId: "r",
    async launch(goal) {
      const handle = makeHandle(goal as DelegatedGoalEntry);
      handles.set(goal.id, handle);
      return handle;
    },
    async verifyStopped(goal) {
      if (goal.id === "affected") throw Error("exact stop proof unavailable");
    },
  });
  const affected = entry("affected");
  affected.child = await executor.start(affected);
  assert.equal(await executor.observe(affected), null);
  await assert.rejects(executor.resume(affected), /observation unavailable/);
  assert.equal(executor.executionAvailable(), true);

  const independent = entry("independent");
  independent.child = await executor.start(independent);
  assert.equal(independent.child.taskId, "task-independent");
  assert.ok(handles.has("independent"));
});

test(
  "two child bindings retain tasks across attempts; " +
    "pause awaits halt and rejects stale attempts",
  async () => {
    let halted = 0,
      validPause = false;
    const contractIds = new Map<string, string>();
    const handles: GoalChildHandle[] = [];
    const executor = createDelegatedGoalExecutor({
      sessionId: "s",
      runtimeId: "r",
      async launch(e, previous) {
        const attempt = (previous?.attempt ?? 0) + 1;
        let running = false;
        const handle: GoalChildHandle = {
          // The executor fences child identity, not a hardcoded default model.
          // Explicit/retained role choices must survive the same exact-child lane.
          model:
            e.id === "a" ? "owning-provider/gpt-6-astra:low" : "owning-provider/gpt-6.1-sol:high",
          identity: {
            sessionId: "s",
            runtimeId: "r",
            taskId: previous?.taskId ?? `task-${e.id}`,
            childId: `child-${e.id}-${attempt}`,
            jobId: `job-${e.id}-${attempt}`,
            attempt,
            workerEpoch: `epoch-${e.id}-${attempt}`,
          },
          async start() {
            running = true;
            contractIds.set(e.id, e.id);
            return {
              goalId: e.id,
              activationId: e.id,
              status: "active",
              waiting: null,
              executionStopped: false,
            };
          },
          async resume() {
            running = true;
            const goalId = `${e.id}-contract-${attempt}`;
            contractIds.set(e.id, goalId);
            return {
              goalId: e.id,
              activationId: goalId,
              status: "active",
              waiting: null,
              executionStopped: false,
            };
          },
          async pause() {
            if (validPause) running = false;
            return {
              goalId: e.id,
              activationId: contractIds.get(e.id)!,
              status: "paused",
              waiting: null,
              executionStopped: validPause,
            };
          },
          async observe() {
            return {
              goalId: e.id,
              activationId: contractIds.get(e.id)!,
              status: running ? "active" : "paused",
              waiting: null,
              executionStopped: !running,
            };
          },
          async stop() {
            await Promise.resolve();
            halted++;
          },
        };
        handles.push(handle);
        return handle;
      },
    });
    const a = entry("a"),
      b = entry("b");
    a.child = await executor.start(a);
    b.child = await executor.start(b);
    assert.notEqual(a.child.taskId, b.child.taskId);
    assert.equal(a.child.model, "owning-provider/gpt-6-astra:low");
    assert.equal(b.child.model, "owning-provider/gpt-6.1-sol:high");
    await assert.rejects(executor.update(a), /execution is not stopped/);
    await assert.rejects(executor.pause(a), /did not verify stopped execution/);
    assert.equal(halted, 0);
    validPause = true;
    const paused = await executor.pause(a);
    assert.equal(halted, 1);
    assert.equal(paused?.status, "paused");
    a.text = "Updated while paused";
    const launchedBeforeEdit = handles.length;
    await executor.update(a);
    assert.equal(
      handles.length,
      launchedBeforeEdit,
      "paused metadata edits cannot launch a worker",
    );
    const stale = structuredClone(a);
    a.child = await executor.resume(a);
    assert.equal(a.child.taskId, stale.child!.taskId);
    assert.equal(a.child.attempt, 2);
    assert.equal((await executor.observe(a))?.goalId, "a", "Resume retains goal identity");
    assert.equal(
      (await executor.observe(a))?.activationId,
      "a-contract-2",
      "Resume rotates only the activation token",
    );
    contractIds.set("a", "a");
    await assert.rejects(
      executor.observe(a),
      /Invalid dedicated child goal observation/,
      "ordinary observation must still reject the old pre-resume contract",
    );
    contractIds.set("a", "a-contract-2");
    await assert.rejects(executor.observe(stale), /Stale dedicated goal child binding/);
    assert.equal((await executor.observe(b)).goalId, "b");
    handles[2].identity.workerEpoch = "replaced";
    await assert.rejects(executor.pause(a), /Stale dedicated goal child binding/);
  },
);

test("resume accepts an attempt number past stopped orphan attempts", async () => {
  let activation = 1,
    status: "active" | "paused" = "paused";
  const snapshot = () => ({
    goalId: "logical-goal",
    activationId: `activation-${activation}`,
    status,
    executionStopped: status !== "active",
    waiting: null,
  });
  // The Goal records attempt 1. Failed resumes left attempts 2 and 3, so the
  // fresh worker is attempt 4.
  const handle: GoalChildHandle = {
    model: "owning-provider/model",
    identity: {
      sessionId: "owner",
      runtimeId: "parent",
      taskId: "task",
      childId: "child-4",
      jobId: "group-4",
      attempt: 4,
      workerEpoch: "worker-epoch-4",
    },
    async start() {
      return snapshot();
    },
    async resume() {
      status = "active";
      activation++;
      return snapshot();
    },
    async pause() {
      status = "paused";
      return snapshot();
    },
    async observe() {
      return snapshot();
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "parent",
    async launch() {
      return handle;
    },
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("orphaned-goal");
  e.child = { taskId: "task", childId: "child-1", jobId: "group-1", attempt: 1, model: "m" };
  const resumed = await executor.resume(e);
  assert.equal(resumed.attempt, 4);
  assert.equal(status, "active");
});
