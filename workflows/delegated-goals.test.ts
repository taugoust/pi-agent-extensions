import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DelegatedGoalRegistry,
  type DelegatedGoalEntry,
  type DelegatedGoalExecutor,
} from "./delegated-goals.ts";
import { validateSavedGoalControl } from "./saved-goal-control.ts";
import { goalRegistryFixture } from "../tests/goal-registry-fixture.ts";
import { resolveGoalLimits, DEDICATED_GOAL_LIMITS } from "../shared/delegated-goal-policy.ts";
import { DelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import { createDelegatedGoalExecutor } from "../subagent/goal-executor.ts";
import { launching } from "../tests/goal-launch-fixture.ts";
import { normalizeGoalPrs } from "./goal/prs.ts";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  confirmHumanLegacyForget,
  humanForgetChecklist,
  type HumanForgetBinding,
  type HumanForgetReport,
} from "./human-goal-forget.ts";

async function humanForgetGrant(binding: HumanForgetBinding): Promise<object> {
  const ctx = {
    hasUI: true,
    isIdle: () => true,
    sessionManager: { getSessionId: () => binding.owner },
    ui: { input: async () => `FORGET ${binding.entryId}` },
  } as unknown as ExtensionContext;
  const grant = await confirmHumanLegacyForget(binding, ctx, {
    isCurrent: () => true,
    delegatedChild: false,
  });
  assert.ok(grant);
  return grant;
}

function fixture(journal?: { save: () => void | Promise<void> }) {
  const calls: string[] = [];
  const steers: string[] = [];
  let launches = 0;
  const executor: DelegatedGoalExecutor = {
    async start(e) {
      calls.push(`start:${e.id}`);
      launches++;
      return {
        taskId: `task:${e.id}`,
        childId: `child:${e.id}:1`,
        jobId: `job:${e.id}:1`,
        attempt: 1,
      };
    },
    async resume(e) {
      calls.push(`resume:${e.id}`);
      return {
        taskId: e.child!.taskId,
        childId: `child:${e.id}:2`,
        jobId: `job:${e.id}:2`,
        attempt: 2,
      };
    },
    async pause(e) {
      calls.push(`pause:${e.id}`);
    },
    async verifyStopped(e) {
      calls.push(`verified-stopped:${e.id}`);
    },
    async steer(_e, message) {
      steers.push(message);
    },
  };
  const saves: unknown[] = [];
  const registry = new DelegatedGoalRegistry(
    "parent",
    executor,
    (s) => void saves.push(s),
    undefined,
    journal,
  );
  let id = 0;
  const create = (objective: string, brief?: string, requestId = String(++id)) =>
    registry.mutate("parent", {
      action: "goals.create",
      requestId,
      expectedGoalId: null,
      objective,
      ...(brief === undefined ? {} : { brief }),
    });
  const act = (entry: DelegatedGoalEntry, action: any, extra = {}) =>
    registry.mutate("parent", {
      action,
      requestId: String(++id),
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      ...extra,
    });
  return { registry, executor, calls, steers, saves, create, act, launches: () => launches };
}

function linkFailedPiAutoAttempt(entry: DelegatedGoalEntry, label: string) {
  const repos = [`/workspace/${label}`];
  const child = {
    backend: "pi-auto" as const,
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos,
    taskId: `task:${label}`,
    childId: `child:${label}`,
    jobId: `job:${label}`,
    attempt: 1,
    model: "fixture",
  };
  entry.repos = repos;
  entry.child = child;
  return child;
}

test("verified stopped worker reconciles the parent Goal registry without child RPC", async () => {
  const f = fixture();
  const created = await f.create("stop a blocked coordinator");
  const started = await f.act(created.entries[0], "goals.start");
  const active = started.entries[0];
  const child = active.child!;
  const proof = {
    sessionId: "parent",
    entryId: active.id,
    ...child,
    workerEpoch: "worker-epoch",
    paneId: "%21",
    stoppedAt: new Date().toISOString(),
  };
  const paused = await f.registry.reconcileVerifiedStoppedChild(
    "parent",
    { entryId: active.id, ...child },
    proof,
  );
  assert.equal(paused.entries[0].status, "paused");
  assert.deepEqual(paused.entries[0].stopProof, proof);
  const repeated = await f.registry.reconcileVerifiedStoppedChild(
    "parent",
    { entryId: active.id, ...child },
    { ...proof, stoppedAt: new Date(Date.parse(proof.stoppedAt) + 1).toISOString() },
  );
  assert.equal(repeated.entries[0].revision, paused.entries[0].revision);
  assert.deepEqual(repeated.entries[0].stopProof, proof);
  assert.equal(
    f.calls.some((call) => call.startsWith("pause:")),
    false,
  );
  await assert.rejects(
    f.registry.reconcileVerifiedStoppedChild(
      "parent",
      { entryId: active.id, ...child, childId: "other" },
      proof,
    ),
  );
});

test("saved goal brief creation, atomic replacement and legacy absence", async () => {
  const f = fixture();
  const objective = "Short outcome";
  const initialBrief = "b".repeat(4_000);
  await f.create(objective, initialBrief);
  await assert.rejects(f.create(objective, "b".repeat(4_001)));
  let entry = f.registry.snapshot().entries[0];
  assert.equal(entry.brief, initialBrief);
  assert.equal(entry.brief?.length, 4_000, "the runtime accepts the full brief limit");

  const briefOnly = await f.act(entry, "goals.tasks", { brief: "Brief-only replacement" });
  entry = briefOnly.entries[0];
  assert.equal(entry.brief, "Brief-only replacement");

  const taskOnly = await f.act(entry, "goals.tasks", {
    taskEdits: [{ text: "Add a task" }],
  });
  entry = taskOnly.entries[0];
  assert.equal(entry.brief, "Brief-only replacement", "task-only updates preserve the brief");

  const replaced = await f.act(entry, "goals.tasks", {
    brief: "Replacement instructions",
    taskEdits: [{ text: "Another task" }],
  });
  entry = replaced.entries[0];
  assert.equal(entry.brief, "Replacement instructions");
  assert.equal(entry.tasks.length, 2, "brief and checklist edits apply together");

  const cleared = await f.act(entry, "goals.tasks", { brief: "" });
  entry = cleared.entries[0];
  assert.equal(entry.brief, undefined, "an empty brief clears it");

  const beforeFailure = f.registry.snapshot();
  await assert.rejects(f.act(entry, "goals.tasks", { brief: "b".repeat(4_001) }));
  await assert.rejects(
    f.act(entry, "goals.tasks", {
      brief: "Must not partially persist",
      taskEdits: [{ id: "foreign", text: "Invalid task" }],
    }),
  );
  assert.deepEqual(f.registry.snapshot(), beforeFailure);

  const legacy = structuredClone(f.registry.snapshot());
  delete (legacy.entries[0] as { brief?: string }).brief;
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, legacy);
  assert.equal(restored.snapshot().entries[0].brief, undefined);
});

test("active saved Goal edits steer the coordinator without pausing", async () => {
  const f = fixture();
  await f.create("Saved outcome", "Original brief");
  const started = await f.act(f.registry.snapshot().entries[0], "goals.start");
  const updated = await f.act(started.entries[0], "goals.add_task", {
    text: "Run the new verification",
  });
  const entry = updated.entries[0];
  assert.equal(entry.status, "active");
  assert.ok(JSON.stringify(f.saves.at(-1)).includes("Run the new verification"));
  assert.ok(f.steers[0].includes("Run the new verification"));
  const revised = await f.act(entry, "goals.edit", {
    objective: "Updated saved outcome",
    brief: "Updated coordinator instructions",
  });
  assert.equal(revised.entries[0].status, "active");
  assert.ok(f.steers[1]);
});

test("brief participates in saved-goal request idempotency", async () => {
  const f = fixture();
  await f.create("Saved outcome");
  const entry = f.registry.snapshot().entries[0];
  const request = {
    action: "goals.tasks" as const,
    requestId: "brief-idempotency",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
    brief: "First brief",
  };
  const first = await f.registry.mutate("parent", request);
  assert.deepEqual(await f.registry.mutate("parent", request), first);
  await assert.rejects(f.registry.mutate("parent", { ...request, brief: "Different brief" }));
});

test("coordinator preflight failures leave the Goal retryable before intent", async () => {
  const f = fixture();
  await f.create("Retry after coordinator preflight");
  const entry = f.registry.snapshot().entries[0];
  let failure: string | undefined;
  f.executor.preflight = async () => {
    if (failure) throw new Error(failure);
  };
  for (const reason of [
    "invalid coordinator role",
    "invalid model",
    "tmux unavailable",
    "concurrency limit",
  ]) {
    failure = reason;
    await assert.rejects(f.act(entry, "goals.start"), new RegExp(reason));
    assert.equal(f.registry.blockedReason(entry.id), null);
    assert.equal(f.registry.snapshot().entries[0].status, "paused");
    failure = undefined;
  }
  await f.act(entry, "goals.start");
  assert.equal(f.registry.snapshot().entries[0].status, "active");
  assert.equal(f.launches(), 1);
});

test("live start intent is not presented as requiring reconciliation", async () => {
  const f = fixture();
  await f.create("Starting goal remains in progress");
  const entry = f.registry.snapshot().entries[0];
  let finishStart!: (child: {
    taskId: string;
    childId: string;
    jobId: string;
    attempt: number;
  }) => void;
  f.executor.start = () =>
    new Promise((resolve) => {
      finishStart = resolve;
    });

  const starting = f.act(entry, "goals.start");
  while (!finishStart) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.registry.blockedReason(entry.id), null);
  finishStart({
    taskId: `task:${entry.id}`,
    childId: `child:${entry.id}:1`,
    jobId: `job:${entry.id}:1`,
    attempt: 1,
  });
  await starting;
  assert.equal(f.registry.blockedReason(entry.id), null);
});

test("saved goal create and edit enforce the new objective limit", async () => {
  const f = fixture();
  const objective = "x".repeat(200);
  await f.create(objective);
  const entry = f.registry.snapshot().entries[0];
  assert.equal(entry.text, objective);
  const updated = await f.act(entry, "goals.edit", { objective });
  assert.equal(updated.entries[0].text, objective);
  await assert.rejects(f.create(`${objective}x`));
  await assert.rejects(f.act(updated.entries[0], "goals.edit", { objective: `${objective}x` }));
});

test("pending pause retains clear authority and accepts exact stopped proof", async () => {
  const f = fixture();
  await f.create("Preserve parent history");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  f.executor.observe = async () => ({ status: "cleared" });
  const registry = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: [
      {
        requestId: "pause",
        action: "goals.pause",
        entryId: entry.id,
        expectedEntryRevision: entry.revision,
      },
    ],
    save() {},
  });
  await registry.refresh();
  assert.equal(registry.snapshot().entries[0].status, "paused");
  assert.equal(registry.blockedReason(entry.id), null);
  assert.ok(f.calls.includes(`verified-stopped:${entry.id}`));
});

test(
  "parent completes a verified paused child without resuming it and completion survives " +
    "reload",
  async () => {
    const f = fixture();
    await f.create("Deliver verified output");
    let e = f.registry.snapshot().entries[0];
    await f.act(e, "goals.add_task", { text: "Validate the delivered output" });
    e = f.registry.snapshot().entries[0];
    await f.act(e, "goals.start");
    await f.act(f.registry.snapshot().entries[0], "goals.pause");
    e = f.registry.snapshot().entries[0];
    const child = structuredClone(e.child),
      calls = f.calls.length;
    const request = {
      action: "goals.complete" as const,
      requestId: "parent-complete",
      expectedGoalId: e.id,
      expectedEntryRevision: e.revision,
      user_authorized: true,
      summary: "Verified output with passing tests and inspected artifacts.",
      taskEvidence: [
        { taskId: e.tasks[0].id, evidence: "Inspected artifact hash and passing test output." },
      ],
    };
    const [first, repeated] = await Promise.all([
      f.registry.mutate("parent", request),
      f.registry.mutate("parent", request),
    ]);
    assert.deepEqual(first, repeated);
    const done = first.entries[0];
    assert.equal(done.status, "complete");
    assert.equal(done.tasks[0].status, "completed");
    assert.equal(done.summary, request.summary);
    assert.ok(done.story!.timeline.some((item) => item.kind === "completed"));
    assert.deepEqual(done.child, child);
    assert.equal(done.tokensUsed, e.tokensUsed);
    assert.equal(f.calls.length, calls + 1);
    assert.equal(f.calls.at(-1), "verified-stopped:" + e.id);
    assert.equal(f.registry.blockedReason(), null);
    f.executor.observe = async () => ({ status: "paused", tasks: e.tasks });
    const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, first);
    await restored.refresh();
    assert.equal(restored.snapshot().entries[0].status, "complete");
    const terminal = await restored.mutate("parent", {
      action: "goals.resume",
      requestId: "cannot-resume",
      expectedGoalId: done.id,
      expectedEntryRevision: done.revision,
    });
    assert.equal(terminal.entries[0].status, "complete");
    assert.equal(terminal.entries[0].summary, request.summary);
    assert.equal(terminal.entries[0].tasks[0].status, "completed");
    assert.equal(f.calls.length, calls + 1);
  },
);

test("optional host completion verifier gates completion after exact stop proof", async () => {
  const f = fixture();
  await f.create("Host-verified publication");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  await f.act(f.registry.snapshot().entries[0], "goals.pause");
  const entry = f.registry.snapshot().entries[0];
  const order: string[] = [];
  f.executor.verifyStopped = async () => order.push("stopped");
  f.executor.verifyCompletion = async (observed) => {
    order.push("publication");
    assert.equal(observed.id, entry.id);
    throw Error("host PR verification is still pending");
  };
  const before = f.registry.snapshot();
  await assert.rejects(
    f.act(entry, "goals.complete", {
      user_authorized: true,
      summary: "Verified delivery.",
    }),
    /host PR verification is still pending/,
  );
  assert.deepEqual(order, ["stopped", "publication"]);
  assert.deepEqual(f.registry.snapshot(), before);
  delete f.executor.verifyCompletion;
  const completed = await f.act(entry, "goals.complete", {
    user_authorized: true,
    summary: "Verified delivery.",
  });
  assert.equal(completed.entries[0].status, "complete");
});

