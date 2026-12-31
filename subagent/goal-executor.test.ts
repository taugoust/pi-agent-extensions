import { createLifetime } from "../shared/runtime-lifetime.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDelegatedGoalExecutor, type GoalChildHandle } from "./goal-executor.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import { DelegatedGoalRegistry, type DelegatedGoalEntry } from "../workflows/delegated-goals.ts";
import { createGoalQuestions } from "../workflows/goal-questions.ts";
import { goalRegistryFixture } from "../tests/goal-registry-fixture.ts";
import { type FixtureHandle, attached, launched, launching } from "../tests/goal-launch-fixture.ts";
registerHooks({
  load(url, context, next) {
    return next(
      url,
      url.endsWith(".json") ? { ...context, importAttributes: { type: "json" } } : context,
    );
  },
  resolve(specifier, context, next) {
    // Quiet-state initializes public presentation defaults at import time. Do not
    // read a live agent directory just to load the real native manager prototype.
    if (
      context.parentURL?.endsWith("/shared/quiet-state.ts") &&
      ["./extension-defaults.js", "./extension-defaults.ts"].includes(specifier)
    )
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export const readExtensionDefaults=name=>{" +
            "if(name!=='quiet-state')throw Error('Unexpected defaults read');return {}};",
        )}`,
        shortCircuit: true,
      };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      if (specifier.endsWith(".js")) {
        const source = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
        if (existsSync(source)) return { url: source.href, shortCircuit: true };
      }
    }
    return next(specifier, context);
  },
});
const { TuiNativeManager } = await import("./tui-native.ts");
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

test("VM display does not recover, observe or control a stopped Goal", async () => {
  const goal = entry("vm-display");
  goal.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
    repos: ["/repo"],
    taskId: "task",
    childId: "child",
    jobId: "job",
    attempt: 1,
  };
  const view = {
    draftId: "session-12345678-1234-4234-9234-123456789abc",
    checkedAt: 123,
    vm: [{ kind: "vm_launch" as const, key: "launch", status: "unknown" as const }],
    summary: "VM resource state is unknown.",
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    launch: async () => assert.fail("display must not launch"),
    recover: async () => assert.fail("display must not recover"),
    verifyStopped: async () => assert.fail("display must not verify logical stop"),
    piAutoGoalView: async (observed) => {
      assert.deepEqual(observed, goal);
      assert.equal(Object.isFrozen(observed.child), true);
      return view;
    },
  });
  const displayed = await executor.piAutoGoalView(goal);
  assert.deepEqual(displayed, view);
  assert.notEqual(displayed, view);
  assert.equal(Object.isFrozen(displayed.vm), true);
  await assert.rejects(executor.piAutoGoalView({ ...goal, child: null }));
});

test(
  "legacy Forget report is read-only and never invokes resource operations " +
    "or normalizes unknown status to empty",
  async () => {
    const goal = entry("forget-report");
    const report = {
      state: "readable" as const,
      recordPath: "/state/goal-resources.json",
      recordSha256: "a".repeat(64),
      entries: [
        {
          sequence: 1,
          kind: "helper",
          key: "unit",
          resource: { name: "helper.service" },
          status: "present" as const,
          detail: "unit is still active",
        },
      ],
      cleanupCommands: ["cleanup exact helper"],
    };
    let launches = 0;
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch() {
        launches++;
        throw Error("unused");
      },
      async humanForgetReport(observed) {
        assert.deepEqual(observed, goal);
        assert.equal(Object.isFrozen(observed), true);
        return report;
      },
    });
    const observed = await executor.humanForgetReport(goal);
    assert.deepEqual(observed, report);
    assert.notEqual(observed, report);
    assert.equal(Object.isFrozen(observed), true);
    assert.equal(Object.isFrozen(observed.entries), true);
    assert.equal(launches, 0);
    await assert.rejects(
      createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId: "runtime",
        async launch() {
          throw Error("unused");
        },
      }).humanForgetReport(goal),
    );
    await assert.rejects(
      createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId: "runtime",
        async launch() {
          throw Error("unused");
        },
        async humanForgetReport() {
          return { state: "missing", entries: "unknown", cleanupCommands: [] } as any;
        },
      }).humanForgetReport(goal),
    );
  },
);

test("recovery report keeps completion metadata distinct", async () => {
  const uncertain = {
    state: "unverified" as const,
    entries: [],
    unverifiedRows: [{ sequence: 1, key: "lease-A", resource: { lease_id: "lease-B" } }],
    cleanupCommands: [],
  };
  const uncertainExecutor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    async launch() {
      throw Error("unused");
    },
    async humanForgetReport() {
      return uncertain;
    },
  });
  assert.deepEqual(
    await uncertainExecutor.humanForgetReport(entry("unverified-report")),
    uncertain,
  );
  for (const inconsistent of [
    {
      ...uncertain,
      entries: [
        {
          sequence: 1,
          kind: "helper",
          key: "lease",
          resource: { lease_id: "lease" },
          status: "unknown",
        },
      ],
    },
    { ...uncertain, cleanupCommands: ["cleanup"] },
    { ...uncertain, state: "readable", unverifiedRows: [] },
  ]) {
    const invalidExecutor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch() {
        throw Error("unused");
      },
      async humanForgetReport() {
        return inconsistent as any;
      },
    });
    await assert.rejects(invalidExecutor.humanForgetReport(entry("inconsistent-report")));
  }

  for (const [kind, status, valid] of [
    ["created", "recorded", true],
    ["created", "unknown", true],
    ["created", "gone", false],
    ["created", "present", false],
    ["helper", "recorded", false],
    ["unknown-kind", "gone", false],
  ] as const) {
    const report = {
      state: "readable",
      entries: [
        {
          sequence: 1,
          kind: "helper",
          key: "lease",
          resource: { lease_id: "lease" },
          status: "unknown",
        },
        {
          sequence: 2,
          kind,
          key: "helper/lease",
          resource: { kind: "helper", key: "lease", exit_status: 0 },
          status,
        },
      ],
      cleanupCommands: [],
    };
    let launches = 0;
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch() {
        launches++;
        throw Error("unused");
      },
      async humanForgetReport() {
        return report as any;
      },
    });
    if (valid) {
      assert.deepEqual(await executor.humanForgetReport(entry("metadata-report")), report);
      report.entries.shift();
      report.entries[0]!.sequence = 1;
      await assert.rejects(executor.humanForgetReport(entry("metadata-report")));
    } else await assert.rejects(executor.humanForgetReport(entry("metadata-report")));
    assert.equal(launches, 0);
  }
});

test(
  "legacy Forget executor callback is eligibility-only and never invokes " +
    "resource operations or stop/cleanup capabilities",
  async () => {
    const goal = entry("legacy-forget");
    let eligibilityCalls = 0;
    let launchCalls = 0;
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch() {
        launchCalls++;
        throw Error("unused");
      },
      async verifyLegacyForget(observed, pendingIntent) {
        eligibilityCalls++;
        assert.deepEqual(observed, goal);
        assert.equal(pendingIntent, null);
      },
    });
    await executor.verifyLegacyForget(goal, null);
    assert.equal(eligibilityCalls, 1);
    assert.equal(launchCalls, 0);
    await assert.rejects(
      createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId: "runtime",
        async launch() {
          throw Error("unused");
        },
      }).verifyLegacyForget(goal, null),
      /eligibility is unavailable/,
    );
  },
);

test(
  "clear-only executor verifier binds the exact failed Start child and refuses successors " +
    "without changing retained Goal records",
  async () => {
    const goal = entry("clear-only");
    const repos = ["/workspace/project"];
    const child = {
      backend: "pi-auto" as const,
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos,
      taskId: "task-clear",
      childId: "child-clear",
      jobId: "job-clear",
      attempt: 1,
      model: "fixture",
    };
    goal.repos = repos;
    goal.child = child;
    const calls: unknown[] = [];
    let launches = 0;
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch() {
        launches++;
        throw Error("unused");
      },
      async verifyClearable(context) {
        assert.deepEqual(context.entry.child, child);
        assert.deepEqual(context.child, child);
        assert.equal(context.intent.action, "goals.start");
        assert.equal(context.intent.previousChild, null);
        calls.push(context);
      },
    });
    const context = {
      entry: goal,
      child,
      entryRevision: goal.revision,
      intent: {
        requestId: "start-request",
        action: "goals.start",
        entryId: goal.id,
        expectedEntryRevision: goal.revision,
        previousChild: null,
        writerEpoch: "old-owner",
      },
    } as const;
    await executor.verifyClearable(context);
    assert.equal(calls.length, 1);
    assert.equal(Object.isFrozen((calls[0] as any).intent), true);
    for (const invalid of [
      {
        ...context,
        intent: { ...context.intent, action: "goals.resume" },
      },
      {
        ...context,
        child: { ...child, childId: "wrong-child" },
      },
      {
        ...context,
        child: { ...child, backend: "native" as const },
      },
      {
        ...context,
        child: { ...child, attempt: 2 },
      },
      {
        ...context,
        child: null,
      },
    ])
      await assert.rejects(executor.verifyClearable(invalid as any));
    assert.equal(calls.length, 1);
    assert.equal(launches, 0);
  },
);
test(
  "pi-auto start receipt loss and pre-bootstrap failure use exact " + "settled teardown",
  async () => {
    const workerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
    const repos = ["/workspace/project"];
    for (const mode of ["lost-receipt", "before-bootstrap"] as const) {
      const calls: string[] = [];
      let status: "active" | "paused" = "paused";
      const e = entry(`cleanup-${mode}`);
      e.repos = repos;
      const handle: GoalChildHandle = {
        managed: true,
        backend: "pi-auto",
        piAutoWorkerBin: workerBin,
        repos,
        identity: {
          sessionId: "owner",
          runtimeId: "runtime",
          taskId: `task-${mode}`,
          childId: `child-${mode}`,
          jobId: `job-${mode}`,
          attempt: 1,
          workerEpoch: `epoch-${mode}`,
        },
        async start() {
          if (mode === "lost-receipt") status = "active";
          throw new Error(mode === "lost-receipt" ? "start receipt lost" : "bootstrap failed");
        },
        async resume() {
          throw new Error("not used");
        },
        async pause() {
          calls.push("pause");
          status = "paused";
          return {
            goalId: e.id,
            activationId: "activation",
            status,
            executionStopped: true,
            waiting: null,
          };
        },
        async observe() {
          return {
            goalId: e.id,
            activationId: "activation",
            status,
            executionStopped: status === "paused",
            waiting: null,
          };
        },
        async settle() {
          calls.push("settle");
          return this.observe();
        },
        async stop(receipt) {
          assert.equal(receipt, undefined, "failed launch has no fabricated stop receipt");
          calls.push("cancel");
          if (status === "active") await this.pause();
          if (mode === "lost-receipt") calls.push("settle");
          calls.push("shutdown-after-response", "await-wrapper-exit-and-status");
        },
      };
      const executor = createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId: "runtime",
        selectBackend: () => "pi-auto",
        ...launching(() => handle),
        async verifyStopped() {},
      });
      e.child = await launched(executor, "start", e);
      await attached(executor);
      assert.deepEqual(
        calls,
        mode === "lost-receipt"
          ? [
              "cancel",
              "pause",
              "settle",
              "shutdown-after-response",
              "await-wrapper-exit-and-status",
            ]
          : ["cancel", "shutdown-after-response", "await-wrapper-exit-and-status"],
      );
      assert.equal(
        (await executor.observe(e))?.status,
        "blocked",
        "lost Start receipt must never be treated as an accepted binding",
      );
    }
  },
);

test("a Goal worker that never starts is blocked, notified and cleared after reload", async () => {
  const root = await mkdtemp(join(tmpdir(), "goal-never-started-"));
  const env = {
    launcher: process.env.PI_TUI_WORKER_LAUNCHER,
    mode: process.env.PI_TUI_WORKER_LAUNCH_MODE,
  };
  process.env.PI_TUI_WORKER_LAUNCHER = "/nix/store/fixture/bin/pi";
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  const store = goalRegistryFixture();
  const notices: any[] = [];
  let notified = Promise.withResolvers<void>();
  let launches = 0;
  const launchError = new Error(`Launch failed in ${root}`);
  /** A real manager, executor and registry over the same saved state. Only tmux and the parent
   * are fixtures. After `answered` calls the tmux server answers only once `reach` is called. */
  const runtime = (answered: number) => {
    const manager: any = new TuiNativeManager(
      root,
      () => "native",
      () => true,
      16,
    );
    const server = Promise.withResolvers<void>();
    let calls = 0;
    manager.tmux.resolveCaller = async () => {
      if (++calls > answered) await server.promise;
      return {
        socketPath: join(root, "tmux.sock"),
        serverEpoch: "1:2",
        sessionId: "$1",
        windowId: "@1",
        paneId: "%1",
        ownershipNonce: "1".repeat(64),
      };
    };
    manager.tmux.launch = async () => {
      launches++;
      throw launchError;
    };
    manager.tmux.stopUncommittedStartup = async () => {};
    manager.activate("owner", (notice: unknown) => {
      notices.push(notice);
      notified.resolve();
      return true;
    });
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      launch: (goal, previous) =>
        manager.launchGoal(
          "owner",
          root,
          { task: goal.text, model: "host/model" },
          {
            entryId: goal.id,
            policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
            goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
          },
          previous,
        ),
      async attach(_goal, child) {
        await manager.awaitGoalReady("owner", child);
        return assert.fail("a worker that never started has no Goal handle");
      },
      launchFailure: (goal) => manager.goalLaunchFailure("owner", goal.child!, goal.id),
      recover: async (goal) =>
        (await manager.goalIsLive("owner", goal.child!, goal.id))
          ? assert.fail("a worker that never started is not live")
          : null,
      verifyStopped: (goal) => manager.verifyGoalStopped("owner", goal.child!, goal.id),
    });
    const registry = new DelegatedGoalRegistry("owner", executor, store.save, store.load(), {
      initial: store.loadIntent(),
      save: store.saveIntent,
    });
    return { manager, registry, reach: () => server.resolve() };
  };
  const act = (registry: DelegatedGoalRegistry, action: string, requestId: string) => {
    const goal = registry.snapshot().entries[0];
    return registry.mutate("owner", {
      action,
      requestId,
      expectedGoalId: goal.id,
      expectedEntryRevision: goal.revision,
    } as any);
  };
  const runtimes: ReturnType<typeof runtime>[] = [];
  const reload = async (answered: number) => {
    const previous = runtimes.at(-1);
    if (previous) {
      const down = previous.manager.shutdown();
      previous.reach();
      await down;
    }
    runtimes.push(runtime(answered));
    return runtimes.at(-1)!;
  };
  try {
    // Start allocates the attempt. The tmux server stops answering before its worker launches.
    const first = await reload(2);
    await first.registry.mutate("owner", {
      action: "goals.create",
      requestId: "create",
      expectedGoalId: null,
      objective: "never started",
    });
    const started = await act(first.registry, "goals.start", "start");
    assert.equal(started.entries[0].status, "active");
    const child = started.entries[0].child;
    // A reload before the launch sees a pending attempt, not a failed one.
    const second = await reload(0);
    await second.registry.refresh();
    assert.equal(store.load().entries[0].status, "active");
    assert.deepEqual(store.load().entries[0].child, child);
    assert.deepEqual(notices, []);
    await assert.rejects(act(second.registry, "goals.start", "retry-pending"));
    // The launcher then fails before any worker manifest exists.
    second.reach();
    await notified.promise;
    await second.registry.refresh();
    assert.equal(store.load().entries[0].status, "blocked");
    assert.deepEqual(store.load().entries[0].child, child);
    assert.deepEqual(store.loadIntent(), []);
    assert.deepEqual(
      notices.map((notice) => [notice.child_id, notice.state]),
      [[child?.childId, "failed"]],
    );
    await assert.rejects(act(second.registry, "goals.start", "retry-failed"));
    const third = await reload(Infinity);
    await assert.rejects(act(third.registry, "goals.resume", "resume-failed"), (error) => {
      assert.ok(isDelegatedGoalNoEffectError(error));
      assert.ok(error.message.includes(launchError.message));
      return true;
    });
    assert.equal(store.load().entries[0].status, "blocked");
    assert.deepEqual(store.load().entries[0].child, child);
    assert.equal(launches, 1);
    const cleared = await act(third.registry, "goals.clear", "clear");
    assert.equal(cleared.entries[0].status, "cleared");
    assert.equal(launches, 1, "the failed attempt is never launched again");
  } finally {
    for (const { manager, reach } of runtimes) {
      reach();
      await manager.shutdown();
    }
    for (const [key, value] of [
      ["PI_TUI_WORKER_LAUNCHER", env.launcher],
      ["PI_TUI_WORKER_LAUNCH_MODE", env.mode],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
});

test("a launched attempt runs its Goal only after the registry saved it", async () => {
  const store = goalRegistryFixture();
  const calls: string[] = [];
  let saving: PromiseWithResolvers<void> | undefined;
  let saveFails = false;
  let stopped = true;
  const snapshot = () => ({
    goalId: "goal",
    activationId: `activation-${calls.length}`,
    status: stopped ? ("paused" as const) : ("active" as const),
    executionStopped: stopped,
    waiting: null,
  });
  const handle: GoalChildHandle = {
    managed: true,
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task",
      childId: "child",
      jobId: "job",
      attempt: 1,
      workerEpoch: "epoch",
    },
    async start() {
      calls.push("start");
      stopped = false;
      return snapshot();
    },
    async resume() {
      calls.push("resume");
      stopped = false;
      return snapshot();
    },
    async pause() {
      stopped = true;
      return snapshot();
    },
    observe: async () => snapshot(),
    settle: async () => snapshot(),
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    ...launching(() => handle),
    recover: async () => handle,
    async verifyStopped() {},
  });
  const registry = new DelegatedGoalRegistry(
    "owner",
    executor,
    async (state) => {
      if (saving || saveFails) {
        // Everything queued behind the launch has run while the save is still open.
        await attached(executor);
        calls.push("save");
        if (saveFails) throw new Error("The Goal state could not be saved");
        await saving!.promise;
      }
      store.save(state);
    },
    store.load(),
  );
  const act = (action: string, requestId: string) => {
    const goal = registry.snapshot().entries[0];
    return registry.mutate("owner", {
      action,
      requestId,
      expectedGoalId: goal.id,
      expectedEntryRevision: goal.revision,
    } as any);
  };
  await registry.mutate("owner", {
    action: "goals.create",
    requestId: "create",
    expectedGoalId: null,
    objective: "activate after save",
  });
  saving = Promise.withResolvers<void>();
  const started = act("goals.start", "start");
  saving.resolve();
  await started;
  await attached(executor);
  assert.deepEqual(calls, ["save", "start"]);
  saving = undefined;
  await act("goals.pause", "pause");
  saveFails = true;
  await assert.rejects(act("goals.resume", "resume"));
  await attached(executor);
  assert.deepEqual(calls, ["save", "start", "save"], "a Resume that wasn't saved never runs");
});

test("a parent reload restores the saved intent of a pending start or resume once", async () => {
  const store = goalRegistryFixture();
  const calls: string[] = [];
  /** A worker process of one attempt. It acknowledges a repeated start or resume once it ran
   * one, as the real Goal worker does. */
  const worker = (attempt: number, goal?: { status: string; activation: number }) => ({
    attempt,
    goal,
    activated: false,
    ready: Promise.withResolvers<void>(),
    exited: false,
  });
  type Worker = ReturnType<typeof worker>;
  const snapshot = (w: Worker) => ({
    goalId: "goal",
    activationId: `activation-${w.goal!.activation}`,
    status: w.goal!.status as any,
    executionStopped: w.goal!.status !== "active",
    waiting: null,
  });
  const handle = (w: Worker): GoalChildHandle => ({
    managed: true,
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task",
      childId: `child-${w.attempt}`,
      jobId: `job-${w.attempt}`,
      attempt: w.attempt,
      workerEpoch: `epoch-${w.attempt}`,
    },
    async start() {
      if (w.activated) return snapshot(w);
      w.activated = true;
      calls.push(`start-${w.attempt}`);
      w.goal = { status: "active", activation: 1 };
      return snapshot(w);
    },
    async resume() {
      if (w.activated) return snapshot(w);
      w.activated = true;
      calls.push(`resume-${w.attempt}`);
      w.goal = { status: "active", activation: w.goal!.activation + 1 };
      return snapshot(w);
    },
    async pause() {
      w.goal!.status = "paused";
      w.activated = false;
      return snapshot(w);
    },
    observe: async () => snapshot(w),
    settle: async () => snapshot(w),
    async stop() {
      w.exited = !keepAlive;
    },
  });
  // A stopped worker exits unless it stays live, as one native can reuse in place.
  let keepAlive = false;
  const workers: Worker[] = [worker(1)];
  // Each runtime is one parent process. A dead one never gets past a pending readiness.
  const runtime = () => {
    let dead = false;
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      async launch(_goal, previous) {
        if (previous && workers.at(-1)!.exited)
          workers.push(worker(2, workers[0].goal && { ...workers[0].goal }));
        const { attempt } = workers.at(-1)!;
        return {
          taskId: "task",
          childId: `child-${attempt}`,
          jobId: `job-${attempt}`,
          attempt,
          backend: "native",
        };
      },
      async attach(_goal, child) {
        const w = workers[child.attempt - 1];
        await w.ready.promise;
        if (dead) await new Promise(() => {});
        return handle(w);
      },
      async attemptStatus(goal) {
        const w = workers[goal.child!.attempt - 1];
        return { live: !w.exited, goal: w.activated ? (w.goal?.status ?? null) : null };
      },
      recover: async (goal) => {
        const w = workers[goal.child!.attempt - 1];
        return w.exited || !w.goal ? null : handle(w);
      },
      async verifyStopped() {},
    });
    const registry = new DelegatedGoalRegistry("owner", executor, store.save, store.load(), {
      initial: store.loadIntent(),
      save: store.saveIntent,
    });
    return { registry, die: () => (dead = true) };
  };
  const act = (registry: DelegatedGoalRegistry, action: string, requestId: string) => {
    const goal = registry.snapshot().entries[0];
    return registry.mutate("owner", {
      action,
      requestId,
      expectedGoalId: goal.id,
      expectedEntryRevision: goal.revision,
    } as any);
  };
  const status = () => store.load().entries[0].status;
  // The parent dies after saving Start, before the worker is ready.
  const first = runtime();
  await first.registry.mutate("owner", {
    action: "goals.create",
    requestId: "create",
    expectedGoalId: null,
    objective: "restore pending launches",
  });
  await act(first.registry, "goals.start", "start");
  first.die();
  const second = runtime();
  const restoring = second.registry.refresh();
  workers[0].ready.resolve();
  await restoring;
  await second.registry.refresh();
  assert.deepEqual(calls, ["start-1"]);
  assert.equal(status(), "active");
  // A reload while the Goal runs acknowledges it without new Goal work.
  second.die();
  const third = runtime();
  await third.registry.refresh();
  assert.deepEqual(calls, ["start-1"]);
  await act(third.registry, "goals.pause", "pause");
  // The parent dies after saving Resume, before the new attempt's worker is ready.
  await act(third.registry, "goals.resume", "resume");
  third.die();
  const fourth = runtime();
  const resuming = fourth.registry.refresh();
  workers[1].ready.resolve();
  await resuming;
  assert.deepEqual(calls, ["start-1", "resume-2"]);
  assert.equal(status(), "active");
  // The resumed attempt pauses itself for safety before the parent sees it. A reload keeps it.
  workers[1].goal!.status = "paused";
  fourth.die();
  keepAlive = true;
  const fifth = runtime();
  await fifth.registry.refresh();
  assert.deepEqual(calls, ["start-1", "resume-2"]);
  assert.equal(status(), "paused");
  // An explicit Resume of that same live attempt still runs it once more.
  await act(fifth.registry, "goals.resume", "resume-in-place");
  await fifth.registry.refresh();
  assert.deepEqual(calls, ["start-1", "resume-2", "resume-2"]);
  assert.equal(status(), "active");
});

test(
  "backend selection affects new launches only and retained " + "attempts keep their verifier",
  async () => {
    let selected: "native" | "pi-auto" = "pi-auto";
    const launches: string[] = [];
    const verifications: string[] = [];
    const workerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
    const repos = ["/workspace/project"];
    const origins = [
      {
        name: "project",
        repository: repos[0]!,
        assigned_branch: "feature/goal",
        baseline_commit: "a".repeat(40),
        forgeRepository: "github.com/team/project",
      },
    ];
    const result = {
      name: "project",
      repository: repos[0]!,
      assigned_branch: "feature/goal",
      baseline_commit: "b".repeat(40),
      result_commit: "b".repeat(40),
      forgeRepository: "github.com/team/project",
      intent: "unchanged" as const,
    };
    const handles = new Map<string, GoalChildHandle>();
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      selectBackend: () => selected,
      ...launching((goal, previous, backend = "native") => {
        launches.push(backend);
        if (previous) return handles.get(goal.id)!;
        let status: "active" | "paused" = "paused";
        let activation = previous ? "activation-1" : "activation-0";
        const handle: GoalChildHandle = {
          managed: true,
          backend,
          piAutoWorkerBin: backend === "pi-auto" ? workerBin : undefined,
          repos: backend === "pi-auto" ? repos : goal.repos,
          identity: {
            sessionId: "owner",
            runtimeId: "runtime",
            taskId: previous?.taskId ?? `task-${goal.id}`,
            childId: previous?.childId ?? `child-${goal.id}`,
            jobId: previous?.jobId ?? `job-${goal.id}`,
            attempt: previous?.attempt ?? 1,
            workerEpoch: `epoch-${goal.id}`,
          },
          async start() {
            status = "active";
            return {
              goalId: goal.id,
              activationId: activation,
              status,
              waiting: null,
              executionStopped: false,
            };
          },
          async resume() {
            status = "active";
            activation = `activation-${launches.length}`;
            return {
              goalId: goal.id,
              activationId: activation,
              status,
              waiting: null,
              executionStopped: false,
            };
          },
          async pause() {
            status = "paused";
            return {
              goalId: goal.id,
              activationId: activation,
              status,
              waiting: null,
              executionStopped: true,
            };
          },
          async observe() {
            return {
              goalId: goal.id,
              activationId: activation,
              status,
              waiting: null,
              executionStopped: status === "paused",
            };
          },
          async settle() {
            return this.observe();
          },
          async stop() {},
        };
        handles.set(goal.id, handle);
        return handle;
      }),
      async recover(goal) {
        return handles.get(goal.id) ?? null;
      },
      async verifyStopped() {},
      async verifyCompletion(goal) {
        verifications.push(`${goal.id}:${goal.child?.backend ?? "native"}`);
        return { requiresPrs: false, repositories: [result] };
      },
    });

    const auto = entry("auto-goal");
    auto.repos = repos;
    auto.originBindings = origins;
    auto.child = await launched(executor, "start", auto);
    assert.equal(auto.child.backend, "pi-auto");
    await executor.pause(auto);
    selected = "native";
    const reloaded = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime-after-reload",
      selectBackend: () => selected,
      ...launching((goal, previous, backend = "native") => {
        launches.push(backend);
        assert.equal(previous?.backend, "pi-auto");
        assert.equal(backend, "pi-auto", "Resume must use the persisted backend, not the selector");
        return handles.get(goal.id)!;
      }),
      async recover(goal) {
        return handles.get(goal.id) ?? null;
      },
      async verifyStopped() {},
      async verifyCompletion(goal) {
        verifications.push(`${goal.id}:${goal.child?.backend ?? "native"}`);
        return { requiresPrs: false, repositories: [result] };
      },
    });
    assert.equal((await reloaded.observe(auto))?.status, "paused");
    auto.child = await launched(reloaded, "resume", auto);
    assert.equal(auto.child.backend, "pi-auto");
    const verification = await reloaded.verifyCompletion(auto);
    assert.deepEqual(verification, {
      requiresPrs: true,
      requiredPrs: [
        {
          forgeRepository: "github.com/team/project",
          branch: "feature/goal",
          headSha: "b".repeat(40),
        },
      ],
    });

    const native = entry("native-goal");
    native.child = await launched(executor, "start", native);
    assert.equal(native.child.backend, "native");
    await attached(executor);
    const mixedReload = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime-mixed",
      selectBackend: () => "pi-auto",
      ...launching((goal, _previous, backend = "native") => {
        launches.push(backend);
        assert.equal(backend, "native", "a retained native attempt must not switch backends");
        return handles.get(goal.id)!;
      }),
      async recover(goal) {
        return handles.get(goal.id) ?? null;
      },
      async verifyStopped() {},
      async verifyCompletion(goal) {
        verifications.push(`${goal.id}:${goal.child?.backend ?? "native"}`);
        return { requiresPrs: false, repositories: [] };
      },
    });
    assert.equal((await mixedReload.observe(native))?.status, "active");
    await mixedReload.verifyCompletion(native);
    assert.deepEqual(launches, ["pi-auto", "pi-auto", "native"]);
    assert.deepEqual(verifications, ["auto-goal:pi-auto"]);
  },
);

for (const stoppedStatus of ["blocked", "usage_limited", "budget_limited", "complete"] as const)
  test(
    `automatic ${stoppedStatus} stop captures actual question ` + `cancellation before teardown`,
    async () => {
      const questions = createGoalQuestions("e", "epoch", [], () => {}, {
        lifetime: createLifetime(),
      });
      const pending = questions.request({
        kind: "questionnaire",
        questions: [
          { id: "q", prompt: "Choose", options: [{ value: "a", label: "A" }], allowOther: false },
        ],
      });
      const rejected = assert.rejects(pending);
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
        ...launching(() => ({
          identity: {
            sessionId: "s",
            runtimeId: "r",
            taskId: "task",
            childId: "child",
            jobId: "job",
            attempt: 1,
            workerEpoch: "epoch",
          },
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
        })),
      });
      const e = entry("e");
      e.child = await launched(executor, "start", e);
      await attached(executor);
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
        ...launching(() => {
          launches++;
          return handle;
        }),
        async recover() {
          return handle;
        },
        async verifyStopped() {
          assert.equal(status, "paused");
        },
      });
    const e = entry("catalog-goal");
    const first = make("parent-one");
    e.child = await launched(first, "start", e);
    await attached(first);
    const oldChild = structuredClone(e.child);
    const restored = make("parent-two");
    assert.equal((await restored.observe(e))?.status, "active");
    assert.equal(launches, 1, "Reload is observation/rebind, not another launch");
    await restored.pause(e);
    const resumed = await launched(restored, "resume", e);
    assert.deepEqual(resumed, oldChild);
    await attached(restored);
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
    ...launching(() => handle),
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("stale-active-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  const resumed = await launched(executor, "resume", e);
  assert.equal(resumed.childId, "child");
  await attached(executor);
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
    ...launching(() => handle),
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("busy-paused-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  const resumed = await launched(executor, "resume", e);
  assert.equal(resumed.childId, "child");
  await attached(executor);
  assert.equal(paused, 1);
  assert.equal(status, "active");
});

test("a resume whose fresh worker never idles stops it and reports it blocked", async () => {
  let stopped = 0;
  const handle: GoalChildHandle = {
    managed: true,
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
    ...launching(() => handle),
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("never-idle-goal");
  e.child = { taskId: "task", childId: "child", jobId: "normal-group", attempt: 1, model: "m" };
  e.child = await launched(executor, "resume", e);
  await attached(executor);
  assert.equal(stopped, 1);
  assert.equal((await executor.observe(e))?.status, "blocked");
});

test("one goal observation failure does not disable unrelated goal execution", async () => {
  const handles = new Map<string, GoalChildHandle>();
  const makeHandle = (goal: DelegatedGoalEntry): GoalChildHandle => ({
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
    ...launching((goal) => {
      const handle = makeHandle(goal as DelegatedGoalEntry);
      handles.set(goal.id, handle);
      return handle;
    }),
    async verifyStopped(goal) {
      if (goal.id === "affected") throw Error("exact stop proof unavailable");
    },
  });
  const affected = entry("affected");
  affected.child = await launched(executor, "start", affected);
  assert.equal(await executor.observe(affected), null);
  await assert.rejects(executor.resume(affected));
  assert.equal(executor.executionAvailable(), true);

  const independent = entry("independent");
  independent.child = await launched(executor, "start", independent);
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
      ...launching((e, previous) => {
        const attempt = (previous?.attempt ?? 0) + 1;
        let running = false;
        const handle: FixtureHandle = {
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
      }),
    });
    const a = entry("a"),
      b = entry("b");
    a.child = await launched(executor, "start", a);
    b.child = await launched(executor, "start", b);
    assert.notEqual(a.child.taskId, b.child.taskId);
    assert.equal(a.child.model, "owning-provider/gpt-6-astra:low");
    assert.equal(b.child.model, "owning-provider/gpt-6.1-sol:high");
    await assert.rejects(executor.update(a));
    await assert.rejects(executor.pause(a));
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
    a.child = await launched(executor, "resume", a);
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
      Error,
      "ordinary observation must still reject the old pre-resume contract",
    );
    contractIds.set("a", "a-contract-2");
    await assert.rejects(executor.observe(stale));
    assert.equal((await executor.observe(b)).goalId, "b");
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
    ...launching(() => handle),
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("orphaned-goal");
  e.child = { taskId: "task", childId: "child-1", jobId: "group-1", attempt: 1, model: "m" };
  const resumed = await launched(executor, "resume", e);
  assert.equal(resumed.attempt, 4);
  await attached(executor);
  assert.equal(status, "active");
});

test("Goal preflight is single-use and rejects changed backend or entry state", async () => {
  let selectedBackend: "native" | "pi-auto" = "native";
  let preflights = 0;
  let launches = 0;
  let lastReceipt: unknown;
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    selectBackend: () => selectedBackend,
    async preflight(_entry, _previous, backend, action) {
      preflights++;
      lastReceipt = { backend, action, index: preflights };
      return lastReceipt;
    },
    async launch(_entry, _previous, backend, resumePreparation, preflightPreparation) {
      launches++;
      assert.equal(backend, "native");
      assert.equal(resumePreparation, undefined);
      assert.equal(preflightPreparation, lastReceipt);
      throw new Error("fixture stopped before allocating a worker");
    },
  });

  const native = entry("native-preflight");
  await executor.preflight(native, "goals.start");
  const nativePreparation = await executor.prepareStart(native);
  assert.deepEqual(nativePreparation, { backend: "native" });
  await assert.rejects(executor.start(native, nativePreparation), /fixture stopped/);
  await assert.rejects(executor.start(native, nativePreparation), /missing or stale/);
  assert.equal(launches, 1, "a consumed preflight cannot be replayed");

  const changedBackend = entry("changed-backend");
  await executor.preflight(changedBackend, "goals.start");
  selectedBackend = "pi-auto";
  const beforePreparation = launches;
  await assert.rejects(executor.prepareStart(changedBackend), /preflight is unavailable/);
  assert.equal(launches, beforePreparation);

  selectedBackend = "native";
  const stale = entry("stale-entry");
  await executor.preflight(stale, "goals.start");
  const stalePreparation = await executor.prepareStart(stale);
  stale.revision++;
  await assert.rejects(executor.start(stale, stalePreparation), /missing or stale/);
  assert.equal(launches, beforePreparation);
});

test("repository scope validation is backend-aware and fails closed", async (t) => {
  for (const fixture of [
    {
      name: "native with saved repositories and no pi-auto scope",
      backend: "native",
      scope: undefined,
      accepted: true,
    },
    {
      name: "pi-auto missing repository scope",
      backend: "pi-auto",
      scope: undefined,
      accepted: false,
    },
    {
      name: "pi-auto mismatched repository scope",
      backend: "pi-auto",
      scope: ["/workspace/other"],
      accepted: false,
    },
  ] as const) {
    await t.test(fixture.name, async () => {
      const goal = entry("repository-scope");
      goal.repos = ["/workspace/project"];
      let starts = 0;
      let stops = 0;
      const executor = createDelegatedGoalExecutor({
        sessionId: "owner",
        runtimeId: "runtime",
        selectBackend: () => fixture.backend,
        ...launching(() => ({
          managed: true,
          backend: fixture.backend,
          piAutoWorkerBin:
            fixture.backend === "pi-auto"
              ? "/nix/store/pi-auto-worker/bin/pi-auto-worker"
              : undefined,
          repos: fixture.scope === undefined ? undefined : [...fixture.scope],
          identity: {
            sessionId: "owner",
            runtimeId: "runtime",
            taskId: "task-scope",
            childId: "child-scope",
            jobId: "job-scope",
            attempt: 1,
            workerEpoch: "epoch-scope",
          },
          async start() {
            starts++;
            return {
              goalId: goal.id,
              activationId: "activation-scope",
              status: "active",
              executionStopped: false,
              waiting: null,
            };
          },
          async resume() {
            throw new Error("not used");
          },
          async pause() {
            throw new Error("not used");
          },
          async observe() {
            throw new Error("not used");
          },
          async stop() {
            stops++;
          },
        })),
      });
      if (fixture.accepted) {
        const child = await launched(executor, "start", goal);
        assert.equal(child.backend, "native");
        assert.equal(child.repos, undefined);
        await attached(executor);
        assert.equal(starts, 1);
        assert.equal(stops, 0);
      } else {
        // The committed attempt is left to the registry's uncertain launch reconciliation.
        await assert.rejects(executor.start(goal), (error) => !isDelegatedGoalNoEffectError(error));
        await attached(executor);
        assert.equal(starts, 0, "invalid scope must be refused before Goal bootstrap");
      }
    });
  }
});

test("Pi Auto Start forwards saved origins separately from Resume data", async () => {
  const workerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
  const repos = ["/workspace/project"];
  const origins = [
    {
      name: "project",
      repository: "/workspace/project",
      assigned_branch: "goal",
      baseline_commit: "base",
    },
  ];
  const goal = entry("pi-auto-start");
  goal.repos = repos;
  let launchCalls = 0;
  const handle: GoalChildHandle = {
    managed: true,
    backend: "pi-auto",
    piAutoWorkerBin: workerBin,
    repos,
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task-start",
      childId: "child-start",
      jobId: "job-start",
      attempt: 1,
      workerEpoch: "epoch-start",
    },
    async start() {
      return {
        goalId: goal.id,
        activationId: "activation-start",
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async resume() {
      throw new Error("not used");
    },
    async pause() {
      throw new Error("not used");
    },
    async observe() {
      throw new Error("not used");
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    selectBackend: () => "pi-auto",
    async preflight(_entry, _previous, backend, action) {
      assert.equal(backend, "pi-auto");
      assert.equal(action, "goals.start");
      return { prepared: true };
    },
    async preparePiAutoStart() {
      return origins;
    },
    ...launching((entryArg, previous, backend, resumePreparation, preflightPreparation) => {
      launchCalls++;
      assert.equal(previous, undefined);
      assert.equal(backend, "pi-auto");
      assert.equal(resumePreparation, undefined);
      assert.deepEqual(preflightPreparation, { prepared: true });
      assert.deepEqual(entryArg.originBindings, origins);
      return handle;
    }),
  });

  await executor.preflight(goal, "goals.start");
  const startPreparation = await executor.prepareStart(goal);
  assert.deepEqual(startPreparation, { backend: "pi-auto", originBindings: origins });
  // The registry persists validated origins onto the entry before invoking Start.
  goal.originBindings = structuredClone(startPreparation.originBindings);
  const child = await launched(executor, "start", goal, startPreparation);
  assert.equal(child.backend, "pi-auto");
  assert.equal(launchCalls, 1);
});

test("Pi Auto Resume uses retained backend and one exact preflight receipt", async () => {
  const workerBin = "/nix/store/pi-auto-worker/bin/pi-auto-worker";
  const repos = ["/workspace/project"];
  const retainedChild = {
    backend: "pi-auto" as const,
    piAutoWorkerBin: workerBin,
    repos,
    taskId: "task-retained",
    childId: "child-retained",
    jobId: "job-retained",
    attempt: 1,
    model: "host/model",
  };
  const goal = entry("retained-resume");
  goal.repos = repos;
  goal.child = retainedChild;
  const resumePreparation = {
    piAutoContinuity: {
      stateDirectory: "/state",
      resumeDraftId: "draft-retained",
      repositoryBindings: [
        {
          name: "project",
          repository: "/workspace/project",
          assigned_branch: "goal",
          baseline_commit: "base",
        },
      ],
      priorResourceRecordPath: "/state/resources.json",
      priorManifestPath: "/state/manifest.json",
    },
  };
  const preflightReceipt = { action: "goals.resume", backend: "pi-auto" };
  let launches = 0;
  const handle: GoalChildHandle = {
    managed: true,
    backend: "pi-auto",
    piAutoWorkerBin: workerBin,
    repos,
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: retainedChild.taskId,
      childId: retainedChild.childId,
      jobId: retainedChild.jobId,
      attempt: retainedChild.attempt,
      workerEpoch: "epoch-retained",
    },
    async start() {
      throw new Error("not used");
    },
    async resume(goalId, activationId) {
      assert.equal(goalId, "retained-goal");
      assert.equal(activationId, "activation-before-resume");
      return {
        goalId: "retained-goal",
        activationId: "activation-after-resume",
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async pause() {
      throw new Error("not used");
    },
    async observe() {
      return {
        goalId: "retained-goal",
        activationId: "activation-before-resume",
        status: "paused",
        executionStopped: true,
        waiting: null,
      };
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    selectBackend: () => "native",
    async preflight(_entry, previous, backend, action) {
      assert.deepEqual(previous, retainedChild);
      assert.equal(backend, "pi-auto");
      assert.equal(action, "goals.resume");
      return preflightReceipt;
    },
    async preparePiAutoResume() {
      return resumePreparation;
    },
    async verifyStopped() {},
    ...launching((_entry, previous, backend, preparation, preflightPreparation) => {
      launches++;
      assert.deepEqual(previous, retainedChild);
      assert.equal(backend, "pi-auto", "Resume remains pinned despite changed selection");
      assert.deepEqual(preparation, resumePreparation);
      assert.equal(preflightPreparation, preflightReceipt);
      return handle;
    }),
  });

  await executor.preflight(goal, "goals.resume");
  assert.deepEqual(await executor.prepareResume(goal), resumePreparation);
  const child = await launched(executor, "resume", goal, resumePreparation);
  assert.equal(child.backend, "pi-auto");
  assert.equal(child.taskId, retainedChild.taskId);
  assert.equal(child.attempt, retainedChild.attempt);
  assert.equal(launches, 1);
});

test("a booting Pi Auto VM leaves other Goals' operations free, and pause stops it", async () => {
  /** One Goal's worker. Its readiness waits until `ready` resolves. */
  const worker = (id: string) => ({
    id,
    ready: Promise.withResolvers<void>(),
    isReady: false,
    status: null as null | "active" | "paused",
    calls: [] as string[],
  });
  type Worker = ReturnType<typeof worker>;
  const workers = new Map<string, Worker>([
    ["vm", worker("vm")],
    ["other", worker("other")],
    ["paused", worker("paused")],
  ]);
  const snapshot = (w: Worker) => ({
    goalId: w.id,
    activationId: `activation-${w.id}`,
    status: w.status!,
    executionStopped: w.status !== "active",
    waiting: null,
  });
  const handle = (w: Worker): GoalChildHandle => ({
    managed: true,
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: `task-${w.id}`,
      childId: `child-${w.id}`,
      jobId: `job-${w.id}`,
      attempt: 1,
      workerEpoch: `epoch-${w.id}`,
    },
    async start() {
      w.calls.push("start");
      w.status = "active";
      return snapshot(w);
    },
    resume: async () => assert.fail("nothing resumes"),
    async pause() {
      w.calls.push("pause");
      w.status = "paused";
      return snapshot(w);
    },
    observe: async () => snapshot(w),
    settle: async () => snapshot(w),
    async stop() {
      w.calls.push("stop");
    },
  });
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    selectBackend: () => "pi-auto",
    async launch(goal) {
      const w = workers.get(goal.id)!;
      const { taskId, childId, jobId, attempt } = handle(w).identity;
      return {
        taskId,
        childId,
        jobId,
        attempt,
        backend: "pi-auto",
        piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      };
    },
    async awaitReady(goal) {
      const w = workers.get(goal.id)!;
      await w.ready.promise;
      w.isReady = true;
    },
    attach: async (goal) => handle(workers.get(goal.id)!),
    async recover(goal) {
      assert.equal(
        workers.get(goal.id)!.isReady,
        true,
        "recovered a worker that is still starting",
      );
      return null;
    },
    async verifyStopped() {},
  });
  /** Settles within a second, so it isn't queued behind the booting worker. */
  const waited = new Error("operation waited on the booting worker");
  const prompt = <T>(work: Promise<T>) =>
    Promise.race([work, new Promise<never>((_, reject) => setTimeout(() => reject(waited), 1000))]);
  /** Resolves once a ready worker's bind, queued after its readiness, has run. */
  const bound = async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await attached(executor);
  };
  const goal = (id: string) => ({ ...entry(id), status: "active" as const });
  const other = { ...goal("other"), child: await launched(executor, "start", goal("other")) };
  workers.get("other")!.ready.resolve();
  await bound();
  assert.deepEqual(workers.get("other")!.calls, ["start"]);
  // The VM Goal and a Goal paused while booting both wait for their worker.
  const vm = { ...goal("vm"), child: await launched(executor, "start", goal("vm")) };
  const paused = { ...goal("paused"), child: await launched(executor, "start", goal("paused")) };
  assert.equal((await prompt(executor.observe(vm)))?.status, "active");
  assert.equal((await prompt(executor.observe(other)))?.status, "active");
  assert.equal((await prompt(executor.pause(other)))?.status, "paused");
  // Pausing a booting Goal answers right away. Its worker can't be stopped until it's ready.
  await assert.rejects(prompt(executor.pause(paused)), (error) => error !== waited);
  // So does the registry's stop check on a retry, without reaching for the worker.
  await assert.rejects(
    prompt(executor.verifyStopped(paused)),
    (error) => error !== waited && !(error instanceof assert.AssertionError),
  );
  workers.get("vm")!.ready.resolve();
  workers.get("paused")!.ready.resolve();
  await bound();
  assert.deepEqual(workers.get("vm")!.calls, ["start"]);
  // A Goal paused while it waited never starts. Its ready worker is stopped instead.
  assert.deepEqual(workers.get("paused")!.calls, ["stop"]);
  await executor.pause(paused);
});

test("pause during a native worker's startup waits and pauses the started Goal", async () => {
  const ready = Promise.withResolvers<void>();
  let status: null | "active" | "paused" = null;
  const calls: string[] = [];
  const snapshot = () => ({
    goalId: "native",
    activationId: "activation-native",
    status: status!,
    executionStopped: status !== "active",
    waiting: null,
  });
  const handle: GoalChildHandle = {
    managed: true,
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task-native",
      childId: "child-native",
      jobId: "job-native",
      attempt: 1,
      workerEpoch: "epoch-native",
    },
    async start() {
      calls.push("start");
      status = "active";
      return snapshot();
    },
    resume: async () => assert.fail("nothing resumes"),
    async pause() {
      calls.push("pause");
      status = "paused";
      return snapshot();
    },
    observe: async () => snapshot(),
    settle: async () => snapshot(),
    async stop() {
      calls.push("stop");
    },
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    async launch() {
      const { taskId, childId, jobId, attempt } = handle.identity;
      return { taskId, childId, jobId, attempt, backend: "native" };
    },
    awaitReady: async () => assert.fail("a native worker waits in the lane"),
    // A native attach waits for its worker in the lane.
    async attach() {
      await ready.promise;
      return handle;
    },
    async verifyStopped() {},
  });
  const goal = { ...entry("native"), status: "active" as const };
  const active = { ...goal, child: await launched(executor, "start", goal) };
  let settled = false;
  const pausing = executor.pause(active).finally(() => (settled = true));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false, "pause waits for the starting worker");
  ready.resolve();
  assert.equal((await pausing)?.status, "paused");
  // Pause then stops the paused worker, as for any started Goal.
  assert.deepEqual(calls, ["start", "pause", "stop"]);
});

test("a pushed non-forge Pi Auto repository needs its publish receipt, not a PR", async () => {
  const { assertHostPrCoverage } = await import("../workflows/goal/host-publication-gate.ts");
  const origin = {
    name: "project",
    repository: "/workspace/project",
    assigned_branch: "feature/goal",
    baseline_commit: "a".repeat(40),
  };
  const applied = (published: boolean) => ({
    ...origin,
    result_commit: "b".repeat(40),
    intent: "applied" as const,
    published,
  });
  let row = applied(true);
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    ...launching(() => {
      throw new Error("no launch in this test");
    }),
    async verifyCompletion() {
      return { requiresPrs: true, repositories: [row] };
    },
  });
  const goal = {
    ...entry("local-remote"),
    originBindings: [origin],
    child: {
      taskId: "task",
      childId: "child",
      jobId: "job",
      attempt: 1,
      backend: "pi-auto" as const,
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: [origin.repository],
    },
  };
  // The old requirement was a PR with an empty forge, which no registration could cover.
  assert.throws(() =>
    assertHostPrCoverage(
      [{ forgeRepository: "", branch: origin.assigned_branch, headSha: row.result_commit }],
      [],
    ),
  );
  const verification = await executor.verifyCompletion(goal);
  assert.deepEqual(verification, { requiresPrs: false, requiredPrs: [] });
  assertHostPrCoverage(verification ? verification.requiredPrs : [], []);
  row = applied(false);
  await assert.rejects(executor.verifyCompletion(goal));
});

test("resume does not pause a fresh Pi Auto worker whose Goal is already stopped", async () => {
  let activation = 1,
    status: "active" | "paused" = "paused",
    paused = 0;
  const snapshot = () => ({
    goalId: "logical-goal",
    activationId: `activation-${activation}`,
    status,
    executionStopped: status !== "active",
    waiting: null,
  });
  const piAuto = {
    backend: "pi-auto" as const,
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: ["/workspace/project"],
  };
  // A Pi Auto worker ends itself once its Goal settles, so a pause here would end it.
  const handle: GoalChildHandle = {
    managed: true,
    ...piAuto,
    identity: {
      sessionId: "owner",
      runtimeId: "worker-runtime",
      taskId: "task",
      childId: "child-2",
      jobId: "job-2",
      attempt: 2,
      workerEpoch: "worker-epoch-2",
    },
    async start() {
      return snapshot();
    },
    async resume() {
      assert.equal(paused, 0, "the fresh worker is still running");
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
    ...launching(() => handle),
    async recover() {
      return null;
    },
    async verifyStopped() {},
  });
  const e = entry("paused-pi-auto-goal");
  e.repos = piAuto.repos;
  e.child = { taskId: "task", childId: "child-1", jobId: "job-1", attempt: 1, ...piAuto };
  await launched(executor, "resume", e);
  await attached(executor);
  assert.equal(paused, 0);
  assert.equal(status, "active");
});

test("pausing a Pi Auto Goal whose Resume is still booting leaves it pausable", async () => {
  const ready = Promise.withResolvers<void>();
  const calls: string[] = [];
  let attempt = 1;
  const status: Record<number, "active" | "paused"> = {};
  const handle = (n: number): GoalChildHandle => ({
    managed: true,
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    identity: {
      sessionId: "owner",
      runtimeId: "runtime",
      taskId: "task-vm",
      childId: `child-vm-${n}`,
      jobId: `job-vm-${n}`,
      attempt: n,
      workerEpoch: `epoch-vm-${n}`,
    },
    async start() {
      calls.push(`start-${n}`);
      status[n] = "active";
      return {
        goalId: "vm",
        activationId: `a-${n}`,
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async resume() {
      calls.push(`resume-${n}`);
      status[n] = "active";
      return {
        goalId: "vm",
        activationId: `a-${n}-r`,
        status: "active",
        executionStopped: false,
        waiting: null,
      };
    },
    async pause() {
      calls.push(`pause-${n}`);
      status[n] = "paused";
      return {
        goalId: "vm",
        activationId: `a-${n}`,
        status: "paused",
        executionStopped: true,
        waiting: null,
      };
    },
    observe: async () => ({
      goalId: "vm",
      activationId: `a-${n}`,
      status: status[n] ?? "paused",
      executionStopped: status[n] !== "active",
      waiting: null,
    }),
    settle: async () => assert.fail("nothing settles"),
    async stop() {
      calls.push(`stop-${n}`);
    },
  });
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    selectBackend: () => "pi-auto",
    async launch() {
      const { taskId, childId, jobId } = handle(attempt).identity;
      return {
        taskId,
        childId,
        jobId,
        attempt,
        backend: "pi-auto",
        piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      };
    },
    async awaitReady(_goal, child) {
      // Attempt 1 is ready at once; the resumed attempt boots until the test lets it.
      if (child.attempt > 1) await ready.promise;
    },
    attach: async (_goal, child) => handle(child.attempt),
    recover: async () => null,
    async verifyStopped() {},
  });
  const goal = { ...entry("vm"), status: "active" as const };
  const first = { ...goal, child: await launched(executor, "start", goal) };
  await new Promise((resolve) => setTimeout(resolve, 10));
  await attached(executor);
  await executor.pause(first);
  // Resume launches attempt 2, whose VM is still booting when Pause arrives.
  attempt = 2;
  const second = { ...first, child: await launched(executor, "resume", first) };
  await assert.rejects(executor.pause(second), /still starting/);
  ready.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await attached(executor);
  // The paused attempt never runs its Goal, and the Goal can be paused now.
  assert.deepEqual(calls, ["start-1", "pause-1", "stop-1", "stop-2"]);
  await executor.pause(second);
});
