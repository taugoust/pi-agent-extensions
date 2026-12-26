// Real GoalRuntime persistence budget regression. No model or session file is needed.
// Usage: node tests/goal-accounting-checkpoints.mjs <installed pi package directory>
import assert from "node:assert/strict";
import test from "node:test";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const sdk = resolve(process.argv[2]);
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": join(sdk, "dist/index.js"),
    "@earendil-works/pi-ai": join(sdk, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(sdk, "node_modules/@earendil-works/pi-tui/dist/index.js"),
    typebox: join(sdk, "node_modules/typebox/build/index.mjs"),
  },
});
const { goalStateFixture } = await import("./goal-state-fixture.mjs");
const projectGoalState = await goalStateFixture(jiti);
const { GoalRuntime } = await jiti.import("../workflows/goal/runtime.ts");
const { createLifetime } = await jiti.import("../shared/runtime-lifetime.ts");
const { loadGoalStateFromSession } = await jiti.import("../workflows/goal/persistence.ts");

test("accounting checkpoints stay within the session size and branch scan budget", () => {
  const entries = [];
  let branchReads = 0;
  const session = {
    getBranch() {
      branchReads++;
      return entries;
    },
  };
  const pi = {
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    events: { on() {}, emit() {} },
  };
  const runtime = Object.assign(new GoalRuntime(pi), { lifetime: createLifetime() });
  runtime.bindWorkflowSession(session);
  const goal = {
    id: "goal-budget",
    text: "A goal with enough retained state to expose repeated snapshots",
    status: "active",
    startedAt: 1,
    updatedAt: 1,
    iteration: 1,
    tokensUsed: 0,
    timeUsedSeconds: 0,
    baselineTokens: 0,
    tasks: Array.from({ length: 30 }, (_, index) => ({
      id: `task-${index}`,
      text: `Retained task ${index} `.repeat(20),
      status: "pending",
    })),
    prs: [],
    checks: [],
  };
  runtime.activeGoal = goal;

  for (let index = 1; index <= 100; index++) {
    goal.tokensUsed = index * 100;
    goal.timeUsedSeconds = index;
    goal.activeStartedAt = 1_000 + index;
    goal.updatedAt = 1_000 + index;
    runtime.persistGoal(goal);
  }

  const bytes = Buffer.byteLength(JSON.stringify(entries));
  const fullSnapshots = projectGoalState(entries).filter(
    (entry) => entry.customType === "goal-state" && entry.data.goal !== null,
  ).length;
  assert.ok(bytes < 40_000, `expected under 40 KB, got ${bytes} bytes`);
  assert.ok(fullSnapshots <= 2, `expected at most two full snapshots, got ${fullSnapshots}`);
  assert.ok(branchReads <= 1, `expected at most one branch scan, got ${branchReads}`);
  assert.equal(goal.revision, 1, "accounting checkpoints do not advance semantic revision");
  const writesBeforeNoop = entries.length;
  runtime.persistGoal(goal);
  assert.equal(entries.length, writesBeforeNoop, "an unchanged Goal writes nothing");
  assert.equal(goal.revision, 1);
  goal.tasks[0].status = "in_progress";
  runtime.persistGoal(goal);
  assert.equal(goal.revision, 2, "a semantic task change advances revision");
  assert.equal(
    projectGoalState(entries).filter(
      (entry) => entry.customType === "goal-state" && entry.data.goal !== null,
    ).length,
    2,
    "a semantic task change writes a full Goal snapshot",
  );
});