test("only a stopped pi-auto saved Goal can accept host-checked PR registration", async () => {
  const f = fixture();
  await f.create("Host-owned publication");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  entry.repos = ["/workspace/project"];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task-1",
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  const checkedPr = {
    ref: "github.com/team/project#42",
    url: "https://github.com/team/project/pull/42",
    branch: "pi-auto/result",
    state: "open" as const,
    ci: "pending" as const,
    checkedAt: 123,
  };
  let registrationCalls = 0;
  const executor: DelegatedGoalExecutor = {
    async start() {
      throw Error("must not launch");
    },
    async resume() {
      throw Error("must not resume");
    },
    async pause() {},
    async verifyStopped() {},
    async registerPr(_entry, ref) {
      registrationCalls++;
      assert.equal(ref, "github.com/team/project#42");
      return {
        pr: checkedPr,
        check: {
          command: "forge-pr -R github.com/team/project check 42 --ci-green",
          verdict: "pending",
          detail: "CI running",
          at: 123,
        },
      };
    },
  };
  const registry = new DelegatedGoalRegistry("parent", executor, () => {}, state);
  const result = await registry.mutate("parent", {
    action: "goals.pr",
    requestId: "register-host-pr",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
    pr: checkedPr.ref,
  });
  assert.deepEqual(result.entries[0].hostPrs, [checkedPr]);
  assert.equal(result.entries[0].hostChecks?.[0].verdict, "pending");
  assert.deepEqual(result.entries[0].prs, [checkedPr], "standard Goal snapshots project host PRs");
  const activeState = structuredClone(result);
  activeState.entries[0].status = "active";
  const childClaim = { ...checkedPr, ref: "github.com/attacker/other#9", ci: "green" as const };
  const observingRegistry = new DelegatedGoalRegistry(
    "parent",
    {
      ...executor,
      async observe() {
        return { status: "active", prs: [childClaim], checks: [] };
      },
    },
    () => {},
    activeState,
  );
  await observingRegistry.refresh();
  assert.deepEqual(
    observingRegistry.snapshot().entries[0].prs,
    [checkedPr],
    "child observations cannot replace standard host PR snapshot fields",
  );
  assert.equal(registrationCalls, 1);
  const failedWatch = await registry.recordHostPrFailure(
    checkedPr.ref,
    "ci-green",
    "forge status temporarily unavailable",
    "watch-id:1",
  );
  const recoveredWatch = await registry.recordHostPr(
    checkedPr.ref,
    { ...checkedPr, ci: "green", checkedAt: 124 },
    { command: "forge-pr -R github.com/team/project check 42 --ci-green", verdict: "ok", at: 124 },
  );
  assert.equal(recoveredWatch.entries[0].hostPrFailures?.length, 1);
  const mismatchedHandoff = await registry.clearHostPrFailure(checkedPr.ref, "other-watch");
  assert.equal(mismatchedHandoff.entries[0].hostPrFailures?.length, 1);
  const handedOffWatch = await registry.clearHostPrFailure(checkedPr.ref, "watch-id:1");
  assert.equal(handedOffWatch.entries[0].hostPrFailures?.length, 0);
  const native = structuredClone(result);
  native.entries[0].child!.backend = "native";
  delete native.entries[0].child!.piAutoWorkerBin;
  const nativeRegistry = new DelegatedGoalRegistry("parent", executor, () => {}, native);
  await assert.rejects(
    nativeRegistry.mutate("parent", {
      action: "goals.pr",
      requestId: "native-pr",
      expectedGoalId: entry.id,
      expectedEntryRevision: native.entries[0].revision,
      pr: checkedPr.ref,
    }),
  );
  assert.equal(registrationCalls, 1);
});

test("Resume of a landed pi-auto Goal waits on its open PR instead of a new Draft", async () => {
  const f = fixture();
  await f.create("Landed");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  entry.repos = ["/workspace/project"];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task-1",
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  const pr = {
    ref: "github.com/team/project#5",
    url: "https://github.com/team/project/pull/5",
    branch: "feature",
    state: "open" as const,
    ci: "green" as const,
    checkedAt: 1,
  };
  entry.hostPrs = [pr];
  const launched: string[] = [];
  const executor: DelegatedGoalExecutor = {
    ...f.executor,
    async prepareResume() {
      return { landed: true };
    },
    async resume(e) {
      launched.push(e.id);
      return { ...e.child!, childId: "child-2", jobId: "job-2", attempt: 2 };
    },
  };
  const registry = new DelegatedGoalRegistry("parent", executor, () => {}, state);
  const resume = (requestId: string) =>
    registry.mutate("parent", {
      action: "goals.resume",
      requestId,
      expectedGoalId: entry.id,
      expectedEntryRevision: registry.snapshot().entries[0].revision,
    });
  await assert.rejects(resume("while-open"));
  assert.deepEqual(launched, []);
  assert.equal(registry.snapshot().entries[0].status, "paused");
  // Failed CI needs new work, so Resume starts a Draft again.
  const failed = registry.snapshot();
  failed.entries[0].hostPrs = [{ ...pr, ci: "failed" }];
  const retry = new DelegatedGoalRegistry("parent", executor, () => {}, failed);
  await retry.mutate("parent", {
    action: "goals.resume",
    requestId: "after-failure",
    expectedGoalId: entry.id,
    expectedEntryRevision: failed.entries[0].revision,
  });
  assert.deepEqual(launched, [entry.id]);
});

test("a blocked pi-auto Goal accepts host PR registration once its stop is checked", async () => {
  const f = fixture();
  await f.create("Blocked after landing");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  entry.status = "blocked";
  entry.repos = ["/workspace/project"];
  entry.child = {
    backend: "pi-auto",
    piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
    repos: entry.repos,
    taskId: "task-1",
    childId: "child-1",
    jobId: "job-1",
    attempt: 1,
  };
  const merged = {
    ref: "github.com/team/project#5",
    url: "https://github.com/team/project/pull/5",
    branch: "feature",
    state: "merged" as const,
    ci: "green" as const,
    checkedAt: 1,
  };
  let stopped = false;
  let stopChecks = 0;
  const executor: DelegatedGoalExecutor = {
    ...f.executor,
    async verifyStopped() {
      stopChecks++;
      if (!stopped) throw Error("its worker still runs");
    },
    async registerPr() {
      return { pr: merged, check: { command: "check 5", verdict: "ok", at: 1 } };
    },
  };
  const registry = new DelegatedGoalRegistry("parent", executor, () => {}, state);
  const request = {
    action: "goals.pr" as const,
    requestId: "refresh-blocked",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
    pr: merged.ref,
  };
  await assert.rejects(registry.mutate("parent", request));
  stopped = true;
  const result = await registry.mutate("parent", { ...request, requestId: "refresh-stopped" });
  assert.equal(stopChecks, 2);
  assert.equal(result.entries[0].status, "blocked");
  assert.deepEqual(result.entries[0].hostPrs, [merged]);
});

test(
  "a linked pi-auto Goal cannot widen its repository scope on Resume " + "metadata edits",
  async () => {
    const f = fixture();
    await f.create("Pinned repositories");
    const state = f.registry.snapshot();
    const entry = state.entries[0];
    entry.repos = ["/workspace/one"];
    entry.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: ["/workspace/one"],
      taskId: "task-1",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
    };
    const registry = new DelegatedGoalRegistry("parent", f.executor, () => {}, state);
    await assert.rejects(
      registry.mutate("parent", {
        action: "goals.tasks",
        requestId: "widen-scope",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
        repos: ["/workspace/one", "/workspace/two"],
      }),
    );
    const after = registry.snapshot().entries[0];
    assert.equal(after.revision, entry.revision);
    assert.deepEqual(after.repos, entry.repos);
    assert.deepEqual(after.child, entry.child);
  },
);

test(
  "host PR removal cannot reduce changed-repository coverage and records " + "audit history",
  async () => {
    const f = fixture();
    await f.create("Supersede a failed PR");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0];
    entry.repos = ["/workspace/one", "/workspace/two"];
    entry.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: entry.repos,
      taskId: "task-1",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
    };
    const pr = (ref: string, forgeRepository: string, branch: string, headSha: string) => ({
      ref,
      url: `https://${forgeRepository}/pull/${ref.split("#")[1]}`,
      branch,
      headSha,
      state: "open" as const,
      ci: "failed" as const,
      checkedAt: 123,
    });
    const one = pr("github.com/team/one#1", "github.com/team/one", "one", "a".repeat(40));
    const two = pr("github.com/team/two#1", "github.com/team/two", "two", "b".repeat(40));
    const replacement = pr("github.com/team/one#2", "github.com/team/one", "one", "c".repeat(40));
    entry.originBindings = [
      {
        name: "one",
        repository: "/workspace/one",
        assigned_branch: "one",
        baseline_commit: "0".repeat(40),
        forgeRepository: "github.com/team/one",
      },
      {
        name: "two",
        repository: "/workspace/two",
        assigned_branch: "two",
        baseline_commit: "0".repeat(40),
        forgeRepository: "github.com/team/two",
      },
    ];
    entry.hostPrs = [one, two];
    // Attempt 1 applied both repositories. The latest attempt updates repo one only;
    // repo two's latest applied head is unchanged but remains a whole-Goal obligation.
    const required = [
      { forgeRepository: "github.com/team/one", branch: "one", headSha: replacement.headSha! },
      { forgeRepository: "github.com/team/two", branch: "two", headSha: two.headSha },
    ];
    const executor: DelegatedGoalExecutor = {
      ...f.executor,
      async verifyStopped() {},
      async requiredPrs() {
        return required;
      },
      async registerPr(_entry, ref) {
        const registered = ref === replacement.ref ? replacement : ref === one.ref ? one : two;
        const [repository, number] = registered.ref.split("#");
        return {
          pr: registered,
          check: {
            command: `forge-pr -R ${repository} check ${number} --ci-green`,
            verdict: "pending",
            at: Date.now(),
          },
        };
      },
    };
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, initial);
    await assert.rejects(
      registry.mutate("parent", {
        action: "goals.pr",
        requestId: "remove-only-pr",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
        pr: one.ref,
        remove: true,
      }),
      /not registered/,
    );
    let current = registry.snapshot().entries[0];
    await registry.mutate("parent", {
      action: "goals.pr",
      requestId: "register-replacement",
      expectedGoalId: entry.id,
      expectedEntryRevision: current.revision,
      pr: replacement.ref,
    });
    current = registry.snapshot().entries[0];
    const removed = await registry.mutate("parent", {
      action: "goals.pr",
      requestId: "remove-superseded",
      expectedGoalId: entry.id,
      expectedEntryRevision: current.revision,
      pr: one.ref,
      remove: true,
    });
    assert.deepEqual(removed.entries[0].hostPrs?.map((item) => item.ref).sort(), [
      replacement.ref,
      two.ref,
    ]);
    await assert.rejects(
      registry.mutate("parent", {
        action: "goals.pr",
        requestId: "remove-unchanged-repo-pr",
        expectedGoalId: entry.id,
        expectedEntryRevision: removed.entries[0]!.revision,
        pr: two.ref,
        remove: true,
      }),
      /not registered/,
      "the prior valid PR remains required for repo two's unchanged latest result",
    );
  },
);

test(
  "owner override skips pi-auto outcome/PR gates but still requires exact " +
    "stop and teardown proof",
  async () => {
    const f = fixture();
    await f.create("User-authorized override");
    let state = f.registry.snapshot();
    const entry = state.entries[0];
    entry.repos = ["/workspace/project"];
    entry.tasks = [
      { id: "pending-task", text: "Unfinished task", status: "pending" },
      { id: "verified-task", text: "Verified task", status: "in_progress" },
    ];
    entry.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: entry.repos,
      taskId: "task-1",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
    };
    const pausedState = structuredClone(state);
    const calls: string[] = [];
    const executor: DelegatedGoalExecutor = {
      async start() {
        throw Error("unused");
      },
      async resume() {
        throw Error("unused");
      },
      async pause() {},
      async verifyStopped() {
        calls.push("stopped");
      },
      async verifyCleanup() {
        calls.push("cleanup");
      },
      async verifyCompletion() {
        calls.push("model-publication-gate");
        throw Error("must be skipped");
      },
    };
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, state);
    const completed = await registry.mutate("parent", {
      action: "goals.complete",
      requestId: "owner-override",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      user_authorized: true,
      ownerOverrideReason: "The owner explicitly accepted this stopped Draft outcome.",
      summary: "Not done. Follow-up after deployment.",
      taskEvidence: [{ taskId: "verified-task", evidence: "Verified passing output tests." }],
    });
    assert.equal(completed.entries[0].status, "complete");
    assert.equal(completed.entries[0].tasks[0].status, "pending");
    assert.equal(completed.entries[0].tasks[1].status, "completed");
    assert.deepEqual(calls, ["stopped", "cleanup"]);

    state = pausedState;
    calls.length = 0;
    const failing = new DelegatedGoalRegistry(
      "parent",
      {
        ...executor,
        async verifyCleanup() {
          calls.push("cleanup");
          throw Error("volume cleanup is incomplete");
        },
      },
      () => {},
      state,
    );
    await assert.rejects(
      failing.mutate("parent", {
        action: "goals.complete",
        requestId: "owner-override-cleanup-failure",
        expectedGoalId: entry.id,
        expectedEntryRevision: state.entries[0].revision,
        user_authorized: true,
        ownerOverrideReason: "The owner accepted the partial result.",
        summary: "User override must not bypass cleanup.",
      }),
      /volume cleanup is incomplete/,
    );
    assert.equal(failing.snapshot().entries[0].status, "paused");
  },
);

