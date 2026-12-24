import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createDelegatedGoalExecutor, type GoalChildHandle } from "./goal-executor.ts";
import {
  isDelegatedGoalLaunchFailure,
  isDelegatedGoalNoEffectError,
} from "../shared/delegated-goal-errors.ts";
import { DelegatedGoalRegistry, type DelegatedGoalEntry } from "../workflows/delegated-goals.ts";
import { createGoalQuestions } from "../workflows/goal-questions.ts";
registerHooks({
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
    // Native manager imports SDK helpers transitively. No live SDK operation is
    // allowed here. Any other named SDK import fails instead of gaining a stub.
    if (specifier === "@earendil-works/pi-coding-agent")
      return {
        url: `data:text/javascript,${encodeURIComponent(
          "export const getAgentDir=()=>{throw Error('Live agent directory is forbidden')};",
        )}`,
        shortCircuit: true,
      };
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      if (specifier.endsWith(".js")) {
        const source = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
        if (existsSync(source)) return { url: source.href, shortCircuit: true };
      }
      if (specifier.endsWith(".json"))
        return {
          url: `data:text/javascript,${encodeURIComponent(
            `export default ${readFileSync(new URL(specifier, context.parentURL), "utf8")}`,
          )}`,
          shortCircuit: true,
        };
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

test("a live Goal edit is not reported delivered when no coordinator is bound", async () => {
  const goal = { ...entry("vm-steer"), status: "active" as const };
  goal.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pinned/bin/pi-auto-worker",
    repos: ["/repo"],
    taskId: "task",
    childId: "child",
    jobId: "job",
    attempt: 1,
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "owner",
    runtimeId: "runtime",
    launch: async () => assert.fail("an edit must not launch"),
    recover: async () => null,
  });
  await assert.rejects(executor.steer(goal, "Heads up, a task was added"));
  // A paused Goal takes the edit on Resume, so there is nothing to deliver.
  await executor.steer({ ...goal, status: "paused" }, "Heads up, a task was added");
  // A native Goal keeps returning quietly, as before.
  await executor.steer({ ...goal, child: { ...goal.child, backend: "native" } }, "Heads up");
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
    for (const mode of ["lost-receipt", "before-bootstrap", "before-activation"] as const) {
      const calls: string[] = [];
      let status: "active" | "paused" = "paused";
      const e = entry(`cleanup-${mode}`);
      e.repos = repos;
      const handle: GoalChildHandle = {
        managed: true,
        backend: "pi-auto",
        piAutoWorkerBin: workerBin,
        repos,
        model: mode === "before-activation" ? "" : "host/model",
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
        async launch() {
          return handle;
        },
      });
      await assert.rejects(executor.start(e), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(
          error.message,
          /receipt lost|bootstrap failed|Invalid dedicated goal launch identity/,
        );
        assert.equal(isDelegatedGoalNoEffectError(error), false);
        return true;
      });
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
        e.child,
        null,
        "lost Start receipt must never be treated as an accepted binding",
      );
    }
  },
);