test("accounting checkpoints restore branch, clear, reload and legacy state", () => {
  const base = {
    id: "goal-reload",
    text: "Reloaded Goal",
    status: "paused",
    startedAt: 1,
    updatedAt: 2,
    iteration: 1,
    tokensUsed: 10,
    timeUsedSeconds: 5,
    baselineTokens: 0,
  };
  const firstBranch = [
    { type: "custom", customType: "goal-state", data: { goal: base } },
    {
      type: "custom",
      customType: "goal-accounting",
      data: {
        accounting: {
          id: base.id,
          tokensUsed: 300,
          timeUsedSeconds: 25,
          baselineTokens: 2,
          updatedAt: 30,
          text: "Untrusted checkpoint text",
          status: "complete",
          revision: 99,
        },
      },
    },
  ];
  const secondBranch = [
    { type: "custom", customType: "goal-state", data: { goal: { ...base, id: "other" } } },
  ];
  const restored = loadGoalStateFromSession({
    sessionManager: { getBranch: () => firstBranch },
  }).goal;
  assert.equal(restored?.tokensUsed, 300);
  assert.equal(restored?.text, base.text);
  assert.equal(restored?.status, base.status);
  assert.notEqual(restored?.revision, 99);
  assert.equal(
    loadGoalStateFromSession({ sessionManager: { getBranch: () => secondBranch } }).goal
      ?.tokensUsed,
    10,
  );
  assert.equal(
    loadGoalStateFromSession({
      sessionManager: {
        getBranch: () => [
          ...firstBranch,
          { type: "custom", customType: "goal-state", data: { goal: null } },
          firstBranch[1],
        ],
      },
    }).goal,
    undefined,
  );
  const mismatchedCheckpoint = {
    ...firstBranch[1],
    data: { accounting: { ...firstBranch[1].data.accounting, id: "other", tokensUsed: 900 } },
  };
  assert.equal(
    loadGoalStateFromSession({
      sessionManager: { getBranch: () => [firstBranch[0], mismatchedCheckpoint] },
    }).goal?.tokensUsed,
    10,
  );
  const malformedCheckpoint = {
    ...firstBranch[1],
    data: {
      accounting: {
        ...firstBranch[1].data.accounting,
        tokensUsed: -1,
        activeStartedAt: -2,
      },
    },
  };
  assert.equal(
    loadGoalStateFromSession({
      sessionManager: { getBranch: () => [firstBranch[0], malformedCheckpoint] },
    }).goal?.tokensUsed,
    10,
  );
  const nonFiniteCheckpoint = {
    ...firstBranch[1],
    data: {
      accounting: {
        ...firstBranch[1].data.accounting,
        tokensUsed: Number.NaN,
        activeStartedAt: Number.POSITIVE_INFINITY,
      },
    },
  };
  assert.equal(
    loadGoalStateFromSession({
      sessionManager: { getBranch: () => [firstBranch[0], nonFiniteCheckpoint] },
    }).goal?.tokensUsed,
    10,
  );
  const legacy = {
    type: "custom",
    customType: "goals-state",
    data: { goal: { ...base, status: "paused" } },
  };
  assert.equal(
    loadGoalStateFromSession({ sessionManager: { getBranch: () => [legacy] } }).goal?.id,
    base.id,
  );

  const branchA = [{ type: "custom", customType: "goal-state", data: { goal: base } }];
  const selected = { ...base, revision: 4, text: "Selected branch Goal" };
  const branchB = [
    { type: "custom", customType: "goal-state", data: { goal: selected } },
    {
      type: "custom",
      customType: "goal-accounting",
      data: {
        accounting: {
          id: selected.id,
          tokensUsed: selected.tokensUsed,
          timeUsedSeconds: selected.timeUsedSeconds,
          baselineTokens: selected.baselineTokens,
          updatedAt: selected.updatedAt,
        },
      },
    },
  ];
  let currentBranch = branchA;
  const session = { getBranch: () => currentBranch };
  const entries = [];
  const runtime = new GoalRuntime({
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data });
    },
    events: { on() {}, emit() {} },
  });
  runtime.lifetime = createLifetime();
  runtime.bindWorkflowSession(session);
  currentBranch = branchB;
  runtime.resetGoalPersistence(session);
  const branchGoal = structuredClone(selected);
  runtime.activeGoal = branchGoal;
  runtime.persistGoal(branchGoal);
  assert.equal(branchGoal.revision, 4);
  assert.equal(entries.length, 0, "the selected branch checkpoint is already current");
});