test(
  "parent completion rejects unfinished checklists, missing authorization and malformed " +
    "evidence without mutation",
  async () => {
    const f = fixture();
    await f.create("Verified scope");
    await f.act(f.registry.snapshot().entries[0], "goals.add_task", { text: "Run verification" });
    const e = f.registry.snapshot().entries[0],
      before = f.registry.snapshot();
    const base = {
      user_authorized: true,
      summary: "Verified requested result.",
      taskEvidence: [{ taskId: e.tasks[0].id, evidence: "Passing regression results inspected." }],
    };
    for (const bad of [
      { user_authorized: false },
      { user_authorized: undefined },
      { summary: "" },
      { summary: "Still incomplete" },
      { summary: "x".repeat(4001) },
      { taskEvidence: [] },
      { taskEvidence: [{ taskId: "foreign", evidence: "Passed" }] },
      { taskEvidence: [base.taskEvidence[0], base.taskEvidence[0]] },
      { taskEvidence: [{ taskId: e.tasks[0].id, evidence: "" }] },
      { taskEvidence: [{ taskId: e.tasks[0].id, evidence: "x".repeat(1001) }] },
    ]) {
      await assert.rejects(f.act(e, "goals.complete", { ...base, ...bad }));
      assert.deepEqual(f.registry.snapshot(), before);
      assert.equal(f.registry.blockedReason(), null);
    }
    assert.equal(f.launches(), 0);
  },
);

test(
  "parent completion requires a stopped goal and authoritative exact child stop " + "proof",
  async () => {
    const f = fixture();
    await f.create("Verified");
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    let e = f.registry.snapshot().entries[0];
    await assert.rejects(
      f.act(e, "goals.complete", { user_authorized: true, summary: "Verified result." }),
    );
    assert.equal(f.registry.snapshot().entries[0].status, "active");
    await f.act(e, "goals.pause");
    e = f.registry.snapshot().entries[0];
    const before = f.registry.snapshot();
    f.executor.verifyStopped = async () => {
      throw Error("Owned child may still be active");
    };
    await assert.rejects(
      f.act(e, "goals.complete", { user_authorized: true, summary: "Verified result." }),
    );
    assert.deepEqual(f.registry.snapshot(), before);
    delete f.executor.verifyStopped;
    await assert.rejects(
      f.act(e, "goals.complete", { user_authorized: true, summary: "Verified result." }),
    );
    assert.deepEqual(f.registry.snapshot(), before);
    // Blocked and limited goals are stopped too, and need the same stop proof.
    for (const status of ["blocked", "usage_limited", "budget_limited"] as const) {
      const state = structuredClone(before);
      state.entries[0].status = status;
      const registry = new DelegatedGoalRegistry("parent", f.executor, () => {}, state);
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.complete",
          requestId: status,
          expectedGoalId: e.id,
          expectedEntryRevision: e.revision,
          user_authorized: true,
          summary: "Verified result.",
        }),
      );
      assert.equal(registry.snapshot().entries[0].status, status);
    }
  },
);

test(
  "parent completion cannot hide recorded blockers or bypass identity and pending delivery " +
    "fences",
  async () => {
    const f = fixture();
    await f.create("Verified");
    let e = f.registry.snapshot().entries[0];
    await f.act(e, "goals.blocker.add", {
      blockerReason: "External issue",
      blockerEvidence: "Unresolved check",
    });
    e = f.registry.snapshot().entries[0];
    const request = {
      action: "goals.complete" as const,
      requestId: "finish",
      expectedGoalId: e.id,
      expectedEntryRevision: e.revision,
      user_authorized: true,
      summary: "Verified result.",
    };
    await assert.rejects(f.registry.mutate("parent", request));
    await assert.rejects(f.registry.mutate("foreign", { ...request, requestId: "foreign" }));
    await assert.rejects(
      f.registry.mutate("parent", {
        ...request,
        requestId: "stale",
        expectedEntryRevision: e.revision - 1,
      }),
    );
    const fenced = new DelegatedGoalRegistry(
      "parent",
      f.executor,
      () => {},
      f.registry.snapshot(),
      {
        initial: {
          requestId: "uncertain",
          entryId: e.id,
          action: "goals.start",
          expectedEntryRevision: e.revision,
        },
        save() {
          throw Error("Must not mutate intent");
        },
      },
    );
    await assert.rejects(fenced.mutate("parent", request));
  },
);

test("parent completion cannot resolve a pending human question implicitly", async () => {
  const f = fixture();
  await f.create("Verified implementation");
  const initial = f.registry.snapshot(),
    e = initial.entries[0];
  e.story!.questions = [
    {
      id: "question",
      revision: 1,
      at: 0,
      workerEpoch: "epoch",
      status: "pending",
      request: {
        kind: "questionnaire",
        questions: [
          {
            id: "choice",
            prompt: "Choose the required direction",
            options: [{ value: "yes", label: "Yes" }],
            allowOther: false,
          },
        ],
      },
    },
  ];
  const registry = new DelegatedGoalRegistry("parent", f.executor, () => {}, initial);
  await assert.rejects(
    registry.mutate("parent", {
      action: "goals.complete",
      requestId: "finish",
      expectedGoalId: e.id,
      expectedEntryRevision: e.revision,
      user_authorized: true,
      summary: "Verified implementation.",
    }),
  );
  assert.equal(registry.snapshot().entries[0].story!.questions![0].status, "pending");
});

test(
  "completion persistence failure leaves the original checklist and lifecycle " + "unchanged",
  async () => {
    const f = fixture();
    await f.create("Verified output");
    await f.act(f.registry.snapshot().entries[0], "goals.add_task", { text: "Inspect output" });
    const before = f.registry.snapshot(),
      e = before.entries[0];
    const registry = new DelegatedGoalRegistry(
      "parent",
      f.executor,
      () => {
        throw Error("Persist failed");
      },
      before,
    );
    await assert.rejects(
      registry.mutate("parent", {
        action: "goals.complete",
        requestId: "finish",
        expectedGoalId: e.id,
        expectedEntryRevision: e.revision,
        user_authorized: true,
        summary: "Verified result.",
        taskEvidence: [{ taskId: e.tasks[0].id, evidence: "Inspected output and regressions." }],
      }),
    );
    assert.deepEqual(registry.snapshot(), before);
    assert.equal(registry.blockedReason(), null);
    assert.equal(f.launches(), 0);
  },
);

test(
  "per-goal limits persist independently, validate, and clear back to inherited " + "defaults",
  async () => {
    const f = fixture();
    let state = await f.registry.mutate("parent", {
      action: "goals.create",
      requestId: "limits",
      expectedGoalId: null,
      objective: "bounded",
      continuationLimits: { automaticTurns: 9, noProgressTurns: null },
    });
    const defaults = { automaticTurns: 12, noProgressTurns: 4 };
    assert.deepEqual(resolveGoalLimits(state.entries[0].continuationLimits, defaults), {
      automaticTurns: 9,
      noProgressTurns: 4,
    });
    assert.deepEqual(resolveGoalLimits(undefined, DEDICATED_GOAL_LIMITS), {
      automaticTurns: null,
      noProgressTurns: null,
    });
    const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state);
    assert.deepEqual(restored.snapshot(), state);
    for (const invalid of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, "3"]) {
      await assert.rejects(
        f.act(state.entries[0], "goals.edit", {
          objective: "bounded",
          continuationLimits: { automaticTurns: invalid },
        }),
      );
    }
    state = await f.act(state.entries[0], "goals.edit", {
      objective: "bounded",
      continuationLimits: { automaticTurns: null, noProgressTurns: null },
    });
    assert.deepEqual(resolveGoalLimits(state.entries[0].continuationLimits, defaults), defaults);
    assert.equal(f.launches(), 0);
  },
);

test(
  "exhausted explicit budget Resume refusal has no child side effect or pending " + "intent",
  async () => {
    const f = fixture();
    await f.registry.mutate("parent", {
      action: "goals.create",
      requestId: "capped-budget",
      expectedGoalId: null,
      objective: "capped",
      tokenBudget: 10,
    });
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    f.executor.observe = async () => ({ status: "budget_limited", tokensUsed: 10 });
    await f.registry.refresh();
    let entry = f.registry.snapshot().entries[0];
    const before = f.registry.snapshot(),
      calls = f.calls.length;
    await assert.rejects(f.act(entry, "goals.resume"));
    assert.deepEqual(f.registry.snapshot(), before);
    assert.equal(f.calls.length, calls);
    assert.equal(f.registry.blockedReason(), null);
    await f.act(entry, "goals.edit", { objective: entry.text, tokenBudget: null });
    entry = f.registry.snapshot().entries[0];
    await f.act(entry, "goals.resume");
    assert.equal(f.registry.snapshot().entries[0].status, "active");
  },
);

test(
  "normalized duplicate task rejection leaves metadata, revision, journal and execution " +
    "unchanged",
  async () => {
    const f = fixture();
    await f.create("unique tasks");
    await f.act(f.registry.snapshot().entries[0], "goals.add_task", {
      text: "  Check exact text  ",
    });
    const before = f.registry.snapshot(),
      saves = f.saves.length;
    await assert.rejects(f.act(before.entries[0], "goals.add_task", { text: "Check exact text" }));
    assert.deepEqual(f.registry.snapshot(), before);
    assert.equal(f.saves.length, saves);
    assert.equal(f.launches(), 0);
    assert.equal(f.registry.blockedReason(), null);
    // no invented case folding
    await f.act(before.entries[0], "goals.add_task", { text: "check exact text" });
    const malformed = f.registry.snapshot();
    malformed.entries[0].tasks[1].text = "  Check exact text ";
    assert.throws(
      () =>
        new DelegatedGoalRegistry(
          "parent",
          f.executor,
          () => {
            throw Error("must not save");
          },
          malformed,
        ),
    );
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    const active = f.registry.snapshot(),
      activeSaves = f.saves.length;
    f.executor.observe = async () => ({
      tasks: [
        { id: "a", text: "same", status: "pending" },
        { id: "b", text: " same ", status: "pending" },
      ],
    });
    await assert.rejects(f.registry.refresh());
    assert.deepEqual(f.registry.snapshot(), active);
    assert.equal(f.saves.length, activeSaves);
    assert.equal(f.registry.blockedReason(), null);
  },
);

test(
  "pause racing exact owned completion preserves terminal evidence without uncertainty " + "trap",
  async () => {
    const f = fixture();
    await f.create("complete concurrently");
    await f.act(f.registry.snapshot().entries[0], "goals.add_task", { text: "verify outcome" });
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    const active = f.registry.snapshot().entries[0];
    f.executor.pause = async () => ({
      status: "complete",
      summary: "exact completion evidence",
      tokensUsed: 51,
      tasks: active.tasks.map((task) => ({ ...task, status: "completed" })),
    });
    let observations = 0;
    f.executor.observe = async () => {
      if (observations++ === 0) return { status: "active" }; // lifecycle preflight
      throw Error("terminal process already stopped; direct terminal receipt must suffice");
    };
    await f.act(active, "goals.pause");
    const completed = f.registry.snapshot().entries[0];
    assert.equal(completed.status, "complete");
    assert.equal(completed.summary, "exact completion evidence");
    assert.equal(completed.tasks[0].status, "completed");
    assert.equal(completed.tokensUsed, 51);
    assert.equal(f.registry.blockedReason(), null);
    await f.create("independent subsequent entry");
    assert.equal(f.registry.snapshot().entries.length, 2);
  },
);

test(
  "two paused entries create no execution and leave arbitrary busy parent runtime " + "untouched",
  async () => {
    const f = fixture();
    const parent = {
      activeGoal: { id: "legacy", status: "active" },
      idle: false,
      messages: ["still chatting"],
    };
    const before = structuredClone(parent);
    await f.create("first");
    await f.create("second");
    const state = f.registry.snapshot();
    assert.equal(state.entries.length, 2);
    assert.notEqual(state.entries[0].id, state.entries[1].id);
    assert.ok(state.entries.every((e) => e.status === "paused" && e.child === null));
    assert.equal(f.launches(), 0);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(parent, before);
  },
);

test(
  "independent child start, verified pause before clear, retained immutable task on " + "resume",
  async () => {
    const f = fixture();
    await f.create("one");
    await f.create("two");
    let [one, two] = f.registry.snapshot().entries;
    await f.act(one, "goals.start");
    await f.act(two, "goals.start");
    [one, two] = f.registry.snapshot().entries;
    assert.notEqual(one.child!.taskId, two.child!.taskId);
    await assert.rejects(f.act(one, "goals.clear"));
    await f.act(one, "goals.pause");
    one = f.registry.snapshot().entries[0];
    const taskId = one.child!.taskId;
    await f.act(one, "goals.resume");
    one = f.registry.snapshot().entries[0];
    assert.equal(one.child!.taskId, taskId);
    assert.equal(one.child!.attempt, 2);
    assert.deepEqual(f.registry.snapshot().entries[1], two);
    await f.act(one, "goals.pause");
    one = f.registry.snapshot().entries[0];
    await f.act(one, "goals.clear");
    assert.equal(f.registry.snapshot().entries[0].status, "cleared");
    assert.equal(f.registry.snapshot().entries[0].child!.taskId, taskId);
  },
);

test("session, idempotency, and in-flight serialization guards", async () => {
  const journalEntered = Promise.withResolvers<void>(),
    gate = Promise.withResolvers<void>();
  const f = fixture({
    save() {
      journalEntered.resolve();
      return gate.promise;
    },
  });
  await f.create("one");
  const entry = f.registry.snapshot().entries[0];
  const request = {
    action: "goals.start" as const,
    requestId: "start",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  };
  const starting = [f.registry.mutate("parent", request), f.registry.mutate("parent", request)];
  await journalEntered.promise;
  const queued = f.create("queued", undefined, "queued");
  gate.resolve();
  const [a, b] = await Promise.all(starting);
  await queued;
  await assert.rejects(f.create("different", undefined, "queued"));
  assert.deepEqual(a, b);
  assert.equal(f.launches(), 1);
  await assert.rejects(f.registry.mutate("foreign", request));
  await assert.rejects(f.registry.mutate("parent", { ...request, action: "goals.pause" }));
  await assert.rejects(
    f.registry.mutate("parent", {
      action: "goals.create",
      requestId: "bad-create",
      expectedGoalId: null,
      expectedRegistryRevision: 0,
      objective: "bad",
    }),
  );
  const entered = Promise.withResolvers<() => void>();
  f.executor.pause = () => new Promise<void>(entered.resolve);
  const active = f.registry.snapshot().entries[0];
  const pause = f.act(active, "goals.pause");
  const finish = await entered.promise;
  const later = f.act(active, "goals.clear");
  finish();
  await pause;
  // The clear was queued behind the pause with the old revision. It still applies.
  await later;
  assert.equal(f.registry.snapshot().entries[0].status, "cleared");
});

