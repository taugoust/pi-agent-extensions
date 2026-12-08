import assert from "node:assert/strict";
import { test } from "node:test";
import { step } from "./goal-lifecycle-machine.ts";
import type { GoalStatus } from "./goal-model.ts";

const statuses: GoalStatus[] = [
  "active",
  "paused",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
  "cleared",
];

for (const from of statuses) {
  for (const to of statuses) {
    test(`transition ${from} to ${to}`, () => {
      const state = Object.freeze({ status: from, tokensUsed: 0 });
      const result = step(state, { type: "transition", status: to });
      const terminal = from === "complete" || from === "cleared";
      assert.deepEqual(
        result,
        terminal && from !== to
          ? { accepted: false, reason: "terminal" }
          : { accepted: true, status: to },
      );
    });
  }
  test(`edit selection from ${from}`, () => {
    assert.deepEqual(step({ status: from, tokensUsed: 10, tokenBudget: 10 }, { type: "edit" }), {
      accepted: true,
      status: ["paused", "blocked", "usage_limited"].includes(from) ? from : "active",
    });
  });
  for (const override of [false, true]) {
    for (const unfinishedTasks of [[], ["Required task"]]) {
      test(`completion from ${from}, override ${override}, tasks ${unfinishedTasks.length}`, () => {
        const result = step(
          { status: from, tokensUsed: 0 },
          {
            type: "complete",
            unfinishedTasks,
            userOverride: override,
          },
        );
        assert.deepEqual(
          result,
          unfinishedTasks.length && !override
            ? { accepted: false, reason: "unfinished_tasks", tasks: unfinishedTasks }
            : from === "cleared"
              ? { accepted: false, reason: "terminal" }
              : { accepted: true, status: "complete" },
        );
      });
    }
  }
}

for (const tokensUsed of [9, 10, 11]) {
  test(`budget activation at ${tokensUsed}`, () => {
    assert.deepEqual(
      step(
        { status: "paused", tokensUsed, tokenBudget: 10 },
        {
          type: "transition",
          status: "active",
        },
      ),
      { accepted: true, status: tokensUsed >= 10 ? "budget_limited" : "active" },
    );
  });
}

test("transition does not mutate tasks or waiting data", () => {
  const state = Object.freeze({
    status: "active" as const,
    tokensUsed: 0,
    waiting: Object.freeze({ reason: "CI" }),
  });
  const before = JSON.stringify(state);
  step(state, { type: "transition", status: "paused" });
  assert.equal(JSON.stringify(state), before);
});
