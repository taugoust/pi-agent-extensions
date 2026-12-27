import assert from "node:assert/strict";
import test from "node:test";
import type { OwnedWorktree } from "../../shared/subagent-worktrees.ts";
import { findMergedPrWorktree } from "./merged-pr-worktree.ts";
import type { GoalPr } from "../../shared/goal-state.ts";

const pr: GoalPr = {
  ref: "github.com/team/project#42",
  url: "https://github.com/team/project/pull/42",
  branch: "feat/session-nix-daemon",
  state: "merged",
  ci: "green",
  checkedAt: 0,
};

function record(repo: string, taskId: string): OwnedWorktree {
  return {
    version: 1,
    ownerSessionId: "owner",
    taskId: `subagent-task-${taskId}`,
    childId: `subagent-child-${taskId}`,
    title: taskId,
    repo,
    commonDir: `${repo}/.git`,
    path: `${repo}/worktree`,
    cwd: `${repo}/worktree`,
    branch: "feat/session-nix-daemon",
    baseCommit: "0".repeat(40),
    includedChanges: false,
    createdAt: "2025-01-01T00:00:00.000Z",
    released: false,
    state: "ready",
  };
}

test("matches the fetch remote for the PR repository, not a same-branch fork", async () => {
  const upstream = record("/repos/project", "a".repeat(24));
  const fork = record("/repos/nix-config", "b".repeat(24));
  const selected = await findMergedPrWorktree([fork, upstream], pr, async (repository) =>
    repository === upstream.repo
      ? ["git@github.com:team/project.git", "https://github.com/fork/project.git"]
      : ["git@github.com:team/nix-config.git"],
  );
  assert.equal(selected, upstream);
});

test("normalizes scp-style, ssh URL, and HTTPS remotes to one identity", async () => {
  const worktree = record("/repos/project", "c".repeat(24));
  const selected = await findMergedPrWorktree([worktree], pr, async () => [
    "https://GITHUB.com/TEAM/PROJECT.git",
    "git@github.com:team/project.git",
    "ssh://git@github.com/team/project.git",
  ]);
  assert.equal(selected, worktree);
});

test("does not match when repository evidence is missing, malformed, or unavailable", async (t) => {
  const worktree = record("/repos/project", "d".repeat(24));
  await t.test("missing", async () => {
    assert.equal(await findMergedPrWorktree([worktree], pr, async () => []), undefined);
  });
  await t.test("malformed", async () => {
    assert.equal(
      await findMergedPrWorktree([worktree], pr, async () => ["not-a-remote"]),
      undefined,
    );
  });
  await t.test("unavailable", async () => {
    assert.equal(
      await findMergedPrWorktree([worktree], pr, async () => {
        throw new Error("Git remote lookup failed");
      }),
      undefined,
    );
  });
});

test("matches a GitLab project with nested namespaces exactly", async () => {
  const nestedPr: GoalPr = {
    ...pr,
    ref: "gitlab.com/group/subgroup/project#42",
  };
  const worktree = record("/repos/nested-project", "3".repeat(24));
  assert.equal(
    await findMergedPrWorktree([worktree], nestedPr, async () => [
      "ssh://git@gitlab.com/group/subgroup/project.git",
    ]),
    worktree,
  );
});

test("does not match repository suffixes, host lookalikes, or nondefault ports", async () => {
  const worktree = record("/repos/project", "4".repeat(24));
  assert.equal(
    await findMergedPrWorktree([worktree], pr, async () => [
      "git@github.com:team/project-fork.git",
      "git@github.com.evil:team/project.git",
    ]),
    undefined,
  );
  assert.equal(
    await findMergedPrWorktree([worktree], pr, async () => [
      "https://github.com:8443/team/project.git",
    ]),
    undefined,
  );
});

test("does not select when multiple owned records match the PR branch and repository", async () => {
  const first = record("/repos/project-one", "e".repeat(24));
  const second = record("/repos/project-two", "f".repeat(24));
  assert.equal(
    await findMergedPrWorktree([first, second], pr, async () => [
      "git@github.com:team/project.git",
    ]),
    undefined,
  );
});

test("does not clean up if another same-branch record has unavailable identity", async () => {
  const match = record("/repos/project", "1".repeat(24));
  const unknown = record("/repos/unknown", "2".repeat(24));
  assert.equal(
    await findMergedPrWorktree([match, unknown], pr, async (repository) =>
      repository === match.repo ? ["git@github.com:team/project.git"] : [],
    ),
    undefined,
  );
});