test("failed pi-auto successors retain linkage through eviction and cleanup", async () => {
  for (const stage of ["evicted-before-ready", "cleanup-uncertain"] as const) {
    const e = entry("12345678-1234-4234-9234-123456789abc");
    e.repos = ["/workspace/project"];
    const prior = {
      taskId: "task",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
      backend: "pi-auto" as const,
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: e.repos,
      model: "host/model",
    };
    e.child = prior;
    const successor = { ...prior, childId: "child-2", jobId: "job-2", attempt: 2 };
    const assignment = {
      entryId: e.id,
      backend: prior.backend,
      piAutoWorkerBin: prior.piAutoWorkerBin,
      repos: e.repos,
      policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
      goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
    };
    const priorGroup = {
      id: prior.jobId,
      children: [{ ...prior, reaped: true, spec: { assignedGoal: assignment } }],
    };
    let nextGroup: any;
    let evicted = false;
    let exactReloads = 0;
    const manager: any = Object.create(TuiNativeManager.prototype);
    manager.ready = () => true;
    manager.disposition = () => "native";
    manager.save = () => {};
    manager.loadRetainedGoal = () => {};
    manager.verifyGoalStopped = async () => {};
    manager.goalManifest = () => ({
      g: priorGroup,
      c: priorGroup.children[0],
      m: { sessionFile: "/state/prior/session.jsonl" },
    });
    manager.owned = (_owner: string, jobId: string) =>
      jobId === prior.jobId
        ? priorGroup
        : !evicted && nextGroup?.id === jobId
          ? nextGroup
          : undefined;
    manager.loadRetainedTarget = (owner: string, target: any) => {
      assert.equal(owner, "owner");
      assert.deepEqual(target, { job_id: successor.jobId });
      exactReloads++;
      evicted = false;
    };
    manager.refresh = async () => {
      if (stage === "evicted-before-ready") evicted = true;
    };
    manager.manifest = () => ({ sessionFile: "/state/successor/session.jsonl" });
    manager.tmux = { waitReady: async () => {} };
    manager.launch = async (
      spec: any,
      _owner: string,
      _cwd: string,
      _signal: unknown,
      update: any,
    ) => {
      nextGroup = {
        id: successor.jobId,
        children: [
          {
            ...successor,
            state: stage === "evicted-before-ready" ? "failed" : "waiting",
            error: stage === "evicted-before-ready" ? "fixture startup refusal" : undefined,
            spec: { ...spec, assignedGoal: assignment },
          },
        ],
      };
      update({ details: { job_id: successor.jobId } });
      return { details: { job_id: successor.jobId } };
    };
    const handle: GoalChildHandle = {
      ...successor,
      managed: true,
      identity: {
        sessionId: "owner",
        runtimeId: "runtime",
        ...successor,
        workerEpoch: "epoch-2",
      },
      async start() {
        throw new Error("unused");
      },
      async resume() {
        throw new Error("fixture activation refusal");
      },
      async pause() {
        throw new Error("unused");
      },
      async observe() {
        return {
          goalId: e.id,
          activationId: "old-activation",
          status: "paused",
          executionStopped: true,
          waiting: null,
        };
      },
      async stop() {
        throw new Error("fixture cleanup uncertainty");
      },
    };
    const executor = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime",
      selectBackend: () => "pi-auto",
      async verifyStopped(value) {
        assert.deepEqual(value.child, prior);
      },
      async preparePiAutoResume() {
        return {};
      },
      async launch(value, previous) {
        assert.deepEqual(previous, prior);
        await manager.launchGoal(
          "owner",
          e.repos![0],
          { task: value.text, model: prior.model },
          assignment,
          previous,
          undefined,
          undefined,
          [],
        );
        return handle;
      },
    });
    let saved = { version: 1 as const, revision: 1, entries: [e] };
    let intents: any = null;
    const registry = new DelegatedGoalRegistry(
      "owner",
      executor,
      (value) => {
        saved = structuredClone(value);
      },
      saved,
      {
        save: (value) => {
          intents = structuredClone(value);
        },
      },
    );
    await assert.rejects(
      registry.mutate("owner", {
        action: "goals.resume",
        requestId: stage,
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
      }),
      (error: unknown) => {
        assert.ok(isDelegatedGoalLaunchFailure(error));
        assert.deepEqual(error.child, successor);
        assert.equal(isDelegatedGoalNoEffectError(error), false);
        return true;
      },
    );
    assert.deepEqual(saved.entries[0].child, successor);
    assert.ok(registry.blockedReason(e.id));
    assert.equal(exactReloads, stage === "evicted-before-ready" ? 1 : 0);
    if (stage === "cleanup-uncertain") assert.equal(executor.executionAvailable(e), false);
    const restarted = new DelegatedGoalRegistry("owner", executor, () => {}, saved, {
      initial: intents,
      save() {},
    });
    assert.deepEqual(restarted.snapshot().entries[0].child, successor);
    assert.ok(restarted.blockedReason(e.id));
  }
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
      async launch(goal, previous, backend = "native") {
        launches.push(backend);
        if (previous) return handles.get(goal.id)!;
        let status: "active" | "paused" = "paused";
        let activation = previous ? "activation-1" : "activation-0";
        const handle: GoalChildHandle = {
          managed: true,
          backend,
          piAutoWorkerBin: backend === "pi-auto" ? workerBin : undefined,
          repos: backend === "pi-auto" ? repos : goal.repos,
          model: "host/model",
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
      },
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
    auto.child = await executor.start(auto);
    assert.equal(auto.child.backend, "pi-auto");
    await executor.pause(auto);
    selected = "native";
    const reloaded = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime-after-reload",
      selectBackend: () => selected,
      async launch(goal, previous, backend = "native") {
        launches.push(backend);
        assert.equal(previous?.backend, "pi-auto");
        assert.equal(backend, "pi-auto", "Resume must use the persisted backend, not the selector");
        return handles.get(goal.id)!;
      },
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
    auto.child = await reloaded.resume(auto);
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
    native.child = await executor.start(native);
    assert.equal(native.child.backend, "native");
    const mixedReload = createDelegatedGoalExecutor({
      sessionId: "owner",
      runtimeId: "runtime-mixed",
      selectBackend: () => "pi-auto",
      async launch(goal, _previous, backend = "native") {
        launches.push(backend);
        assert.equal(backend, "native", "a retained native attempt must not switch backends");
        return handles.get(goal.id)!;
      },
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
      const questions = createGoalQuestions("e", "epoch", [], () => {});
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
  await assert.rejects(executor.resume(affected));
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
      Error,
      "ordinary observation must still reject the old pre-resume contract",
    );
    contractIds.set("a", "a-contract-2");
    await assert.rejects(executor.observe(stale));
    assert.equal((await executor.observe(b)).goalId, "b");
    handles[2].identity.workerEpoch = "replaced";
    await assert.rejects(executor.pause(a));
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
    {
      name: "native explicitly advertises mismatched repository scope",
      backend: "native",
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
        async launch() {
          return {
            managed: true,
            backend: fixture.backend,
            piAutoWorkerBin:
              fixture.backend === "pi-auto"
                ? "/nix/store/pi-auto-worker/bin/pi-auto-worker"
                : undefined,
            repos: fixture.scope === undefined ? undefined : [...fixture.scope],
            model: "host/model",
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
          } as GoalChildHandle;
        },
      });
      if (fixture.accepted) {
        const child = await executor.start(goal);
        assert.equal(child.backend, "native");
        assert.equal(child.repos, undefined);
        assert.equal(starts, 1);
        assert.equal(stops, 0);
      } else {
        await assert.rejects(executor.start(goal), /Invalid dedicated goal launch identity/);
        assert.equal(starts, 0, "invalid scope must be refused before Goal bootstrap");
        assert.equal(stops, 1, "refused allocations still request exact guarded cleanup");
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
    model: "host/model",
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
    async launch(entryArg, previous, backend, resumePreparation, preflightPreparation) {
      launchCalls++;
      assert.equal(previous, undefined);
      assert.equal(backend, "pi-auto");
      assert.equal(resumePreparation, undefined);
      assert.deepEqual(preflightPreparation, { prepared: true });
      assert.deepEqual(entryArg.originBindings, origins);
      return handle;
    },
  });

  await executor.preflight(goal, "goals.start");
  const startPreparation = await executor.prepareStart(goal);
  assert.deepEqual(startPreparation, { backend: "pi-auto", originBindings: origins });
  // The registry persists validated origins onto the entry before invoking Start.
  goal.originBindings = structuredClone(startPreparation.originBindings);
  const child = await executor.start(goal, startPreparation);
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
    model: "host/model",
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
    async launch(_entry, previous, backend, preparation, preflightPreparation) {
      launches++;
      assert.deepEqual(previous, retainedChild);
      assert.equal(backend, "pi-auto", "Resume remains pinned despite changed selection");
      assert.deepEqual(preparation, resumePreparation);
      assert.equal(preflightPreparation, preflightReceipt);
      return handle;
    },
  });

  await executor.preflight(goal, "goals.resume");
  assert.deepEqual(await executor.prepareResume(goal), resumePreparation);
  const child = await executor.resume(goal, resumePreparation);
  assert.equal(child.backend, "pi-auto");
  assert.equal(child.taskId, retainedChild.taskId);
  assert.equal(child.attempt, retainedChild.attempt);
  assert.equal(launches, 1);
});
