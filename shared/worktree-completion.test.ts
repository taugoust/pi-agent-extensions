import test from "node:test";
import assert from "node:assert/strict";
import {
  markWorktreeComplete,
  cleanupCompletedWorktree,
  requestMergedPrCleanup,
  validateWorktreeCompletion,
  type CompletionHost,
  type CompletionInspection,
  type WorktreeCompletion,
} from "./worktree-completion.ts";
function fixture() {
  let marker: WorktreeCompletion | undefined;
  let removed = 0,
    deleted = 0,
    cleanupAllowed = true;
  const state: CompletionInspection = {
    owned: true,
    released: true,
    retained: false,
    active: false,
    remainingFiles: false,
    identityChanged: false,
    worktreeExists: true,
    branchOid: "a".repeat(40),
  };
  const host: CompletionHost = {
    exclusive: async (_o, _t, action) => action(),
    authorize: async () => ({ ownerSessionId: "owner", actorSessionId: "coordinator" }),
    load: async () => marker && structuredClone(marker),
    save: async (value) => {
      marker = structuredClone(value);
    },
    inspect: async () => ({ ...state }),
    authorizeCleanup: async () => {
      if (!cleanupAllowed) throw new Error("Cleanup permission changed");
    },
    removeWorktree: async () => {
      removed++;
      state.worktreeExists = false;
    },
    deleteBranch: async (_o, _t, oid) => {
      assert.equal(state.branchOid, oid);
      deleted++;
      state.branchOid = undefined;
    },
    commitMerged: async (_o, _t, oid, head) => oid === head,
  };
  return {
    host,
    state,
    counts: () => ({ removed, deleted }),
    marker: () => marker,
    allowCleanup: (allowed: boolean) => {
      cleanupAllowed = allowed;
    },
  };
}
test("explicit completion is required and completion alone never deletes", async () => {
  const f = fixture();
  await assert.rejects(cleanupCompletedWorktree(f.host, "task"));
  const first = await markWorktreeComplete(f.host, "task", "Reviewed outcome");
  f.state.branchOid = "b".repeat(40);
  assert.deepEqual(await markWorktreeComplete(f.host, "task", "again"), first);
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
  const blocked = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(blocked.phase, "marked");
  assert.ok(blocked.blockedReason);
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
});
test("merged cleanup refreshes an advanced tip only after its current commits merge", async () => {
  const f = fixture();
  f.state.branchName = "feature/fixture";
  f.state.branchIdentity = "c".repeat(64);
  await markWorktreeComplete(f.host, "task", "Reviewed");
  await requestMergedPrCleanup(f.host, "task", {
    goalId: "goal",
    repository: "github.com/o/r",
    ref: "github.com/o/r#1",
    branch: "feature/fixture",
    head: "a".repeat(40),
  });
  f.state.branchOid = "b".repeat(40);
  f.state.branchIdentity = "d".repeat(64);
  let merged = false;
  f.host.commitMerged = async (_owner, _task, oid, head) => {
    if (head) return oid === "a".repeat(40);
    return merged && oid === "b".repeat(40);
  };
  assert.ok((await cleanupCompletedWorktree(f.host, "task")).blockedReason);
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
  merged = true;
  const result = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(result.phase, "cleaned");
  assert.equal(result.branchOid, "b".repeat(40));
  assert.deepEqual(f.counts(), { removed: 1, deleted: 1 });
});
test("merged cleanup never adopts an unrelated replacement branch", async () => {
  const f = fixture();
  f.state.branchName = "feature/fixture";
  await markWorktreeComplete(f.host, "task", "Reviewed");
  await requestMergedPrCleanup(f.host, "task", {
    goalId: "goal",
    repository: "github.com/o/r",
    ref: "github.com/o/r#1",
    branch: "feature/fixture",
    head: "a".repeat(40),
  });
  f.state.branchOid = "b".repeat(40);
  f.host.commitMerged = async (_owner, _task, oid, head) =>
    !(oid === "a".repeat(40) && head === "b".repeat(40));
  const result = await cleanupCompletedWorktree(f.host, "task");
  assert.ok(result.blockedReason);
  assert.equal(result.branchOid, "a".repeat(40));
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
});
test("completion adopts exact cleaned reap identity after the checkout is gone", async () => {
  const f = fixture();
  const snapshot = {
    phase: "cleaned" as const,
    branchOid: "a".repeat(40),
    branchIdentity: "c".repeat(64),
    branchName: "feature/fixture",
    branchFsType: "ext4",
  };
  f.state.worktreeExists = false;
  f.state.branchIdentity = snapshot.branchIdentity;
  f.state.branchName = snapshot.branchName;
  f.state.branchFsType = snapshot.branchFsType;
  f.state.reap = snapshot;

  const marker = await markWorktreeComplete(f.host, "task", "PR merged: fixture");
  assert.equal(marker.branchOid, snapshot.branchOid);
  assert.equal(marker.branchIdentity, snapshot.branchIdentity);
  assert.equal(marker.branchName, snapshot.branchName);
  assert.equal(marker.branchFsType, snapshot.branchFsType);
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
});
test("completion adopts exact legacy reap fingerprints", async () => {
  const f = fixture();
  const snapshot = {
    phase: "cleaned" as const,
    branchOid: "a".repeat(40),
    branchIdentity: "c".repeat(64),
  };
  f.state.worktreeExists = false;
  f.state.branchIdentity = snapshot.branchIdentity;
  f.state.reap = snapshot;
  const marker = await markWorktreeComplete(f.host, "task", "PR merged: fixture");
  assert.equal(marker.branchOid, snapshot.branchOid);
  assert.equal(marker.branchIdentity, snapshot.branchIdentity);
  assert.equal(marker.branchName, undefined);
  assert.equal(marker.branchFsType, undefined);

  const absent = fixture();
  absent.state.worktreeExists = false;
  absent.state.branchOid = undefined;
  absent.state.reap = { phase: "cleaned", branchOid: "d".repeat(40) };
  const absentMarker = await markWorktreeComplete(absent.host, "task", "PR merged: fixture");
  assert.equal(absentMarker.branchOid, "d".repeat(40));
  assert.equal(absentMarker.branchIdentity, undefined);
});
test("completion refuses an incomplete or changed live reap branch identity", async () => {
  for (const change of [
    { branchIdentity: undefined },
    { branchIdentity: "not-a-fingerprint" },
    { branchIdentity: "d".repeat(64) },
    { branchOid: "b".repeat(40), branchIdentity: "c".repeat(64) },
  ]) {
    const f = fixture();
    f.state.worktreeExists = false;
    f.state.branchIdentity = "c".repeat(64);
    f.state.reap = {
      phase: "cleaned",
      branchOid: "a".repeat(40),
      branchIdentity: "c".repeat(64),
      ...change,
    };
    await assert.rejects(markWorktreeComplete(f.host, "task", "PR merged: fixture"));
  }
});
test("completion refuses unsafe cleaned reap evidence", async () => {
  for (const change of [
    { retained: true },
    { active: true },
    { released: false },
    { identityChanged: true },
    { remainingFiles: true },
    { worktreeExists: true, identityChanged: true },
  ] as const) {
    const f = fixture();
    f.state.worktreeExists = false;
    f.state.branchIdentity = "c".repeat(64);
    f.state.reap = {
      phase: "cleaned",
      branchOid: "a".repeat(40),
      branchIdentity: "c".repeat(64),
    };
    Object.assign(f.state, change);
    await assert.rejects(markWorktreeComplete(f.host, "task", "PR merged: fixture"));
  }
});
test("cleanup is ordered, durable and idempotent", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "Reviewed");
  const remove = f.host.removeWorktree;
  f.host.removeWorktree = async (...args) => {
    assert.equal(f.marker()?.phase, "removal-pending");
    await remove(...args);
  };
  assert.equal((await cleanupCompletedWorktree(f.host, "task")).phase, "cleaned");
  await cleanupCompletedWorktree(f.host, "task");
  assert.deepEqual(f.counts(), { removed: 1, deleted: 1 });
});
for (const key of ["retained", "active", "remainingFiles", "identityChanged"] as const) {
  test(`${key} blocks cleanup without losing completion`, async () => {
    const f = fixture();
    await markWorktreeComplete(f.host, "task", "Reviewed");
    f.state[key] = true;
    const result = await cleanupCompletedWorktree(f.host, "task");
    assert.equal(result.phase, "marked");
    assert.ok(result.blockedReason);
    assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
  });
}
test("changed Goal permission at the removal barrier prevents deletion", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "PR merged");
  const save = f.host.save;
  f.host.save = async (marker) => {
    await save(marker);
    if (marker.phase === "removal-pending") f.allowCleanup(false);
  };
  const result = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(result.phase, "removal-pending");
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
});
test("activity arising during durable intent write blocks removal", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "Reviewed");
  const save = f.host.save;
  f.host.save = async (m) => {
    await save(m);
    if (m.phase === "removal-pending") f.state.active = true;
  };
  const result = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(result.phase, "removal-pending");
  assert.equal(f.counts().removed, 0);
});
test("failure after removal retains recoverable metadata and retries branch deletion", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "Reviewed");
  const save = f.host.save;
  let fail = true;
  f.host.save = async (m) => {
    if (m.phase === "worktree-removed" && fail) {
      fail = false;
      throw new Error("disk failure");
    }
    await save(m);
  };
  const first = await cleanupCompletedWorktree(f.host, "task");
  assert.notEqual(first.phase, "cleaned");
  assert.equal(f.counts().removed, 1);
  assert.equal(f.counts().deleted, 0);
  assert.equal((await cleanupCompletedWorktree(f.host, "task")).phase, "cleaned");
  assert.deepEqual(f.counts(), { removed: 1, deleted: 1 });
});
test("path reuse after removal blocks deletion", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "Reviewed");
  f.host.removeWorktree = async () => {
    f.state.worktreeExists = true;
  };
  const result = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(result.phase, "worktree-removed");
  assert.equal(f.counts().deleted, 0);
});
const intent = {
  goalId: "goal",
  ref: "github.com/o/r#1",
  repository: "github.com/o/r",
  branch: "feature/fixture",
};
test("an old merged PR record without a head still loads and learns the head", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "PR merged");
  const old = await requestMergedPrCleanup(f.host, "task", intent);
  validateWorktreeCompletion(old, "owner", "task");
  assert.equal(old.mergedPr?.head, undefined);
  const head = "a".repeat(40);
  const learned = await requestMergedPrCleanup(f.host, "task", { ...intent, head });
  assert.equal(learned.mergedPr?.head, head);
  assert.equal(f.marker()?.mergedPr?.head, head);
  const unchanged = await requestMergedPrCleanup(f.host, "task", intent);
  assert.equal(unchanged.mergedPr?.head, head);
  await assert.rejects(requestMergedPrCleanup(f.host, "task", { ...intent, head: "b".repeat(40) }));
  await assert.rejects(requestMergedPrCleanup(f.host, "task", { ...intent, head: "not-a-commit" }));
});
test("automatic cleanup keeps the checkout and branch until all commits merge", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "PR merged");
  await requestMergedPrCleanup(f.host, "task", { ...intent, head: "c".repeat(40) });
  const kept = await cleanupCompletedWorktree(f.host, "task");
  assert.equal(kept.phase, "marked");
  assert.ok(kept.blockedReason);
  assert.deepEqual(f.counts(), { removed: 0, deleted: 0 });
});
test("cleanup without a merged PR does not ask whether the branch merged", async () => {
  const f = fixture();
  await markWorktreeComplete(f.host, "task", "Reviewed");
  f.host.commitMerged = async () => assert.fail("commitMerged was called");
  assert.equal((await cleanupCompletedWorktree(f.host, "task")).phase, "cleaned");
});
