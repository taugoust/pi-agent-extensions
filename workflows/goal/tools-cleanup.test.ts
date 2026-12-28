import assert from "node:assert/strict";
import { test } from "node:test";
import { installLocalSubagents } from "../../shared/local-subagents.ts";
import { runGoalCompletionWorkerGate, unreapedWorkerIds } from "./worker-cleanup.ts";

test("goal completion inventory reports only unreaped workers", () => {
  const result = {
    details: {
      groups: [
        {
          job_id: "owned",
          children: [
            { child_id: "finished", reaped: true },
            { child_id: "waiting", reaped: false },
          ],
        },
      ],
      descendants: [{ job_id: "nested", children: [{ child_id: "nested-waiting" }] }],
      background: [{ id: "background-job" }],
    },
  };
  assert.deepEqual(unreapedWorkerIds(result), [
    "owned/waiting",
    "nested/nested-waiting",
    "background-job",
  ]);
  assert.deepEqual(
    unreapedWorkerIds({
      details: { groups: [], descendants: [], background: [] },
    }),
    [],
  );
  assert.equal(unreapedWorkerIds({ isError: true }), undefined);
  assert.equal(unreapedWorkerIds({}), undefined);
});

test("standalone goals work without subagents but managed goals fail closed", async () => {
  const oldManaged = process.env.PI_DEDICATED_GOAL_CHILD;
  delete process.env.PI_DEDICATED_GOAL_CHILD;
  const ctx = { sessionManager: { getSessionId: () => "standalone" } };
  try {
    assert.equal(
      await runGoalCompletionWorkerGate(
        ctx,
        () => "completed",
        (value) => value,
      ),
      "completed",
    );
    process.env.PI_DEDICATED_GOAL_CHILD = "1";
    let completed = false;
    let rejected = false;
    const refused = await runGoalCompletionWorkerGate(
      ctx,
      () => {
        completed = true;
        return true;
      },
      () => {
        rejected = true;
        return false;
      },
    );
    assert.equal(refused, false);
    assert.equal(completed, false);
    assert.equal(rejected, true);
  } finally {
    if (oldManaged === undefined) delete process.env.PI_DEDICATED_GOAL_CHILD;
    else process.env.PI_DEDICATED_GOAL_CHILD = oldManaged;
  }
});

test("goal completion checks authenticated inventory without a subagent tool", async () => {
  const oldManaged = process.env.PI_DEDICATED_GOAL_CHILD;
  const ctx = { sessionManager: { getSessionId: () => "coordinator" } };
  const controller = {
    sessionId: "coordinator",
    async goalCompletionWorkers() {
      return {
        groups: [{ job_id: "coordinator-job", children: [{ child_id: "idle", reaped: false }] }],
        descendants: [],
        background: [],
      };
    },
  };
  const release = installLocalSubagents(controller);
  try {
    process.env.PI_DEDICATED_GOAL_CHILD = "1";
    let completions = 0;
    let rejections = 0;
    await runGoalCompletionWorkerGate(
      ctx,
      () => {
        completions++;
        return "complete";
      },
      (message) => {
        rejections++;
        return message;
      },
    );
    assert.equal(completions, 0);
    assert.equal(rejections, 1);
    controller.goalCompletionWorkers = async () => ({
      groups: [{ job_id: "coordinator-job", children: [{ child_id: "idle", reaped: true }] }],
      descendants: [],
      background: [],
    });
    const accepted = await runGoalCompletionWorkerGate(
      ctx,
      () => {
        completions++;
        return "complete";
      },
      () => {
        rejections++;
        return "rejected";
      },
    );
    assert.equal(accepted, "complete");
    assert.equal(completions, 1);
    assert.equal(rejections, 1);
  } finally {
    release();
    if (oldManaged === undefined) delete process.env.PI_DEDICATED_GOAL_CHILD;
    else process.env.PI_DEDICATED_GOAL_CHILD = oldManaged;
  }
});

test("goals outside delegated coordinators ignore unreaped workers", async () => {
  const oldManaged = process.env.PI_DEDICATED_GOAL_CHILD;
  const ctx = { sessionManager: { getSessionId: () => "main" } };
  const release = installLocalSubagents({
    sessionId: "main",
    async goalCompletionWorkers() {
      return {
        groups: [{ job_id: "main-job", children: [{ child_id: "busy" }] }],
        descendants: [],
        background: [],
      };
    },
  });
  try {
    delete process.env.PI_DEDICATED_GOAL_CHILD;
    assert.equal(
      await runGoalCompletionWorkerGate(
        ctx,
        () => "complete",
        (value) => value,
      ),
      "complete",
    );
  } finally {
    release();
    if (oldManaged === undefined) delete process.env.PI_DEDICATED_GOAL_CHILD;
    else process.env.PI_DEDICATED_GOAL_CHILD = oldManaged;
  }
});
