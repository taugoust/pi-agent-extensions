import { test } from "node:test";
import assert from "node:assert/strict";
const { recordedWorktreeName, recordedWorktreeOwner } = await import("./subagent-worktrees.ts");
const owner = {
  ownerSessionId: "parent",
  taskId: `subagent-task-${"1".repeat(24)}`,
  childId: `subagent-child-${"2".repeat(24)}`,
  title: "Please implement everything",
  commonDir: "/repo/.git",
  physicalIdentity: { dev: "1", ino: "2", birthtimeMs: "3" },
};
test("new explicit names use existing canonical policy, never instructions", () => {
  assert.equal(recordedWorktreeName({ displayName: "Parser Review" }), "Parser Review");
  assert.equal(recordedWorktreeName({ name: "parser-review" }), "parser review");
  assert.equal(recordedWorktreeName({ task: "Please implement everything" }), undefined);
  assert.equal(
    recordedWorktreeName({ displayName: "one two three four five" }),
    "one two three four",
  );
});
test("legacy and malformed names omit name; resumed recorded child is exact", () => {
  assert.deepEqual(recordedWorktreeOwner(owner), {
    ownerSessionId: owner.ownerSessionId,
    taskId: owner.taskId,
    childId: owner.childId,
  });
  assert.equal(
    recordedWorktreeOwner({ ...owner, canonicalDisplayName: "one two three four five" })
      .canonicalDisplayName,
    "one two three four",
  );
  assert.equal(
    recordedWorktreeOwner({ ...owner, canonicalDisplayName: " \u0000 " }).canonicalDisplayName,
    undefined,
  );
  const resumed = {
    ...owner,
    childId: `subagent-child-${"3".repeat(24)}`,
    canonicalDisplayName: "Parser Review",
  };
  assert.equal(recordedWorktreeOwner(resumed).childId, resumed.childId);
  assert.equal(recordedWorktreeOwner(resumed).canonicalDisplayName, "Parser Review");
});