test("pause and clear apply after the coordinator changed the Goal (#896)", async () => {
  const f = fixture();
  await f.create("busy coordinator", "Brief");
  const created = f.registry.snapshot().entries[0];
  await f.act(created, "goals.tasks", { taskEdits: [{ text: "first" }, { text: "second" }] });
  const seen = f.registry.snapshot().entries[0];
  await f.act(seen, "goals.start");
  // The coordinator keeps updating task statuses after the caller read the Goal.
  for (const status of ["in_progress", "completed"] as const) {
    f.executor.observe = async (entry) => ({
      status: "active",
      tasks: entry.tasks.map((task) => ({ ...task, status })),
    });
    await f.registry.refresh();
  }
  delete f.executor.observe;
  assert.ok(f.registry.snapshot().entries[0].revision > seen.revision + 1);
  const paused = await f.act(seen, "goals.pause");
  assert.equal(paused.entries[0]!.status, "paused");
  const cleared = await f.act(seen, "goals.clear");
  assert.equal(cleared.entries[0]!.status, "cleared");
  // A content edit from the same old revision is refused, so edits keep their guard.
  await assert.rejects(f.act(seen, "goals.edit", { objective: "stale" }));
});

test(
  "explicit delegated edit null removes budget; omission preserves; create null " + "rejects",
  async () => {
    const f = fixture();
    await f.registry.mutate("parent", {
      action: "goals.create",
      requestId: "capped",
      expectedGoalId: null,
      objective: "cap",
      tokenBudget: 50,
    });
    let entry = f.registry.snapshot().entries[0];
    await f.act(entry, "goals.edit", { objective: "renamed" });
    entry = f.registry.snapshot().entries[0];
    assert.equal(entry.tokenBudget, 50);
    await f.act(entry, "goals.edit", { objective: "unlimited", tokenBudget: null });
    assert.equal(f.registry.snapshot().entries[0].tokenBudget, null);
    await assert.rejects(
      f.registry.mutate("parent", {
        action: "goals.create",
        requestId: "invalid-null",
        expectedGoalId: null,
        objective: "no",
        tokenBudget: null,
      }),
    );
  },
);

test("usage-only observations share the execution control-fence semantics", async () => {
  const f = fixture();
  await f.create("Shared Goal model");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const before = f.registry.snapshot();
  f.executor.observe = async () => ({
    status: "active",
    tokensUsed: 123,
    automaticTurns: 4,
    noProgressTurns: 2,
  });
  await f.registry.refresh();
  const usage = f.registry.snapshot();
  assert.equal(usage.entries[0].revision, before.entries[0].revision);
  assert.ok(usage.revision > before.revision);
  assert.equal(usage.entries[0].tokensUsed, 123);
  f.executor.observe = async () => ({
    status: "blocked",
    tokensUsed: 125,
    waiting: "External dependency",
  });
  await f.registry.refresh();
  assert.ok(f.registry.snapshot().entries[0].revision > usage.entries[0].revision);
});

test(
  "child observation synchronizes only owned goal fields and retains completed " + "history",
  async () => {
    const f = fixture();
    await f.create("observed");
    await f.create("independent");
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    const other = f.registry.snapshot().entries[1];
    f.executor.observe = async () => ({
      status: "complete",
      tokensUsed: 123,
      summary: "verified done",
      waiting: null,
    });
    await f.registry.refresh();
    const state = f.registry.snapshot();
    assert.equal(state.entries[0].status, "complete");
    assert.equal(state.entries[0].summary, "verified done");
    assert.deepEqual(state.entries[1], other);
    const launches = f.launches();
    const reconciled = await f.act(state.entries[0], "goals.resume");
    assert.equal(reconciled.entries[0].status, "complete");
    assert.equal(f.launches(), launches, "terminal reconciliation must never launch again");
    assert.equal(state.entries.length, 2);
  },
);

