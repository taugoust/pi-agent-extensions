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
import { delegatedGoalStore } from "./delegated-goal-store.ts";
import { resolveGoalLimits, DEDICATED_GOAL_LIMITS } from "../shared/delegated-goal-policy.ts";
import {
  DelegatedGoalLaunchFailure,
  DelegatedGoalNoEffectError,
} from "../shared/delegated-goal-errors.ts";
import { createDelegatedGoalExecutor } from "../subagent/goal-executor.ts";

function fixture() {
  const calls: string[] = [];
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
  };
  const saves: unknown[] = [];
  const registry = new DelegatedGoalRegistry("parent", executor, (s) => saves.push(s));
  let id = 0;
  const create = (objective: string, brief?: string) =>
    registry.mutate("parent", {
      action: "goals.create",
      requestId: String(++id),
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
  return { registry, executor, calls, saves, create, act, launches: () => launches };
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
    panePid: 2100,
    processToken: "2100:98765",
    processBootId: "boot-21",
    processPidNamespace: "pid:[4026531836]",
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
    /identity/,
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
  const initialPolicyRevision = entry.policyRevision;

  const briefOnly = await f.act(entry, "goals.tasks", { brief: "Brief-only replacement" });
  entry = briefOnly.entries[0];
  assert.equal(entry.brief, "Brief-only replacement");
  assert.equal(entry.policyRevision, initialPolicyRevision + 1);

  const taskOnly = await f.act(entry, "goals.tasks", {
    taskEdits: [{ text: "Add a task" }],
  });
  entry = taskOnly.entries[0];
  assert.equal(entry.brief, "Brief-only replacement", "task-only updates preserve the brief");
  assert.equal(entry.policyRevision, initialPolicyRevision + 1);

  const replaced = await f.act(entry, "goals.tasks", {
    brief: "Replacement instructions",
    taskEdits: [{ text: "Another task" }],
  });
  entry = replaced.entries[0];
  assert.equal(entry.brief, "Replacement instructions");
  assert.equal(entry.tasks.length, 2, "brief and checklist edits apply together");
  assert.equal(entry.policyRevision, initialPolicyRevision + 2);

  const cleared = await f.act(entry, "goals.tasks", { brief: "" });
  entry = cleared.entries[0];
  assert.equal(entry.brief, undefined, "an empty brief clears it");
  assert.equal(entry.policyRevision, initialPolicyRevision + 3);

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

test("active saved goals reject brief replacement", async () => {
  const f = fixture();
  await f.create("Saved outcome", "Original brief");
  let entry = f.registry.snapshot().entries[0];
  await f.act(entry, "goals.start");
  entry = f.registry.snapshot().entries[0];
  assert.equal(entry.status, "active");
  await assert.rejects(f.act(entry, "goals.tasks", { brief: "Rejected while active" }));
  assert.equal(f.registry.snapshot().entries[0].brief, "Original brief");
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
    assert.deepEqual(done.child, child);
    assert.equal(done.tokensUsed, e.tokensUsed);
    assert.equal(f.calls.length, calls + 1);
    assert.equal(f.calls.at(-1), "verified-stopped:" + e.id);
    assert.equal(f.registry.blockedReason(), null);
    assert.ok(
      done.story!.timeline.some(
        (item) => item.kind === "completed" && item.text.includes("Parent verified completion"),
      ),
    );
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
      /may still be active/,
    );
    assert.deepEqual(f.registry.snapshot(), before);
    delete f.executor.verifyStopped;
    await assert.rejects(
      f.act(e, "goals.complete", { user_authorized: true, summary: "Verified result." }),
      /stop is verified/,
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
        /stop is verified/,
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
    await assert.rejects(f.registry.mutate("parent", request), /blockers/);
    await assert.rejects(
      f.registry.mutate("foreign", { ...request, requestId: "foreign" }),
      /session/,
    );
    await assert.rejects(
      f.registry.mutate("parent", {
        ...request,
        requestId: "stale",
        expectedEntryRevision: e.revision - 1,
      }),
      /revision/,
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
    await assert.rejects(fenced.mutate("parent", request), /reconciliation/);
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
    /pending questions/,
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
      /Persist failed/,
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
        /Invalid goal continuation/,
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
    await assert.rejects(f.act(entry, "goals.resume"), /budget is still reached/);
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
    await assert.rejects(
      f.act(before.entries[0], "goals.add_task", { text: "Check exact text" }),
      /distinct descriptions/,
    );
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
      /distinct descriptions/,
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
    await assert.rejects(f.registry.refresh(), /distinct descriptions/);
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
    await assert.rejects(f.act(one, "goals.clear"), /Pause child/);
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

test("session, stale revision, idempotency, and in-flight serialization guards", async () => {
  const f = fixture();
  await f.create("one");
  const entry = f.registry.snapshot().entries[0];
  const request = {
    action: "goals.start" as const,
    requestId: "start",
    expectedGoalId: entry.id,
    expectedEntryRevision: entry.revision,
  };
  const [a, b] = await Promise.all([
    f.registry.mutate("parent", request),
    f.registry.mutate("parent", request),
  ]);
  assert.deepEqual(a, b);
  assert.equal(f.launches(), 1);
  await assert.rejects(f.registry.mutate("foreign", request), /session/);
  await assert.rejects(
    f.registry.mutate("parent", { ...request, action: "goals.pause" }),
    /conflict/,
  );
  await assert.rejects(f.act(entry, "goals.pause"), /revision/);
  await assert.rejects(
    f.registry.mutate("parent", {
      action: "goals.create",
      requestId: "bad-create",
      expectedGoalId: null,
      expectedRegistryRevision: 0,
      objective: "bad",
    }),
    /Registry changed/,
  );
  let finish!: () => void;
  f.executor.pause = async () =>
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  const active = f.registry.snapshot().entries[0];
  const pause = f.act(active, "goals.pause");
  await Promise.resolve();
  await Promise.resolve();
  const stale = f.act(active, "goals.clear");
  finish();
  await pause;
  await assert.rejects(stale, /revision/);
  assert.equal(f.registry.snapshot().entries[0].status, "paused");
});

test(
  "metadata round-trip is session-bound, retains cleared history and never emits session " +
    "messages",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "delegated-test-"));
    try {
      const store = delegatedGoalStore("session", root);
      const f = fixture();
      await f.create("kept");
      store.save(f.registry.snapshot());
      assert.deepEqual(store.load(), f.registry.snapshot());
      assert.deepEqual(delegatedGoalStore("other", root).load(), {
        version: 1,
        revision: 0,
        entries: [],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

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
      /budget/,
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
  assert.equal(usage.entries[0].policyRevision, before.entries[0].policyRevision);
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
      const store = delegatedGoalStore("parent", root),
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
        /disk failure/,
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
        /reconciliation/,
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
        /reconciliation/,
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
      const store = delegatedGoalStore("parent", root),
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

test("uncertain failure after launch effect retains the intent", async () => {
  const f = fixture();
  await f.create("Keep ambiguous launches fenced");
  const entry = f.registry.snapshot().entries[0];
  f.executor.start = async () => {
    throw new Error("worker launch outcome is unknown");
  };
  await assert.rejects(f.act(entry, "goals.start"), /outcome is unknown/);
  assert.notEqual(f.registry.blockedReason(entry.id), null);
  assert.equal(f.registry.snapshot().entries[0].status, "paused");
});

test("failed start records the exact launched attempt for intent reconciliation", async () => {
  const f = fixture();
  await f.create("start must reconcile its attempted child");
  const initial = f.registry.snapshot().entries[0];
  const failedChild = {
    taskId: "task:failed-start",
    childId: "child:failed-start:1",
    jobId: "job:failed-start:1",
    attempt: 1,
    model: "fixture",
  };
  f.executor.start = async () => {
    throw new DelegatedGoalLaunchFailure("Worker readiness timed out", failedChild);
  };

  await assert.rejects(f.act(initial, "goals.start"), /readiness timed out/);
  assert.deepEqual(f.registry.snapshot().entries[0].child, failedChild);
  assert.ok(f.registry.blockedReason(initial.id));

  f.executor.observe = async (entry) => {
    assert.deepEqual(entry.child, failedChild);
    return { status: "paused", executionStopped: true, waiting: null };
  };
  f.executor.start = async () => ({ ...failedChild, attempt: 2, childId: "child:retry" });
  const retried = await f.act(f.registry.snapshot().entries[0], "goals.start");
  assert.equal(retried.entries[0].status, "active");
  assert.equal(retried.entries[0].child?.childId, "child:retry");
  assert.equal(f.registry.blockedReason(initial.id), null);
});

test("stale start intent uses the real executor absence verifier", async () => {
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
    async launch() {
      return handle;
    },
    async verifyLaunchAbsent(observed) {
      assert.equal(observed.id, entry.id);
      verified++;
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
  await assert.rejects(f.act(affected, "goals.start"), /spawn status unknown/);
  assert.ok(f.registry.blockedReason());
  await assert.rejects(f.act(f.registry.snapshot().entries[0], "goals.start"), /reconciliation/);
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
    const store = delegatedGoalStore("parent", root);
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
    await assert.rejects(act(registry, affected, "goals.start"), /receipt lost/);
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
    await assert.rejects(act(restored, saved.entries[0], "goals.start"), /reconciliation/);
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
  assert.match(stuck.message, /ECONNREFUSED/);
  assert.match(stuck.message, /Worker pane ownership changed/);
  assert.ok(stuck.message.includes(entry.child!.jobId));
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
    const store = delegatedGoalStore("parent", root),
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
      /spawn status unknown/,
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
      /reconciliation/,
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
    /journal cleanup failed/,
  );
  assert.equal(intent[0].entryId, entry.id);
  assert.ok(registry.blockedReason());
});

test("deterministic execution preflight refusal never poisons pending journal", async () => {
  const f = fixture();
  await f.create("preflight");
  const entry = f.registry.snapshot().entries[0];
  f.executor.executionAvailable = () => false;
  await assert.rejects(f.act(entry, "goals.start"), /preflight refused/);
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
  await assert.rejects(f.act(unavailable, "goals.start"), /observation is unavailable/);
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
  await assert.rejects(f.act(entry, "goals.clear"), /still running/);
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
    await assert.rejects(mutate(action, entry), /persist failed/);
    assert.equal(pending[0].action, action);
    assert.deepEqual(registry.snapshot().entries[0], entry);
    const effects = f.calls.length;
    await assert.rejects(mutate(action, entry), /reconciliation/);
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
  await assert.rejects(resume("while-live"), /reconciliation/);
  assert.ok(restored.blockedReason(entry.id));
  stopped = true;
  const result = await resume("after-stop");
  assert.equal(result.entries[0].status, "active");
  assert.equal(restored.blockedReason(entry.id), null);
});
