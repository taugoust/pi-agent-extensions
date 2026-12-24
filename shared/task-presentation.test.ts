import assert from "node:assert/strict";
import { test } from "node:test";
import { taskListText } from "./task-presentation.ts";

test("a foreground task that reported delivered lists its outcome and its id", () => {
  const taskId = "subagent-task-222222222222222222222222";
  const text = taskListText(
    [
      {
        taskId,
        title: "Review the parser",
        attempt: 1,
        status: "completed",
        outcome: "delivered",
      },
    ],
    true,
  );
  assert.ok(text.includes("Reported delivered"), text);
  assert.ok(text.includes(taskId), text);
  assert.ok(!text.includes("undefined"), text);
});