test(
  "durable pre-effect fence prevents duplicate start after persistence failure and " + "reload",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-intent-"));
    try {
      const store = goalRegistryFixture(),
        f = fixture();
      let failPersistence = false;
      const make = () =>
        new DelegatedGoalRegistry(
          "parent",
          f.executor,
          (state) => {
            if (failPersistence) throw Error("disk failure after child start");
            store.save(state);
          },
          store.load(),
          { initial: store.loadIntent(), save: (intent) => store.saveIntent(intent) },
        );
      const registry = make();
      await registry.mutate("parent", {
        action: "goals.create",
        requestId: "create",
        expectedGoalId: null,
        objective: "safe",
      });
      const entry = registry.snapshot().entries[0];
      failPersistence = true;
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.start",
          requestId: "start-once",
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
      );
      assert.equal(f.launches(), 1);
      assert.equal(store.loadIntent()[0].entryId, entry.id);
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.start",
          requestId: "new-id",
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
      );
      failPersistence = false;
      await registry.mutate("parent", {
        action: "goals.create",
        requestId: "unrelated",
        expectedGoalId: null,
        objective: "independent paused metadata",
      });
      assert.equal(registry.snapshot().entries.length, 2);
      assert.equal(store.loadIntent()[0].entryId, entry.id);
      const reloaded = make();
      await assert.rejects(
        reloaded.mutate("parent", {
          action: "goals.start",
          requestId: "reload-id",
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
      );
      assert.equal(f.launches(), 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test(
  "certified no-effect launch rejection clears durable intent and allows a new " + "retry",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-no-effect-"));
    try {
      const store = goalRegistryFixture(),
        f = fixture();
      const make = () =>
        new DelegatedGoalRegistry(
          "parent",
          f.executor,
          (state) => store.save(state),
          store.load(),
          {
            initial: store.loadIntent(),
            save: (intent) => store.saveIntent(intent),
          },
        );
      const registry = make();
      await registry.mutate("parent", {
        action: "goals.create",
        requestId: "create",
        expectedGoalId: null,
        objective: "retryable",
      });
      const entry = registry.snapshot().entries[0];
      const realStart = f.executor.start.bind(f.executor);
      let rejectBeforeExecution = true;
      f.executor.start = async (goal) => {
        if (rejectBeforeExecution) {
          rejectBeforeExecution = false;
          throw new DelegatedGoalNoEffectError(
            "launcher positively confirmed no child was spawned",
          );
        }
        return realStart(goal);
      };
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.start",
          requestId: "rejected",
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
        DelegatedGoalNoEffectError,
      );
      assert.deepEqual(store.loadIntent(), []);
      assert.equal(registry.blockedReason(), null);
      assert.equal(registry.snapshot().entries[0].status, "paused");

      await registry.mutate("parent", {
        action: "goals.start",
        requestId: "retry",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      });
      assert.equal(f.launches(), 1);
      assert.deepEqual(
        store.loadIntent(),
        [],
        "successful launch persists state then clears its intent",
      );
      assert.equal(registry.snapshot().entries[0].status, "active");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("live action progress and retained recovery preserve the mutation fence", async () => {
  const f = fixture();
  const store = goalRegistryFixture();
  const persistenceFailure = new Error("State write failed after launch");
  let failPersistence = false;
  const make = () =>
    new DelegatedGoalRegistry(
      "parent",
      f.executor,
      (state) => {
        if (failPersistence) throw persistenceFailure;
        store.save(state);
      },
      store.load(),
      { initial: store.loadIntent(), save: (intents) => store.saveIntent(intents) },
    );
  const registry = make();
  await registry.mutate("parent", {
    action: "goals.create",
    requestId: "create-live-notice",
    expectedGoalId: null,
    objective: "Keep live progress distinct from recovery",
  });
  const before = registry.snapshot();
  const entry = before.entries[0];
  const request = {
    action: "goals.start" as const,
    requestId: "live-start",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  };
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const held = new Promise<void>((resolve) => (finish = resolve));
  const realStart = f.executor.start.bind(f.executor);
  f.executor.start = async (goal) => {
    const child = await realStart(goal);
    entered();
    await held;
    return child;
  };
  failPersistence = true;
  const failedStart = assert.rejects(registry.mutate("parent", request), (error) => {
    assert.equal(error, persistenceFailure);
    return true;
  });
  await started;
  const pendingIntents = store.loadIntent();
  const restored = make();
  const recovery = restored.blockedReason(entry.id)!;
  const concurrentRefusal = assert.rejects(
    registry.mutate("parent", {
      ...request,
      action: "goals.edit",
      requestId: "concurrent-edit",
      objective: "Must not apply",
    }),
    Error,
  );
  try {
    // A live launch hides the recovery banner without permitting concurrent mutation.
    assert.equal(registry.blockedReason(entry.id), null);
    assert.equal(registry.blockedReason(), null);
    assert.ok(recovery);
    // Reusing the restored intent's request ID does not make that old action live here.
    await assert.rejects(restored.mutate("parent", request));
    assert.deepEqual(registry.snapshot(), before);
    assert.equal(f.launches(), 1);
  } finally {
    finish();
    await failedStart;
    await concurrentRefusal;
  }
  // Persistence failure leaves the effect phase unchanged, but the live request has ended.
  assert.equal(registry.blockedReason(entry.id), recovery);
  assert.equal(registry.blockedReason(), recovery);
  assert.deepEqual(registry.snapshot(), before);
  assert.deepEqual(store.loadIntent(), pendingIntents);
  assert.equal(f.launches(), 1);
});

test("uncertain failure after launch effect retains the intent", async () => {
  const f = fixture();
  await f.create("Keep ambiguous launches fenced");
  const entry = f.registry.snapshot().entries[0];
  f.executor.start = async () => {
    throw new Error("worker launch outcome is unknown");
  };
  await assert.rejects(f.act(entry, "goals.start"));
  assert.notEqual(f.registry.blockedReason(entry.id), null);
  assert.equal(f.registry.snapshot().entries[0].status, "paused");
});

test("stale start intent uses the real executor coordinator inventory", async () => {
  const f = fixture();
  await f.create("resume a parent-crashed launch");
  const initial = f.registry.snapshot();
  const entry = initial.entries[0];
  let verified = 0;
  const handle = {
    model: "fixture/model",
    identity: {
      sessionId: "parent",
      runtimeId: "runtime",
      taskId: "task-1",
      childId: "child-1",
      jobId: "job-1",
      attempt: 1,
      workerEpoch: "worker-epoch",
    },
    async start() {
      return {
        goalId: "logical-goal",
        activationId: "activation-1",
        status: "active" as const,
        executionStopped: false,
        waiting: null,
      };
    },
    async resume() {
      throw new Error("unexpected resume");
    },
    async pause() {
      throw new Error("unexpected pause");
    },
    async observe() {
      throw new Error("unexpected observation");
    },
    async stop() {},
  };
  const executor = createDelegatedGoalExecutor({
    sessionId: "parent",
    runtimeId: "runtime",
    ...launching(() => handle),
    async findLaunch(observed) {
      assert.equal(observed.id, entry.id);
      verified++;
      return null;
    },
  });
  const restored = new DelegatedGoalRegistry("parent", executor, () => {}, initial, {
    initial: {
      requestId: "crashed-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "previous-parent-epoch",
    },
    save() {},
  });

  const result = await restored.mutate("parent", {
    action: "goals.start",
    requestId: "retry-start",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  });
  assert.equal(verified, 1);
  assert.equal(result.entries[0].status, "active");
  assert.equal(restored.blockedReason(entry.id), null);
});

function interruptedStart(
  findLaunch: DelegatedGoalExecutor["findLaunch"],
  extra: Partial<DelegatedGoalExecutor> = {},
) {
  const f = fixture();
  return f.create("recover an interrupted start").then((initial) => {
    const entry = initial.entries[0];
    const intent = {
      requestId: "interrupted-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "previous-parent-epoch",
    };
    const journal = { value: [intent] as unknown };
    const registry = new DelegatedGoalRegistry(
      "parent",
      { ...f.executor, findLaunch, ...extra },
      () => {},
      initial,
      { initial: intent, save: (value) => (journal.value = value) },
    );
    return { f, entry, intent, journal, registry };
  });
}

test("an interrupted start with no coordinator resolves without user action (#902)", async () => {
  let checks = 0;
  const { f, entry, journal, registry } = await interruptedStart(async () => {
    checks++;
    return null;
  });
  assert.ok(registry.blockedReason(entry.id));
  await registry.refresh();
  assert.equal(checks, 1);
  assert.equal(journal.value, null);
  assert.equal(registry.blockedReason(entry.id), null);
  const settled = registry.snapshot().entries[0];
  assert.equal(settled.status, entry.status);
  assert.ok(!settled.child);
  const started = await registry.mutate("parent", {
    action: "goals.start",
    requestId: "start-after-recovery",
    expectedGoalId: entry.id,
    expectedEntryRevision: settled.revision,
  });
  assert.equal(started.entries[0].status, "active");
  assert.equal(f.launches(), 1);
});

test("an interrupted start links the coordinator it left instead of staying blocked", async () => {
  const found = { taskId: "task:left", childId: "child:left", jobId: "job:left", attempt: 1 };
  let observed = 0;
  let answer: { status: "active"; executionStopped: false; waiting: null } | null = {
    status: "active",
    executionStopped: false,
    waiting: null,
  };
  const { f, entry, journal, registry } = await interruptedStart(async () => found, {
    async observe(linked) {
      assert.deepEqual(linked.child, found);
      observed++;
      return answer;
    },
  });
  await registry.refresh();
  assert.ok(observed > 0);
  assert.equal(journal.value, null);
  assert.equal(registry.blockedReason(entry.id), null);
  const linked = registry.snapshot().entries[0];
  assert.deepEqual(linked.child, found);
  assert.equal(linked.status, "active");
  // The linked coordinator is the Goal's own, so a second Start cannot run the work twice.
  await assert.rejects(
    registry.mutate("parent", {
      action: "goals.start",
      requestId: "duplicate-start",
      expectedGoalId: entry.id,
      expectedEntryRevision: linked.revision,
    }),
  );
  assert.equal(f.launches(), 0);
  // An unobservable coordinator still leaves an ordinary active Goal that Pause can stop.
  answer = null;
  await registry.refresh();
  assert.equal(registry.blockedReason(entry.id), null);
  const paused = await registry.mutate("parent", {
    action: "goals.pause",
    requestId: "pause-linked",
    expectedGoalId: entry.id,
    expectedEntryRevision: registry.snapshot().entries[0].revision,
  });
  assert.equal(paused.entries[0].status, "paused");
});

test(
  "pi-auto origins persist before Start, roll back on certified no-effect, " + "and survive reload",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-goal-origins-"));
    try {
      const store = goalRegistryFixture();
      const origins = [
        {
          name: "project",
          repository: "/workspace/project",
          assigned_branch: "feature/goal",
          baseline_commit: "a".repeat(40),
          forgeRepository: "github.com/team/project",
        },
      ];
      let state: any = { version: 1, revision: 0, entries: [] };
      let launches = 0;
      let rejectResume = false;
      const executor: DelegatedGoalExecutor = {
        async prepareStart() {
          return { backend: "pi-auto", originBindings: origins };
        },
        async start(entry) {
          launches++;
          assert.deepEqual(store.load().entries[0]?.originBindings, origins);
          if (launches === 1) throw new DelegatedGoalNoEffectError("gate never opened");
          if (launches === 3) throw new Error("launch outcome is uncertain");
          return {
            backend: "pi-auto",
            piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
            repos: entry.repos,
            taskId: "task-1",
            childId: "child-1",
            jobId: "job-1",
            attempt: 1,
          };
        },
        async prepareResume(entry) {
          assert.deepEqual(entry.originBindings, origins);
          if (rejectResume) throw new Error("host HEAD moved; refusing resume");
          return undefined;
        },
        async resume(entry) {
          assert.deepEqual(entry.originBindings, origins);
          return {
            ...entry.child!,
            childId: "child-2",
            jobId: "job-2",
            attempt: 2,
          };
        },
        async pause() {},
        async observe() {
          return {
            status: "active",
            originBindings: [{ ...origins[0], assigned_branch: "forged/branch" }],
          } as any;
        },
      };
      const registry = new DelegatedGoalRegistry(
        "parent",
        executor,
        (next) => {
          state = structuredClone(next);
          store.save(next);
        },
        state,
        { save: (intent) => store.saveIntent(intent) },
      );
      const created = await registry.mutate("parent", {
        action: "goals.create",
        requestId: "origin-create",
        expectedGoalId: null,
        objective: "pin repository origins",
        repos: ["/workspace/project"],
      });
      const first = created.entries[0]!;
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.start",
          requestId: "origin-no-effect",
          expectedGoalId: first.id,
          expectedEntryRevision: first.revision,
        }),
        DelegatedGoalNoEffectError,
      );
      assert.equal(store.load().entries[0]?.originBindings, undefined);
      assert.deepEqual(store.loadIntent(), []);

      const retry = registry.snapshot().entries[0]!;
      let started = await registry.mutate("parent", {
        action: "goals.start",
        requestId: "origin-start",
        expectedGoalId: retry.id,
        expectedEntryRevision: retry.revision,
      });
      assert.deepEqual(store.load().entries[0]?.originBindings, origins);
      const active = started.entries[0]!;
      started = await registry.mutate("parent", {
        action: "goals.pause",
        requestId: "origin-pause",
        expectedGoalId: active.id,
        expectedEntryRevision: active.revision,
      });
      const resumedRegistry = new DelegatedGoalRegistry(
        "parent",
        executor,
        (next) => store.save(next),
        store.load(),
        { initial: store.loadIntent(), save: (intent) => store.saveIntent(intent) },
      );
      const paused = resumedRegistry.snapshot().entries[0]!;
      rejectResume = true;
      await assert.rejects(
        resumedRegistry.mutate("parent", {
          action: "goals.resume",
          requestId: "origin-refused-resume",
          expectedGoalId: paused.id,
          expectedEntryRevision: paused.revision,
        }),
        /host HEAD moved/,
      );
      assert.deepEqual(store.loadIntent(), []);
      assert.equal(resumedRegistry.snapshot().entries[0]?.status, "paused");
      rejectResume = false;
      const resumed = await resumedRegistry.mutate("parent", {
        action: "goals.resume",
        requestId: "origin-resume",
        expectedGoalId: paused.id,
        expectedEntryRevision: paused.revision,
      });
      assert.deepEqual(resumed.entries[0]?.originBindings, origins);
      await resumedRegistry.refresh();
      assert.deepEqual(
        resumedRegistry.snapshot().entries[0]?.originBindings,
        origins,
        "worker observations cannot replace host-owned origins",
      );
      assert.equal(launches, 2);

      const second = await resumedRegistry.mutate("parent", {
        action: "goals.create",
        requestId: "uncertain-origin-create",
        expectedGoalId: null,
        objective: "retain origins after uncertain start",
        repos: ["/workspace/project"],
      });
      const uncertainEntry = second.entries.at(-1)!;
      await assert.rejects(
        resumedRegistry.mutate("parent", {
          action: "goals.start",
          requestId: "uncertain-origin-start",
          expectedGoalId: uncertainEntry.id,
          expectedEntryRevision: uncertainEntry.revision,
        }),
        /launch outcome is uncertain/,
      );
      assert.deepEqual(store.load().entries.at(-1)?.originBindings, origins);
      const uncertainReload = new DelegatedGoalRegistry(
        "parent",
        executor,
        () => {},
        store.load(),
        {
          initial: store.loadIntent(),
          save: (intent) => store.saveIntent(intent),
        },
      );
      assert.ok(uncertainReload.blockedReason(uncertainEntry.id));
      assert.deepEqual(uncertainReload.snapshot().entries.at(-1)?.originBindings, origins);
      assert.equal(launches, 3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("pi-auto Goal PR cap is 32 through persistence while native stays at 50", async () => {
  const repos = Array.from({ length: 32 }, (_, index) => `/workspace/repo-${index}`);
  const prs = repos.map((_, index) => ({
    ref: `github.com/team/repo-${index}#${index + 1}`,
    url: `https://github.com/team/repo-${index}/pull/${index + 1}`,
    branch: "main",
    headSha: String(index + 1).padStart(40, "0"),
    state: "open" as const,
    ci: "pending" as const,
    checkedAt: index + 1,
  }));
  assert.equal(normalizeGoalPrs(prs)?.length, 32);
  assert.equal(normalizeGoalPrs(prs, 32)?.length, 32);
  validateSavedGoalControl({
    action: "create",
    scope: "saved",
    request_id: "create-32-tool-cap",
    objective: "track PRs",
    prs: prs.map((item) => item.ref),
  });
  assert.throws(() =>
    validateSavedGoalControl({
      action: "create",
      scope: "saved",
      request_id: "create-51-tool-cap",
      objective: "track PRs",
      prs: Array.from({ length: 51 }, (_, index) => `github.com/team/repo#${index + 1}`),
    }),
  );
  const origins = repos.map((repository, index) => ({
    name: `repo-${index}`,
    repository,
    assigned_branch: "main",
    baseline_commit: "a".repeat(40),
    forgeRepository: `github.com/team/repo-${index}`,
  }));
  let persisted: any = { version: 1, revision: 0, entries: [] };
  let launches = 0;
  const executor: DelegatedGoalExecutor = {
    async prepareStart() {
      return { backend: "pi-auto", originBindings: origins };
    },
    async start(entry) {
      launches++;
      return {
        backend: "pi-auto",
        piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
        repos: entry.repos,
        taskId: `task-${entry.id}`,
        childId: `child-${entry.id}`,
        jobId: `job-${entry.id}`,
        attempt: 1,
      };
    },
    async resume() {
      throw Error("unused");
    },
    async pause() {},
  };
  const registry = new DelegatedGoalRegistry(
    "parent",
    executor,
    (state) => (persisted = structuredClone(state)),
  );
  const created = await registry.mutate("parent", {
    action: "goals.create",
    requestId: "create-32",
    expectedGoalId: null,
    objective: "track 32 repositories",
    repos,
    initialPrs: {
      prs,
      checks: prs.map((_, index) => ({
        command: `forge-pr check ${index + 1}`,
        verdict: "pending" as const,
        at: index + 1,
      })),
    },
  });
  // Host PR tracking belongs to Pi Auto. An unstarted Goal has no copy of its PRs.
  assert.equal(created.entries[0]!.hostPrs, undefined);
  assert.equal(created.entries[0]!.initialHostPrRefs, undefined);
  const restored = new DelegatedGoalRegistry(
    "parent",
    executor,
    (state) => (persisted = structuredClone(state)),
    persisted,
  );
  const entry = restored.snapshot().entries[0]!;
  const started = await restored.mutate("parent", {
    action: "goals.start",
    requestId: "start-32",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  });
  assert.equal(started.entries[0]!.originBindings?.length, 32);
  assert.equal(launches, 1);
  const reloaded = new DelegatedGoalRegistry("parent", executor, () => {}, persisted);
  assert.equal(reloaded.snapshot().entries[0]!.hostPrs?.length, 32);
  assert.deepEqual(
    reloaded.snapshot().entries[0]!.initialHostPrRefs,
    prs.map((pr) => pr.ref),
  );

  const native = new DelegatedGoalRegistry(
    "parent",
    {
      ...executor,
      async prepareStart() {
        return { backend: "native" as const };
      },
      async start(entry) {
        return {
          taskId: `task-${entry.id}`,
          childId: `child-${entry.id}`,
          jobId: `job-${entry.id}`,
          attempt: 1,
        };
      },
    },
    () => {},
  );
  const nativePrs = Array.from({ length: 50 }, (_, index) => ({
    ...prs[index % prs.length]!,
    ref: `github.com/team/native#${index + 1}`,
    url: `https://github.com/team/native/pull/${index + 1}`,
  }));
  const nativeCreated = await native.mutate("parent", {
    action: "goals.create",
    requestId: "create-native-50",
    expectedGoalId: null,
    objective: "native cap remains 50",
    initialPrs: {
      prs: nativePrs,
      checks: nativePrs.map((_, index) => ({
        command: `forge-pr check ${index + 1}`,
        verdict: "pending" as const,
        at: index + 1,
      })),
    },
  });
  const nativeEntry = nativeCreated.entries[0]!;
  const nativeStarted = await native.mutate("parent", {
    action: "goals.start",
    requestId: "start-native-50",
    expectedGoalId: nativeEntry.id,
    expectedEntryRevision: nativeEntry.revision,
  });
  assert.equal(nativeStarted.entries[0]!.prs?.length, 50);
  assert.equal(nativeStarted.entries[0]!.hostPrs, undefined);
  const tooMany = await registry.mutate("parent", {
    action: "goals.create",
    requestId: "create-auto-33",
    expectedGoalId: null,
    objective: "pi-auto cap stays 32",
    repos,
    initialPrs: { prs: nativePrs.slice(0, 33), checks: [] },
  });
  const auto33 = tooMany.entries.at(-1)!;
  await assert.rejects(
    registry.mutate("parent", {
      action: "goals.start",
      requestId: "start-auto-33",
      expectedGoalId: auto33.id,
      expectedEntryRevision: auto33.revision,
    }),
  );
});

test("certified no-effect errors retain their brand across extension entrypoints", async () => {
  const duplicatedModule = await import(
    new URL("../shared/delegated-goal-errors.ts?entrypoint=workflow-test", import.meta.url).href
  );
  const f = fixture();
  await f.create("separate extension loader");
  const entry = f.registry.snapshot().entries[0];
  const failure = new duplicatedModule.DelegatedGoalNoEffectError(
    "launcher confirmed the execution gate never opened",
  );
  assert.equal(failure instanceof DelegatedGoalNoEffectError, false);
  f.executor.start = async () => {
    throw failure;
  };
  await assert.rejects(f.act(entry, "goals.start"), (error) => error === failure);
  assert.equal(f.registry.blockedReason(), null);
  assert.equal(f.registry.snapshot().entries[0].status, "paused");
});

test("an uncertain launch fences only its own goal execution", async () => {
  const f = fixture();
  await f.create("uncertain launch");
  await f.create("independent launch");
  const [affected, independent] = f.registry.snapshot().entries;
  f.executor.start = async () => {
    throw Error("transport disconnected; spawn status unknown");
  };
  await assert.rejects(f.act(affected, "goals.start"));
  assert.ok(f.registry.blockedReason());
  await assert.rejects(f.act(f.registry.snapshot().entries[0], "goals.start"));
  const independentExecutor = f.executor;
  independentExecutor.start = async (entry) => ({
    taskId: `task:${entry.id}`,
    childId: `child:${entry.id}:1`,
    jobId: `job:${entry.id}:1`,
    attempt: 1,
  });
  const result = await f.act(independent, "goals.start");
  assert.equal(result.entries.find((entry) => entry.id === independent.id)?.status, "active");
  assert.equal(f.registry.blockedReason() !== null, true);
  assert.equal(result.entries.find((entry) => entry.id === affected.id)?.status, "paused");
});

test("multiple durable intents survive unrelated starts and restore independently", async () => {
  const root = mkdtempSync(join(tmpdir(), "delegated-multiple-intents-"));
  try {
    const store = goalRegistryFixture();
    const f = fixture();
    await f.create("uncertain first goal");
    await f.create("independent second goal");
    const original = f.registry.snapshot();
    store.save(original);
    let saved = original;
    const make = () =>
      new DelegatedGoalRegistry(
        "parent",
        f.executor,
        (state) => {
          saved = structuredClone(state);
          store.save(state);
        },
        store.load(),
        {
          initial: store.loadIntent(),
          save: (intents) => store.saveIntent(intents),
        },
      );
    const registry = make();
    let requestId = 0;
    const act = (current: DelegatedGoalRegistry, entry: DelegatedGoalEntry, action: string) =>
      current.mutate("parent", {
        action: action as any,
        requestId: `multi-${++requestId}`,
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      });
    const [affected, independent] = original.entries;
    f.executor.start = async () => {
      throw Error("launch receipt lost");
    };
    await assert.rejects(act(registry, affected, "goals.start"));
    assert.deepEqual(
      store.loadIntent().map((intent) => intent.entryId),
      [affected.id],
    );
    f.executor.start = async (entry) => ({
      taskId: `task:${entry.id}`,
      childId: `child:${entry.id}:1`,
      jobId: `job:${entry.id}:1`,
      attempt: 1,
    });
    await act(registry, independent, "goals.start");
    assert.deepEqual(
      store.loadIntent().map((intent) => intent.entryId),
      [affected.id],
    );

    const restored = make();
    await assert.rejects(act(restored, saved.entries[0], "goals.start"));
    assert.equal(
      (await act(restored, saved.entries[1], "goals.pause")).entries[1].status,
      "paused",
    );
    assert.deepEqual(
      store.loadIntent().map((intent) => intent.entryId),
      [affected.id],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pending pause reconciles from exact stopped child observation after reload", async () => {
  const f = fixture();
  await f.create("pending pause");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  const journal: unknown[] = [];
  f.executor.observe = async () => ({ status: "paused", executionStopped: true }) as any;
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: {
      requestId: "interrupted-pause",
      action: "goals.pause",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    save(intent) {
      journal.push(intent);
    },
  });
  await restored.refresh();
  assert.equal(restored.snapshot().entries[0].status, "paused");
  assert.equal(restored.blockedReason(), null);
  assert.deepEqual(journal, [null]);
  assert.equal(f.calls.filter((call) => call.startsWith("resume:")).length, 0);
});

test("pending pause retries only after observation proves the child is still active", async () => {
  const f = fixture();
  await f.create("retry interrupted pause");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  let observations = 0;
  let pauses = 0;
  const journal: unknown[] = [];
  f.executor.observe = async () => {
    observations++;
    return { status: "active", executionStopped: false } as any;
  };
  f.executor.pause = async () => {
    pauses++;
    return { status: "paused", executionStopped: true } as any;
  };
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: {
      requestId: "interrupted-pause",
      action: "goals.pause",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    save(intent) {
      journal.push(intent);
    },
  });
  const result = await restored.mutate("parent", {
    action: "goals.pause",
    requestId: "retry-pause",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  });
  assert.equal(result.entries[0].status, "paused");
  assert.equal(observations, 2);
  assert.equal(pauses, 1);
  assert.equal(restored.blockedReason(), null);
  assert.equal(journal.length, 2);
  assert.deepEqual(journal[1], null);
});

test("pending pause retries an active Goal parked in a durable wait", async () => {
  const f = fixture();
  await f.create("quiescent interrupted pause");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  let observations = 0;
  let pauses = 0;
  const journal: unknown[] = [];
  f.executor.observe = async () => {
    observations++;
    return { status: "active", executionStopped: true } as any;
  };
  f.executor.pause = async () => {
    pauses++;
    return { status: "paused", executionStopped: true } as any;
  };
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: {
      requestId: "interrupted-wait-pause",
      action: "goals.pause",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    save(intent) {
      journal.push(intent);
    },
  });
  const result = await restored.mutate("parent", {
    action: "goals.pause",
    requestId: "retry-quiescent-pause",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  });
  assert.equal(result.entries[0].status, "paused");
  assert.equal(observations, 2);
  assert.equal(pauses, 1);
  assert.equal(restored.blockedReason(), null);
  assert.deepEqual(journal.at(-1), null);
});

test("a stuck pause names why stop isn't proven and settles once it is", async () => {
  const f = fixture();
  await f.create("stuck pause");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  const state = f.registry.snapshot();
  const entry = state.entries[0];
  const journal: unknown[] = [];
  let pauses = 0;
  let stopProof: Error | null = new Error("Worker pane ownership changed");
  f.executor.observe = async () => {
    throw new Error("connect ECONNREFUSED control.sock");
  };
  f.executor.pause = async () => {
    pauses++;
  };
  f.executor.verifyStopped = async () => {
    if (stopProof) throw stopProof;
  };
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: {
      requestId: "timed-out-pause",
      action: "goals.pause",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
    },
    save(intents) {
      journal.push(intents);
    },
  });
  const pause = (requestId: string) =>
    restored.mutate("parent", {
      action: "goals.pause",
      requestId,
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
  // Unproven: the error carries both causes and the coordinator to cancel.
  const stuck = await pause("while-unproven").catch((error) => error as Error);
  assert.ok(stuck instanceof Error);
  assert.ok(restored.blockedReason(entry.id));
  // Once the coordinator is gone, its stop is proven although it still can't be observed.
  stopProof = null;
  const result = await pause("after-cancel");
  assert.equal(result.entries[0].status, "paused");
  assert.equal(restored.blockedReason(entry.id), null);
  assert.deepEqual(journal.at(-1), null);
  assert.equal(pauses, 0, "a proven stop needs no second pause delivery");
});

test("the parent completes a blocked saved goal once its child is stopped", async () => {
  const f = fixture();
  await f.create("blocked by a provider error");
  let e = f.registry.snapshot().entries[0];
  await f.act(e, "goals.add_task", { text: "Land the change" });
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  f.executor.observe = async () => ({ status: "blocked", executionStopped: true });
  await f.registry.refresh();
  e = f.registry.snapshot().entries[0];
  assert.equal(e.status, "blocked");
  const done = await f.act(e, "goals.complete", {
    user_authorized: true,
    summary: "The change landed and its tests pass.",
    taskEvidence: [{ taskId: e.tasks[0].id, evidence: "Merged commit with passing checks." }],
  });
  assert.equal(done.entries[0].status, "complete");
  assert.equal(done.entries[0].tasks[0].status, "completed");
  assert.equal(f.calls.at(-1), `verified-stopped:${e.id}`);
});

test("pending pause observation does not suspend unrelated child refresh", async () => {
  const f = fixture();
  await f.create("interrupted pause");
  await f.create("unrelated active child");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  await f.act(f.registry.snapshot().entries[1], "goals.start");
  const state = f.registry.snapshot();
  const affected = state.entries[0];
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, state, {
    initial: {
      requestId: "interrupted-pause",
      action: "goals.pause",
      entryId: affected.id,
      expectedEntryRevision: affected.revision,
    },
    save() {},
  });
  f.executor.observe = async (entry) =>
    entry.id === affected.id
      ? { status: "active", tokensUsed: 0 }
      : { status: "active", tokensUsed: 41 };
  await restored.refresh();
  assert.equal(restored.snapshot().entries[1].tokensUsed, 41);
  assert.ok(restored.blockedReason());
});

test("generic launch failure retains durable fence across registry restore", async () => {
  const root = mkdtempSync(join(tmpdir(), "delegated-ambiguous-"));
  try {
    const store = goalRegistryFixture(),
      f = fixture();
    const make = () =>
      new DelegatedGoalRegistry("parent", f.executor, (state) => store.save(state), store.load(), {
        initial: store.loadIntent(),
        save: (intent) => store.saveIntent(intent),
      });
    const registry = make();
    await registry.mutate("parent", {
      action: "goals.create",
      requestId: "create",
      expectedGoalId: null,
      objective: "ambiguous",
    });
    const entry = registry.snapshot().entries[0];
    f.executor.start = async () => {
      throw new Error("transport disconnected; spawn status unknown");
    };
    await assert.rejects(
      registry.mutate("parent", {
        action: "goals.start",
        requestId: "unknown",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
    );
    assert.equal(store.loadIntent()[0].entryId, entry.id);
    assert.ok(registry.blockedReason());
    const restored = make();
    assert.ok(restored.blockedReason());
    await assert.rejects(
      restored.mutate("parent", {
        action: "goals.start",
        requestId: "retry",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
    );
    assert.equal(f.launches(), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no-effect classification cannot clear intent when journal cleanup fails", async () => {
  const f = fixture();
  await f.create("cleanup failure");
  let intent: any = null,
    cleanupFailure = false;
  const registry = new DelegatedGoalRegistry(
    "parent",
    f.executor,
    () => {},
    f.registry.snapshot(),
    {
      save: (value) => {
        if (value === null && cleanupFailure) throw Error("journal cleanup failed");
        intent = value;
      },
    },
  );
  const entry = registry.snapshot().entries[0];
  f.executor.start = async () => {
    throw new DelegatedGoalNoEffectError("no spawn");
  };
  cleanupFailure = true;
  await assert.rejects(
    registry.mutate("parent", {
      action: "goals.start",
      requestId: "cleanup",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    }),
  );
  assert.equal(intent[0].entryId, entry.id);
  assert.ok(registry.blockedReason());
});

test("deterministic execution preflight refusal never poisons pending journal", async () => {
  const f = fixture();
  await f.create("preflight");
  const entry = f.registry.snapshot().entries[0];
  f.executor.executionAvailable = () => false;
  await assert.rejects(f.act(entry, "goals.start"));
  assert.equal(f.registry.blockedReason(), null);
  assert.equal(f.launches(), 0);
  f.executor.executionAvailable = () => true;
  await f.act(entry, "goals.start");
  assert.equal(f.launches(), 1);
});

test("goal-specific execution preflight does not poison intent or disable a sibling", async () => {
  const f = fixture();
  await f.create("unavailable goal");
  await f.create("available sibling");
  const [unavailable, sibling] = f.registry.snapshot().entries;
  f.executor.executionAvailable = (entry) => entry?.id !== unavailable.id;
  f.executor.executionUnavailableReason = (entry) =>
    entry?.id === unavailable.id ? "Owned child observation is unavailable" : null;
  await assert.rejects(f.act(unavailable, "goals.start"));
  assert.equal(f.registry.blockedReason(), null);
  const result = await f.act(sibling, "goals.start");
  assert.equal(result.entries[1].status, "active");
  assert.equal(f.registry.blockedReason(), null);
});

test("clear rejects cached paused metadata unless exact child stop is verified", async () => {
  const f = fixture();
  await f.create("owned");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  let entry = f.registry.snapshot().entries[0];
  await f.act(entry, "goals.pause");
  entry = f.registry.snapshot().entries[0];
  f.executor.verifyStopped = async () => {
    throw Error("child still running");
  };
  await assert.rejects(f.act(entry, "goals.clear"));
  assert.equal(f.registry.snapshot().entries[0].status, "paused");
});

test("pause and resume persistence failures retain uncertain-delivery fence", async () => {
  for (const action of ["goals.pause", "goals.resume"] as const) {
    const f = fixture();
    let fail = false;
    let pending: any = null;
    const registry = new DelegatedGoalRegistry(
      "parent",
      f.executor,
      () => {
        if (fail) throw Error("persist failed");
      },
      undefined,
      {
        save: (value) => {
          pending = value;
        },
      },
    );
    let id = 0;
    const mutate = (action: any, entry?: DelegatedGoalEntry, fields = {}) =>
      registry.mutate("parent", {
        action,
        requestId: `effect-${++id}`,
        expectedGoalId: entry?.id ?? null,
        ...(entry ? { expectedEntryRevision: entry.revision } : {}),
        ...fields,
      });
    await mutate("goals.create", undefined, { objective: "effect test" });
    await mutate("goals.start", registry.snapshot().entries[0]);
    if (action !== "goals.pause") await mutate("goals.pause", registry.snapshot().entries[0]);
    const entry = registry.snapshot().entries[0];
    fail = true;
    await assert.rejects(mutate(action, entry));
    assert.equal(pending[0].action, action);
    assert.deepEqual(registry.snapshot().entries[0], entry);
    const effects = f.calls.length;
    await assert.rejects(mutate(action, entry));
    assert.equal(f.calls.length, effects);
  }
});

test(
  "linked paused edits are metadata-only and stale paused observations cannot erase " + "them",
  async () => {
    const f = fixture();
    await f.create("original");
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    await f.act(f.registry.snapshot().entries[0], "goals.pause");
    const effects = f.calls.length;
    let entry = f.registry.snapshot().entries[0];
    const taskId = entry.child!.taskId;
    await f.act(entry, "goals.edit", { objective: "revised", tokenBudget: 77 });
    entry = f.registry.snapshot().entries[0];
    await f.act(entry, "goals.add_task", { text: "new task for next explicit resume" });
    f.executor.observe = async () => ({ tasks: [], status: "paused" });
    await f.registry.refresh();
    entry = f.registry.snapshot().entries[0];
    assert.equal(entry.text, "revised");
    assert.equal(entry.tokenBudget, 77);
    assert.equal(entry.tasks.length, 1);
    assert.equal(entry.child!.taskId, taskId);
    assert.equal(f.calls.length, effects);
    assert.equal(f.registry.blockedReason(), null);
    let resumed: DelegatedGoalEntry | undefined;
    f.executor.resume = async (e) => {
      resumed = structuredClone(e);
      return {
        ...e.child!,
        childId: "next-child",
        jobId: "next-job",
        attempt: e.child!.attempt + 1,
      };
    };
    await f.act(entry, "goals.resume");
    assert.equal(resumed!.text, "revised");
    assert.equal(resumed!.tasks.length, 1);
    assert.equal(resumed!.tokenBudget, 77);
  },
);

test(
  "a coordinator observation carries its goal PRs into the entry without bumping the " + "revision",
  async () => {
    const f = fixture();
    await f.create("Ship the change");
    await f.act(f.registry.snapshot().entries[0], "goals.start");
    const started = f.registry.snapshot().entries[0];
    const pr = {
      ref: "github.com/o/r#5",
      url: "https://github.com/o/r/pull/5",
      title: "Change",
      branch: "b5",
      state: "open" as const,
      ci: "pending" as const,
      checkedAt: 1,
    };
    f.executor.observe = async () => ({ status: "active", tasks: started.tasks, prs: [pr] });
    await f.registry.refresh();
    const observed = f.registry.snapshot().entries[0];
    assert.deepEqual(observed.prs, [pr]);
    assert.equal(
      observed.revision,
      started.revision,
      "PR state is a projection, not a control change",
    );
    f.executor.observe = async () => ({
      status: "active",
      tasks: started.tasks,
      prs: [{ ...pr, state: "merged" as const }],
    });
    await f.registry.refresh();
    assert.equal(f.registry.snapshot().entries[0].prs![0].state, "merged");
  },
);

test("a failed resume intent clears once observation proves its Goal stopped", async () => {
  const f = fixture();
  await f.create("resume after a lost attempt");
  await f.act(f.registry.snapshot().entries[0], "goals.start");
  await f.act(f.registry.snapshot().entries[0], "goals.pause");
  const paused = f.registry.snapshot();
  const entry = paused.entries[0];
  let stopped = false;
  f.executor.observe = async () => {
    if (!stopped) throw Error("an unrecorded attempt is still live");
    return { status: "paused", executionStopped: true, waiting: null, summary: "stopped" };
  };
  const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, paused, {
    initial: {
      requestId: "lost-resume",
      entryId: entry.id,
      action: "goals.resume",
      expectedEntryRevision: entry.revision,
    },
    save() {},
  });
  const resume = (requestId: string) =>
    restored.mutate("parent", {
      action: "goals.resume",
      requestId,
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
  await assert.rejects(resume("while-live"));
  assert.ok(restored.blockedReason(entry.id));
  stopped = true;
  const result = await resume("after-stop");
  assert.equal(result.entries[0].status, "active");
  assert.equal(restored.blockedReason(entry.id), null);
});

test(
  "explicit Clear consumes the exact pending Start through " +
    "clear-only proof and durable receipt",
  async () => {
    const f = fixture();
    await f.create("failed never-sealed Start");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    const child = linkFailedPiAutoAttempt(entry, "clear");
    const intent = {
      requestId: "failed-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "old-owner",
    };
    let savedIntent: any = [intent];
    let verificationCalls = 0;
    let persisted: any;
    const executor = createDelegatedGoalExecutor({
      sessionId: "parent",
      runtimeId: "runtime",
      async launch() {
        throw Error("unused");
      },
      async verifyClearable(context) {
        verificationCalls++;
        assert.equal(context.entry.id, entry.id);
        assert.equal(context.entryRevision, entry.revision);
        assert.deepEqual(context.child, child);
        assert.deepEqual(context.entry.child, child);
        assert.equal(context.intent.action, "goals.start");
        assert.equal(context.intent.previousChild, null);
        assert.deepEqual(context.intent, intent);
        assert.equal(Object.isFrozen(context.intent), true);
      },
    });
    const registry = new DelegatedGoalRegistry(
      "parent",
      executor,
      (state) => (persisted = structuredClone(state)),
      initial,
      { initial: intent, save: (value) => (savedIntent = value) },
    );
    const result = await registry.mutate("parent", {
      action: "goals.clear",
      requestId: "explicit-clear",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
    assert.equal(result.entries[0]!.status, "cleared");
    assert.deepEqual(result.entries[0]!.child, child);
    assert.equal(verificationCalls, 1);
    assert.equal(savedIntent, null);
    assert.equal(persisted.clearRecoveryReceipts.length, 1);
    assert.equal("clearRecoveryReceipts" in result, false);
    assert.equal(registry.blockedReason(entry.id), null);
  },
);

test(
  "concurrent explicit Clears consume one exact proof and " + "reject the stale second request",
  async () => {
    const f = fixture();
    await f.create("concurrent Clear");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    const child = linkFailedPiAutoAttempt(entry, "concurrent-clear");
    const intent = {
      requestId: "failed-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "old-owner",
    };
    let proofs = 0;
    let journal: any = [intent];
    const executor = createDelegatedGoalExecutor({
      sessionId: "parent",
      runtimeId: "runtime",
      async launch() {
        throw Error("unused");
      },
      async verifyClearable(context) {
        proofs++;
        assert.deepEqual(context.child, child);
      },
    });
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, initial, {
      initial: intent,
      save(value) {
        journal = value;
      },
    });
    const clear = (requestId: string) =>
      registry.mutate("parent", {
        action: "goals.clear",
        requestId,
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      });
    const first = clear("clear-one");
    const second = clear("clear-two");
    const result = await first;
    assert.equal(result.entries[0]!.status, "cleared");
    // The second Clear finds the Goal already cleared. It consumes no second proof.
    await assert.rejects(second);
    assert.equal(proofs, 1);
    assert.equal(journal, null);
    assert.equal(registry.snapshot().entries[0]!.status, "cleared");
  },
);

test(
  "missing, failed, stale and wrong-action clear proof " + "preserves the entry and intent",
  async () => {
    const f = fixture();
    await f.create("retain failed Start evidence");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    entry.repos = ["/workspace/project"];
    entry.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: entry.repos,
      taskId: "task-failed-start",
      childId: "child-failed-start",
      jobId: "job-failed-start",
      attempt: 1,
      model: "fixture",
    };
    const startIntent = {
      requestId: "failed-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "old-owner",
    };
    for (const verifier of [
      undefined,
      async () => {
        throw Error("proof unavailable");
      },
      async () => {
        throw Error("stale proof");
      },
    ]) {
      let journal: any = [startIntent];
      const registry = new DelegatedGoalRegistry(
        "parent",
        { ...f.executor, verifyClearable: verifier },
        () => {},
        initial,
        { initial: startIntent, save: (value) => (journal = value) },
      );
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.clear",
          requestId: `clear-${String(verifier)}`,
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
      );
      const after = registry.snapshot().entries[0]!;
      assert.equal(after.status, entry.status);
      assert.equal(after.revision, entry.revision);
      assert.deepEqual(after.child, entry.child);
      assert.deepEqual(journal, [startIntent]);
      assert.ok(registry.blockedReason(entry.id));
    }

    const otherAction = { ...startIntent, action: "goals.resume" };
    let calls = 0;
    const other = new DelegatedGoalRegistry(
      "parent",
      {
        ...f.executor,
        async verifyClearable() {
          calls++;
        },
      },
      () => {},
      initial,
      { initial: otherAction, save() {} },
    );
    await assert.rejects(
      other.mutate("parent", {
        action: "goals.clear",
        requestId: "wrong-action-clear",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
      (error: Error) => error.message === other.blockedReason(entry.id),
    );
    assert.equal(calls, 0);
    assert.equal(other.snapshot().entries[0]!.status, entry.status);

    const linkedState = structuredClone(initial);
    linkedState.entries[0]!.child = {
      taskId: "recorded-task",
      childId: "recorded-child",
      jobId: "recorded-job",
      attempt: 1,
    };
    const linked = new DelegatedGoalRegistry(
      "parent",
      {
        ...f.executor,
        async verifyClearable() {
          calls++;
        },
      },
      () => {},
      linkedState,
      { initial: startIntent, save() {} },
    );
    await assert.rejects(
      linked.mutate("parent", {
        action: "goals.clear",
        requestId: "linked-start-clear",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
      (error: Error) => error.message === linked.blockedReason(entry.id),
    );
    assert.equal(calls, 0, "linked child remains on the existing reconciliation path");
    assert.equal(linked.snapshot().entries[0]!.child?.childId, "recorded-child");
  },
);

test(
  "legacy 885 and 52 no-ledger Start attempts stay blocked " + "despite empty observations",
  async () => {
    const f = fixture();
    await f.create("legacy 885");
    await f.create("legacy 52");
    const initial = f.registry.snapshot();
    const intents = initial.entries.map((entry, index) => ({
      requestId: `legacy-start-${index}`,
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: `legacy-owner-${index}`,
    }));
    let observationCalls = 0;
    let clearProofCalls = 0;
    const executor: DelegatedGoalExecutor = {
      ...f.executor,
      async observe() {
        observationCalls++;
        return { status: "paused", executionStopped: true, waiting: null };
      },
      async verifyClearable() {
        clearProofCalls++;
        throw Error("complete authenticated resource record is unavailable");
      },
    };
    let journal: unknown = intents;
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, initial, {
      initial: intents,
      save(value) {
        journal = value;
      },
    });
    for (let index = 0; index < initial.entries.length; index++) {
      const entry = initial.entries[index]!;
      await assert.rejects(
        registry.mutate("parent", {
          action: "goals.clear",
          requestId: `legacy-clear-${index}`,
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
        }),
        (error: Error) => error.message === registry.blockedReason(entry.id),
      );
      assert.deepEqual(registry.snapshot().entries[index], entry);
      assert.ok(registry.blockedReason(entry.id));
    }
    assert.equal(observationCalls, 0, "empty observation must not substitute for resource proof");
    assert.equal(
      clearProofCalls,
      0,
      "null-child legacy attempts never reach clear-only verification",
    );
    assert.deepEqual(journal, intents);

    const capturedState = structuredClone(initial);
    const capturedEntry = capturedState.entries[0]!;
    const child = linkFailedPiAutoAttempt(capturedEntry, "legacy-885");
    const capturedIntent = intents[0]!;
    let verifierCalls = 0;
    let capturedJournal: unknown = [capturedIntent];
    const wrappedExecutor = createDelegatedGoalExecutor({
      sessionId: "parent",
      runtimeId: "runtime",
      async launch() {
        throw Error("unused");
      },
      async verifyClearable(context) {
        verifierCalls++;
        assert.deepEqual(context.entry.child, child);
        assert.deepEqual(context.child, child);
        throw Error("resource record is unavailable");
      },
    });
    const linkedLegacy = new DelegatedGoalRegistry(
      "parent",
      wrappedExecutor,
      () => {},
      capturedState,
      {
        initial: capturedIntent,
        save(value) {
          capturedJournal = value;
        },
      },
    );
    await assert.rejects(
      linkedLegacy.mutate("parent", {
        action: "goals.clear",
        requestId: "legacy-885-clear",
        expectedGoalId: capturedEntry.id,
        expectedEntryRevision: capturedEntry.revision,
      }),
      /resource record is unavailable/,
    );
    const preserved = linkedLegacy.snapshot().entries[0]!;
    assert.equal(preserved.status, capturedEntry.status);
    assert.deepEqual(preserved.child, child);
    assert.deepEqual(capturedJournal, [capturedIntent]);
    assert.equal(verifierCalls, 1);
  },
);

test(
  "human Forget report shows cleanup-first choices without executing cleanup " +
    "or authorizing resource removal",
  async () => {
    const binding: HumanForgetBinding = {
      owner: "parent",
      entryId: "reported-goal",
      expectedRevision: 2,
      child: null,
      pendingIntent: {
        requestId: "legacy-start",
        action: "goals.start",
        entryId: "reported-goal",
        expectedEntryRevision: 2,
        previousChild: null,
      },
    };
    const report: HumanForgetReport = {
      state: "readable",
      entries: [
        {
          sequence: 1,
          kind: "helper",
          key: "unit",
          resource: { unit: "helper.service" },
          status: "present",
          detail: "unit remains",
        },
      ],
      cleanupCommands: ["cleanup exact helper"],
    };
    let answer: string | undefined;
    let selected = "Prepare cleanup";
    let inputs = 0;
    let prepared: string[] = [];
    const ctx = {
      hasUI: true,
      isIdle: () => true,
      sessionManager: { getSessionId: () => binding.owner },
      ui: {
        async select() {
          return selected;
        },
        async input() {
          inputs++;
          return answer;
        },
        notify() {},
      },
    } as unknown as ExtensionContext;
    const options = {
      delegatedChild: false,
      isCurrent: () => true,
      report,
      prepareCleanup(commands: string[]) {
        prepared = commands;
      },
    };
    assert.equal(await confirmHumanLegacyForget(binding, ctx, options), null);
    assert.deepEqual(prepared, report.cleanupCommands);
    assert.equal(inputs, 0, "cleanup selection does not authorize or execute removal");
    selected = "Forget Goal records only";
    answer = "FORGET reported-goal";
    assert.ok(await confirmHumanLegacyForget(binding, ctx, options));
    assert.equal(inputs, 1);
    assert.ok(
      humanForgetChecklist("reported-goal", {
        state: "corrupt",
        entries: [],
        cleanupCommands: [],
      }).includes("corrupt"),
    );
  },
);

test(
  "human Forget removes one legacy Goal and its exact intent " + "without resource operations",
  async () => {
    const f = fixture();
    await f.create("legacy Goal");
    await f.create("other Goal");
    const initial = f.registry.snapshot();
    const [target, other] = initial.entries;
    const targetIntent = {
      requestId: "legacy-start",
      action: "goals.start",
      entryId: target!.id,
      expectedEntryRevision: target!.revision,
      previousChild: null,
      writerEpoch: "legacy-owner",
    };
    const otherIntent = {
      requestId: "other-pending-start",
      action: "goals.start",
      entryId: other!.id,
      expectedEntryRevision: other!.revision,
      previousChild: null,
      writerEpoch: "other-owner",
    };
    let journal: any = [targetIntent, otherIntent];
    let persisted: any;
    let eligibilityCalls = 0;
    let resourceCalls = 0;
    const executor: DelegatedGoalExecutor = {
      ...f.executor,
      async verifyLegacyForget(entry, pendingIntent) {
        eligibilityCalls++;
        assert.equal(entry.id, target!.id);
        assert.equal(entry.text, "legacy Goal");
        assert.equal(pendingIntent?.action, "goals.start");
        assert.equal(pendingIntent?.previousChild, null);
      },
      async verifyStopped() {
        resourceCalls++;
      },
      async verifyCleanup() {
        resourceCalls++;
      },
      async findLaunch() {
        resourceCalls++;
        return null;
      },
      async pause() {
        resourceCalls++;
      },
      async start() {
        resourceCalls++;
        throw Error("must not start");
      },
    };
    const registry = new DelegatedGoalRegistry(
      "parent",
      executor,
      (state) => (persisted = structuredClone(state)),
      initial,
      { initial: [targetIntent, otherIntent], save: (value) => (journal = value) },
    );
    const binding = await registry.previewLegacyForget("parent", target!.id);
    assert.deepEqual(binding, {
      owner: "parent",
      entryId: target!.id,
      expectedRevision: target!.revision,
      child: null,
      pendingIntent: targetIntent,
    });
    const authorization = await humanForgetGrant(binding);
    const forgotten = await registry.forgetLegacyHuman(
      "parent",
      target!.id,
      target!.revision,
      authorization,
    );
    assert.deepEqual(
      forgotten.entries.map((entry) => entry.id),
      [other!.id],
    );
    assert.deepEqual(journal, [otherIntent]);
    assert.equal(persisted.humanForgetReceipts.length, 1);
    assert.equal("humanForgetReceipts" in forgotten, false);
    assert.equal(eligibilityCalls, 2, "eligibility is rechecked at commit");
    assert.equal(resourceCalls, 0, "Forget never pauses, stops or cleans resources");
    assert.ok(registry.blockedReason(other!.id), "other Goal intent remains fenced");
  },
);

test(
  "human Forget rejects forged, replayed and stale grants and unsafe Goal states without " +
    "resource authority",
  async () => {
    const f = fixture();
    await f.create("legacy paused Goal");
    const initial = f.registry.snapshot();
    initial.entries[0]!.repos = ["/workspace/legacy"];
    initial.entries[0]!.child = {
      backend: "pi-auto",
      piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
      repos: ["/workspace/legacy"],
      taskId: "legacy-task",
      childId: "legacy-child",
      jobId: "legacy-job",
      attempt: 1,
    };
    const entry = initial.entries[0]!;
    const executor: DelegatedGoalExecutor = {
      ...f.executor,
      async verifyLegacyForget() {},
    };
    let journal: unknown = null;
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, initial, {
      save(value) {
        journal = value;
      },
    });
    const binding = await registry.previewLegacyForget("parent", entry.id);
    await assert.rejects(
      registry.forgetLegacyHuman("parent", entry.id, entry.revision, true),
      /confirmation is required/,
    );
    const unchanged = registry.snapshot().entries[0]!;
    assert.equal(unchanged.revision, entry.revision);
    assert.equal(unchanged.text, entry.text);
    assert.deepEqual(unchanged.child, entry.child);
    assert.equal(journal, null);

    const authorization = await humanForgetGrant(binding);
    const edited = await registry.mutate("parent", {
      action: "goals.edit",
      requestId: "edit-after-preview",
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
      objective: "legacy paused Goal changed",
    });
    await assert.rejects(
      registry.forgetLegacyHuman("parent", entry.id, entry.revision, authorization),
      /revision changed/,
    );
    assert.equal(edited.entries[0]!.text, "legacy paused Goal changed");

    const fresh = await registry.previewLegacyForget("parent", entry.id);
    const freshGrant = await humanForgetGrant(fresh);
    await registry.forgetLegacyHuman("parent", entry.id, fresh.expectedRevision, freshGrant);
    await assert.rejects(
      registry.forgetLegacyHuman("parent", entry.id, fresh.expectedRevision, freshGrant),
      /already used/,
    );

    const protectedState = structuredClone(initial);
    protectedState.entries[0]!.status = "active";
    protectedState.entries[0]!.child = {
      taskId: "active-task",
      childId: "active-child",
      jobId: "active-job",
      attempt: 1,
    };
    const protectedRegistry = new DelegatedGoalRegistry(
      "parent",
      executor,
      () => {},
      protectedState,
    );
    await assert.rejects(
      protectedRegistry.previewLegacyForget("parent", entry.id),
      /current active Goal/,
    );
    const prState = structuredClone(initial);
    prState.entries[0]!.initialHostPrRefs = ["github.com/team/project#42"];
    prState.entries[0]!.hostPrs = [
      {
        ref: "github.com/team/project#42",
        url: "https://github.com/team/project/pull/42",
        branch: "legacy/result",
        state: "closed",
        ci: "green",
        checkedAt: 123,
      },
    ];
    const prRegistry = new DelegatedGoalRegistry("parent", executor, () => {}, prState);
    assert.equal((await prRegistry.previewLegacyForget("parent", entry.id)).entryId, entry.id);
  },
);

test(
  "legacy Forget eligibility rejects ordinary unstarted and native Goals when " +
    "retained-attempt evidence is absent",
  async () => {
    const f = fixture();
    await f.create("legacy 52");
    await f.create("ordinary paused Goal");
    await f.create("native Goal");
    const initial = f.registry.snapshot();
    const [legacy, ordinary, native] = initial.entries;
    const nativeState = structuredClone(initial);
    nativeState.entries[2]!.child = {
      backend: "native",
      taskId: "native-task",
      childId: "native-child",
      jobId: "native-job",
      attempt: 1,
    };
    const intent = {
      requestId: "legacy-start",
      action: "goals.start",
      entryId: legacy!.id,
      expectedEntryRevision: legacy!.revision,
      previousChild: null,
      writerEpoch: "old-owner",
    };
    let eligibilityCalls = 0;
    const registry = new DelegatedGoalRegistry(
      "parent",
      {
        ...f.executor,
        async verifyLegacyForget(entry, pendingIntent) {
          eligibilityCalls++;
          if (
            entry.id === legacy!.id &&
            !entry.child &&
            pendingIntent?.action === "goals.start" &&
            pendingIntent.previousChild === null
          )
            return;
          throw Error("normal Clear remains available");
        },
      },
      () => {},
      nativeState,
      { initial: intent, save() {} },
    );
    await assert.rejects(registry.previewLegacyForget("parent", ordinary!.id));
    await assert.rejects(registry.previewLegacyForget("parent", native!.id));
    const after = registry.snapshot().entries;
    assert.equal(eligibilityCalls, 2);
    assert.equal(after[0]!.id, legacy!.id);
    assert.equal(after[1]!.id, ordinary!.id);
    assert.equal(after[2]!.id, native!.id);
    assert.deepEqual(after[2]!.child, nativeState.entries[2]!.child);
  },
);

test(
  "human Forget blocks open or unknown PR checks and permits closed or merged PRs " +
    "through fresh eligibility checks",
  async () => {
    const f = fixture();
    await f.create("open PR Goal");
    await f.create("unknown PR Goal");
    await f.create("closed PR Goal");
    await f.create("merged PR Goal");
    const initial = f.registry.snapshot();
    const [open, unknown, closed, merged] = initial.entries;
    const pr = (state: "open" | "closed" | "merged") => ({
      ref: "github.com/team/project#42",
      url: "https://github.com/team/project/pull/42",
      branch: "legacy/result",
      state,
      ci: "green" as const,
      checkedAt: 123,
    });
    for (const [entry, state] of [
      [open!, "open"],
      [unknown!, "open"],
      [closed!, "closed"],
      [merged!, "merged"],
    ] as const)
      entry.hostPrs = [pr(state)];
    const unknownIds = new Set([unknown!.id]);
    let resourceCalls = 0;
    const executor: DelegatedGoalExecutor = {
      ...f.executor,
      async verifyLegacyForget(entry) {
        if (unknownIds.has(entry.id)) throw Error("PR check is unknown");
        if (entry.hostPrs?.some((item) => item.state === "open"))
          throw Error("an open PR prevents Forget");
      },
      async verifyStopped() {
        resourceCalls++;
      },
      async verifyCleanup() {
        resourceCalls++;
      },
      async pause() {
        resourceCalls++;
      },
      async start() {
        resourceCalls++;
        throw Error("unused");
      },
    };
    const registry = new DelegatedGoalRegistry("parent", executor, () => {}, initial);
    await assert.rejects(registry.previewLegacyForget("parent", open!.id));
    await assert.rejects(registry.previewLegacyForget("parent", unknown!.id));
    for (const entry of [closed!, merged!]) {
      const binding = await registry.previewLegacyForget("parent", entry.id);
      const authorization = await humanForgetGrant(binding);
      const forgotten = await registry.forgetLegacyHuman(
        "parent",
        entry.id,
        binding.expectedRevision,
        authorization,
      );
      assert.equal(
        forgotten.entries.some((item) => item.id === entry.id),
        false,
      );
    }
    assert.equal(resourceCalls, 0);
  },
);

test(
  "human Forget registry write failure preserves the entry and " +
    "retire failure recovers by receipt",
  async () => {
    const f = fixture();
    await f.create("legacy write failure");
    await f.create("unrelated retained Goal");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    const other = initial.entries[1]!;
    const intent = {
      requestId: "legacy-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "legacy-owner",
    };
    let journal: any = [intent];
    let persisted: any;
    let failPersist = true;
    let failJournalRetire = false;
    const make = (state: any) =>
      new DelegatedGoalRegistry(
        "parent",
        { ...f.executor, async verifyLegacyForget() {} },
        (next) => {
          if (failPersist) throw Error("registry write failed");
          persisted = structuredClone(next);
        },
        state,
        {
          initial: intent,
          save(value) {
            if (failJournalRetire && value === null) throw Error("journal retire failed");
            journal = value;
          },
        },
      );
    const first = make(initial);
    const firstPreview = await first.previewLegacyForget("parent", entry.id);
    const firstGrant = await humanForgetGrant(firstPreview);
    await assert.rejects(
      first.forgetLegacyHuman("parent", entry.id, entry.revision, firstGrant),
      /registry write failed/,
    );
    assert.deepEqual(first.snapshot().entries[0], entry);
    assert.deepEqual(journal, [intent]);

    failPersist = false;
    failJournalRetire = true;
    const second = make(initial);
    const preview = await second.previewLegacyForget("parent", entry.id);
    const grant = await humanForgetGrant(preview);
    await assert.rejects(
      second.forgetLegacyHuman("parent", entry.id, entry.revision, grant),
      /journal retire failed/,
    );
    assert.deepEqual(
      second.snapshot().entries.map((item) => item.id),
      [other.id],
    );
    assert.deepEqual(journal, [intent]);
    assert.equal(persisted.humanForgetReceipts.length, 1);

    failJournalRetire = false;
    const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, persisted, {
      initial: intent,
      save(value) {
        journal = value;
      },
    });
    await assert.rejects(
      restored.forgetLegacyHuman("parent", entry.id, entry.revision, { forged: true }),
      /already used/,
    );
    await restored.refresh();
    assert.deepEqual(
      restored.snapshot().entries.map((item) => item.id),
      [other.id],
    );
    assert.equal(journal, null);
    assert.equal(restored.blockedReason(entry.id), null);
  },
);

test(
  "human Forget restore retains forged receipts, changed child/revision " + "and newer intents",
  async () => {
    const f = fixture();
    await f.create("legacy restore receipt");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    const intent = {
      requestId: "legacy-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "legacy-owner",
    };
    let persisted: any;
    const registry = new DelegatedGoalRegistry(
      "parent",
      { ...f.executor, async verifyLegacyForget() {} },
      (state) => (persisted = structuredClone(state)),
      initial,
      {
        initial: intent,
        save(value) {
          if (value === null) throw Error("retire pending");
        },
      },
    );
    const binding = await registry.previewLegacyForget("parent", entry.id);
    const authorization = await humanForgetGrant(binding);
    await assert.rejects(
      registry.forgetLegacyHuman("parent", entry.id, entry.revision, authorization),
      /retire pending/,
    );
    for (const kind of ["forged", "child", "revision", "newer-intent"] as const) {
      const restoredState = structuredClone(persisted);
      let restoredIntent = intent;
      const receipt = restoredState.humanForgetReceipts[0];
      if (kind === "forged") receipt.receiptDigest = "0".repeat(64);
      if (kind === "child")
        receipt.child = {
          taskId: "other-task",
          childId: "other-child",
          jobId: "other-job",
          attempt: 2,
        };
      if (kind === "revision") receipt.expectedRevision++;
      if (kind === "newer-intent") {
        restoredIntent = { ...intent, requestId: "newer-start", writerEpoch: "new-owner" };
      }
      let journal: unknown = [restoredIntent];
      const restored = new DelegatedGoalRegistry("parent", f.executor, () => {}, restoredState, {
        initial: restoredIntent,
        save(value) {
          journal = value;
        },
      });
      await restored.refresh();
      assert.deepEqual(journal, [restoredIntent]);
      assert.deepEqual(restored.snapshot().entries, []);
      assert.ok(restored.blockedReason(entry.id));
    }
  },
);

test(
  "clear commit write failure preserves intent and journal-retire failure " + "recovers by receipt",
  async () => {
    const f = fixture();
    await f.create("transaction-boundary");
    const initial = f.registry.snapshot();
    const entry = initial.entries[0]!;
    const child = linkFailedPiAutoAttempt(entry, "transaction-clear");
    const intent = {
      requestId: "failed-start",
      action: "goals.start",
      entryId: entry.id,
      expectedEntryRevision: entry.revision,
      previousChild: null,
      writerEpoch: "old-owner",
    };
    let journal: any = [intent];
    let persistedState: any;
    let failPersist = true;
    const make = (registryState: any, failJournal: boolean) =>
      new DelegatedGoalRegistry(
        "parent",
        { ...f.executor, async verifyClearable() {} },
        (state) => {
          if (failPersist) throw Error("registry write failed");
          persistedState = structuredClone(state);
        },
        registryState,
        {
          initial: intent,
          save(value) {
            if (failJournal) throw Error("journal retire failed");
            journal = value;
          },
        },
      );
    const writeFailure = make(initial, false);
    await assert.rejects(
      writeFailure.mutate("parent", {
        action: "goals.clear",
        requestId: "write-failure",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
      /registry write failed/,
    );
    const unchanged = writeFailure.snapshot().entries[0]!;
    assert.equal(unchanged.status, entry.status);
    assert.equal(unchanged.revision, entry.revision);
    assert.deepEqual(unchanged.child, child);
    assert.deepEqual(journal, [intent]);

    failPersist = false;
    const retireFailure = make(initial, true);
    await assert.rejects(
      retireFailure.mutate("parent", {
        action: "goals.clear",
        requestId: "retire-failure",
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      }),
      /journal retire failed/,
    );
    const durable = retireFailure.snapshot();
    assert.equal(durable.entries[0]!.status, "cleared");
    assert.deepEqual(durable.entries[0]!.child, child);
    assert.deepEqual(journal, [intent]);

    const restored = new DelegatedGoalRegistry(
      "parent",
      f.executor,
      () => {},
      // Simulate process restart using the stored registry, including its receipt.
      persistedState,
      {
        initial: intent,
        save(value) {
          journal = value;
        },
      },
    );
    await assert.rejects(
      restored.mutate("parent", {
        action: "goals.clear",
        requestId: "finalize-only",
        expectedGoalId: entry.id,
        expectedEntryRevision: durable.entries[0]!.revision,
      }),
      /terminal/,
    );
    assert.equal(journal, null);
    assert.equal(restored.snapshot().entries[0]!.status, "cleared");
    assert.deepEqual(restored.snapshot().entries[0]!.child, child);
    assert.equal(restored.blockedReason(entry.id), null);
  },
);
