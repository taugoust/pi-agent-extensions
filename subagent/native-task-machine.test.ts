import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NativeTaskStore, createTaskId } from "./resume.ts";
import { step, type Event } from "./native-task-machine.ts";
import type { NativeTaskRecord } from "./resume.ts";

test("separate linked harness and worker worktrees retain the worker session cwd", async () => {
  const root = mkdtempSync(join(tmpdir(), "native-task-worktrees-"));
  const originalCwd = process.cwd();
  const harness = join(root, "harness");
  const worker = join(root, "worker");
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
      stdio: "pipe",
    });
  try {
    git("init", "--bare", join(root, "repo"));
    const tree = git("--git-dir", join(root, "repo"), "mktree").toString().trim();
    const commit = git(
      "--git-dir",
      join(root, "repo"),
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit-tree",
      tree,
      "-m",
      "initial",
    )
      .toString()
      .trim();
    git("--git-dir", join(root, "repo"), "worktree", "add", "--detach", harness, commit);
    git("--git-dir", join(root, "repo"), "worktree", "add", "--detach", worker, commit);
    process.chdir(harness);
    const store = new NativeTaskStore(join(root, "tasks"));
    const id = createTaskId();
    await store.create("owner", id, { task: "test", cwd: worker }, childId);
    await store.finish("owner", id, childId);
    const resumed = await store.beginResume("owner", id, next);
    assert.equal(resumed.spec.cwd, worker);
    assert.equal(process.cwd(), harness);
  } finally {
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  }
});

const childId = `subagent-child-${"a".repeat(24)}`;
const next = `subagent-child-${"b".repeat(24)}`;
const record: NativeTaskRecord = {
  version: 1,
  taskId: "task",
  ownerSessionId: "owner",
  sessionId: "session",
  spec: { task: "test", cwd: "/worker-worktree" },
  state: "running",
  attempt: 1,
  childId,
  ownerPid: 1,
  ownerToken: "owner-token",
  createdAt: "0",
  updatedAt: "0",
  history: [],
};
const resume: Event = {
  type: "resume",
  childId: next,
  sessionValid: true,
  childBlocked: false,
  ownerMatches: false,
  now: 20_000,
  timestamp: "1",
  ownerPid: 2,
  ownerToken: "new-token",
};
const verify: Event = {
  type: "verify",
  childId,
  attempt: 1,
  childBlocked: false,
  ownerMatches: false,
  now: 20_000,
};

test("create and reconstruct exact owner without mutating input", () => {
  assert.deepEqual(step(undefined, { type: "create", record }).state, record);
  assert.equal(step(record, { type: "read", owner: "owner", taskId: "task" }).error, undefined);
  for (const event of [
    { type: "read", owner: "foreign", taskId: "task" },
    { type: "read", owner: "owner", taskId: "other" },
  ] as Event[])
    assert.ok(step(record, event).error);
  assert.ok(step(undefined, verify).error);
});
test("admission and invalid boundary observations reject through step", () => {
  assert.equal(step(undefined, { type: "admit-resume", childId: next }).error, undefined);
  assert.ok(step(undefined, { type: "admit-resume", childId: "bad" }).error);
  const invalid = step(record, { type: "invalid", error: "invalid boundary" });
  assert.ok(invalid.error);
  assert.equal(invalid.save, false);
  assert.deepEqual(invalid.state, record);
});
test("synchronous resume acquisition admits exactly one successor", () => {
  const idle = { ...record, state: "idle" as const };
  const winner = step(idle, resume);
  assert.equal(winner.error, undefined);
  const loser = step(winner.state, { ...resume, childId, ownerMatches: true });
  assert.ok(loser.error);
  assert.equal(loser.save, false);
  assert.deepEqual(loser.state, winner.state);
  assert.equal(winner.state!.attempt, 2);
});
test("bind only the running exact child", () => {
  const bound = step(record, { type: "bind", childId, pid: 3, token: "child" });
  assert.equal(bound.state!.childPid, 3);
  assert.equal(record.childPid, undefined);
  for (const state of [record, { ...record, state: "idle" as const }])
    assert.ok(step(state, { type: "bind", childId: next, pid: 3 }).error);
  assert.ok(step({ ...record, state: "idle" }, { type: "bind", childId, pid: 3 }).error);
});
test("finish current, stale and previous attempt with bounded history and context", () => {
  const event: Event = {
    type: "finish",
    childId,
    now: "1",
    info: { contextTokens: 80, contextWindow: 100, summary: "x".repeat(2001) },
  };
  const finished = step(record, event).state!;
  assert.equal(finished.state, "idle");
  assert.equal(finished.checkpointed, true);
  assert.equal(finished.latestSummary!.length, 2000);
  assert.equal(record.history.length, 0);
  let current = finished;
  for (let i = 0; i < 40; i++) current = step(current, event).state!;
  assert.equal(current.history.length, 32);
  assert.equal(step(record, { ...event, childId: next }).save, false);
  const resumed = step(finished, resume).state!;
  assert.equal(step(resumed, event).save, false);
  assert.equal(
    step(record, { ...event, info: { contextTokens: -1 } }).state!.contextTokens,
    undefined,
  );
});
test("verify exact attempt, owner, child and grace", () => {
  assert.ok(step(record, { ...verify, attempt: 2 }).error);
  assert.ok(step(record, { ...verify, childId: next }).error);
  assert.ok(step(record, { ...verify, ownerMatches: true }).error);
  const grace = step(record, verify);
  assert.equal(grace.save, true);
  assert.equal(grace.state!.recoveryAfter, 30000);
  assert.ok(step(grace.state, verify).error);
  assert.equal(step(grace.state, { ...verify, now: 30000 }).error, undefined);
  const idle = { ...record, state: "idle" as const };
  assert.ok(step(idle, { ...verify, childBlocked: true }).error);
  assert.equal(step(idle, verify).save, false);
});
test("resume rejects unsafe attempts then clears old identities", () => {
  for (const event of [
    { ...resume, childId: "bad" },
    { ...resume, sessionValid: false },
    { ...resume, childBlocked: true },
    { ...resume, ownerMatches: true },
  ])
    assert.ok(step(record, event).error);
  const grace = step(record, resume);
  assert.equal(grace.save, true);
  assert.ok(grace.error);
  assert.ok(step(grace.state, resume).error);
  const result = step(
    { ...grace.state!, childPid: 3, childToken: "old" },
    { ...resume, now: 30000 },
  );
  assert.equal(result.error, undefined);
  assert.equal(result.state!.attempt, 2);
  assert.equal(result.state!.childId, next);
  assert.equal(result.state!.childPid, undefined);
  assert.equal(result.state!.recoveryAfter, undefined);
  assert.equal(result.state!.spec.cwd, "/worker-worktree");
  assert.equal(step({ ...record, state: "idle" }, resume).error, undefined);
});
