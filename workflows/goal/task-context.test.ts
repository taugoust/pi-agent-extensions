import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GOAL_TASK_CONTEXT_TYPE,
  placeGoalTaskContext,
  type GoalTaskSnapshot,
} from "./task-context.ts";

type Msg = {
  role: string;
  content?: string;
  timestamp: number;
  toolCallId?: string;
  customType?: string;
};

/** Drives model calls the way the context hook does: saved snapshots in, new snapshot saved. */
function session() {
  const saved: GoalTaskSnapshot[] = [];
  return {
    saved,
    call(history: Msg[], current?: { goalId: string; content: string }) {
      const placed = placeGoalTaskContext(history, saved, current);
      if (placed.snapshot) saved.push(placed.snapshot);
      return placed.messages as Msg[];
    },
  };
}

const goalTexts = (request: Msg[]) =>
  request.filter((m) => m.customType === GOAL_TASK_CONTEXT_TYPE).map((m) => m.content);
const isPrefix = (before: Msg[], after: Msg[]) =>
  before.length <= after.length &&
  before.every((m, i) => JSON.stringify(m) === JSON.stringify(after[i]));

test("Goal data only ever adds to the request, so each request extends the previous one", () => {
  const s = session();
  const history: Msg[] = [{ role: "user", content: "start", timestamp: 1 }];
  const requests: Msg[][] = [];
  const data = ["tasks v1", "tasks v1", "tasks v2", "tasks v2", "tasks v3"];
  for (const [turn, content] of data.entries()) {
    const request = s.call(history, { goalId: "g", content });
    requests.push(request);
    // The latest Goal data is always the last one the model sees.
    assert.equal(goalTexts(request).at(-1), content);
    // The model answered with a tool call; its result arrives for the next call.
    history.push(
      { role: "assistant", timestamp: 10 + turn * 2 },
      { role: "toolResult", toolCallId: `call-${turn}`, timestamp: 11 + turn * 2 },
    );
  }
  for (let i = 1; i < requests.length; i++)
    assert.ok(isPrefix(requests[i - 1], requests[i]), `request ${i} rewrote request ${i - 1}`);
  // Unchanged data adds nothing: one copy per distinct value.
  assert.deepEqual(goalTexts(requests.at(-1)!), ["tasks v1", "tasks v2", "tasks v3"]);
});

test("a reload places saved Goal data where it was", () => {
  const s = session();
  const history: Msg[] = [{ role: "user", content: "start", timestamp: 1 }];
  s.call(history, { goalId: "g", content: "a" });
  history.push(
    { role: "assistant", timestamp: 2 },
    { role: "toolResult", toolCallId: "c", timestamp: 3 },
  );
  const before = s.call(history, { goalId: "g", content: "b" });
  const reloaded = placeGoalTaskContext(history, [...s.saved], { goalId: "g", content: "b" });
  assert.equal(reloaded.snapshot, undefined);
  assert.deepEqual(reloaded.messages, before);
});

test("a retried call with new data replaces its own copy instead of stacking", () => {
  const s = session();
  const history: Msg[] = [{ role: "user", content: "start", timestamp: 1 }];
  s.call(history, { goalId: "g", content: "a" });
  const retried = s.call(history, { goalId: "g", content: "b" });
  assert.deepEqual(goalTexts(retried), ["b"]);
});

test("without a Goal, or for another Goal, no Goal data is sent", () => {
  const s = session();
  const history: Msg[] = [{ role: "user", content: "start", timestamp: 1 }];
  s.call(history, { goalId: "old", content: "old data" });
  assert.deepEqual(goalTexts(s.call(history, undefined)), []);
  assert.deepEqual(goalTexts(s.call(history, { goalId: "new", content: "new data" })), [
    "new data",
  ]);
});
