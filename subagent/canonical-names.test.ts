import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutSubagentNames, subagentResultPresentation } from "./tui-names.ts";

test("terminal presentation preserves arbitrary worker answers and fallback payloads", () => {
  const group = {
    job_id: "subagent-job-internal",
    mode: "parallel",
    children: [
      {
        child: 1,
        child_id: "child-one",
        task_id: "task-one",
        displayName: "Old Name",
        task: "Urgent instructions",
        attempt: 1,
      },
      {
        child: 2,
        child_id: "child-two",
        task_id: "task-two",
        displayName: "Other Name",
        task: "Other work",
        attempt: 1,
      },
    ],
  };
  const answer = "Real answer with task-one as data.";
  const body =
    "subagent-job-internal completed\n1. child-one task_id=task-one completed\n" +
    answer +
    "\n2. Other Name completed";
  const text = subagentResultPresentation(body, group, (child) =>
    child.child_id === "child-one" ? "New Canonical Name" : undefined,
  );
  assert.ok(text.includes(answer));
  assert.equal(
    subagentResultPresentation("Worker answer", undefined, () => undefined),
    "Worker answer",
  );
});

test(
  "bridge-independent dispatch strips both naming fields " + "without mutating nested requests",
  () => {
    const params = {
      displayName: "Root Work",
      name: "root",
      tasks: [{ displayName: "Parser Review", name: "parser", task: "Work" }],
    };
    assert.deepEqual(withoutSubagentNames(params), { tasks: [{ task: "Work" }] });
    assert.equal(params.tasks[0].displayName, "Parser Review");
  },
);
