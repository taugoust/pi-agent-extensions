import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State } from "./worktree-host-machine.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";
const root = { ownerSessionId: "parent", taskId: "task", childId: "child" };
const state: State = {
  owner: "actor",
  root,
  allowed: [{ ownerSessionId: "nested", taskId: "task", childId: "nested-child" }],
  ownerIds: ["reachable"],
};

test("current owner and cancellation observations", () => {
  for (const owner of ["actor", "other", ""])
    for (const aborted of [true, false])
      assert.equal(
        step(state, { type: "current", observedOwner: owner, aborted }).ok,
        owner === "actor" && !aborted,
      );
  assert.equal(
    step(
      { ...state, owner: "" },
      {
        type: "current",
        observedOwner: "",
        aborted: false,
      },
    ).ok,
    false,
  );
});
test("permission success and rejection preserve the callback error", () => {
  assert.equal(step(state, { type: "permission", outcome: { ok: true } }).ok, true);
  for (const error of [new Error("denied"), undefined, "denied"]) {
    const result = step(state, { type: "permission", outcome: { ok: false, error } });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, error);
  }
});
test("root identity takes precedence over an overlapping descendant", () => {
  const overlapping = { ...state, allowed: [{ ...root, childId: "new-child" }] };
  for (const childId of [root.childId, "new-child"]) {
    const result = step(overlapping, {
      type: "admit-record",
      subjectOwner: root.ownerSessionId,
      task: root.taskId,
      manifest: true,
      record: { ...root, childId } as OwnedWorktree,
    });
    assert.equal(result.ok, childId === root.childId);
  }
});
test("admission keeps exact task and child identities with linked checkouts", () => {
  for (const subjectOwner of ["actor", "parent", "nested", "reachable", "unrelated"])
    for (const manifest of [true, false])
      for (const task of ["task", "other-task"]) {
        const permitted =
          subjectOwner === "actor" ||
          (manifest &&
            (subjectOwner === "reachable" ||
              (["parent", "nested"].includes(subjectOwner) && task === "task")));
        assert.equal(
          step(state, { type: "admit-owner", subjectOwner, task, manifest }).ok,
          permitted,
        );
        for (const childId of ["child", "nested-child", "replaced"]) {
          const record = {
            ownerSessionId: subjectOwner,
            taskId: task,
            childId,
            cwd: "/linked/worker",
            path: "/linked/worker",
            repo: "/linked/harness",
            commonDir: "/repo/.git",
          } as OwnedWorktree;
          const exactChild = subjectOwner === "parent" ? "child" : "nested-child";
          const exact = manifest && task === "task" && ["parent", "nested"].includes(subjectOwner);
          assert.equal(
            step(state, { type: "admit-record", subjectOwner, task, manifest, record }).ok,
            permitted && (!exact || childId === exactChild),
          );
        }
        assert.equal(step(state, { type: "admit-record", subjectOwner, task, manifest }).ok, false);
      }
});
