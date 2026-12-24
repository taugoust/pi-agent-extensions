import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import {
  goalWorktreeBranch,
  provisionWorktrees,
  releaseWorktree,
  worktreeGit,
  type WorktreeInfo,
} from "../../shared/subagent-worktrees.ts";

async function gitValue(args: string[], cwd: string, signal?: AbortSignal) {
  try {
    return (await worktreeGit(args, cwd, signal)).trim();
  } catch {
    signal?.throwIfAborted();
    return "";
  }
}

/** The remote a Goal branch publishes to, or nothing when the checkout should be kept. */
async function ownBranchRemote(repo: string, signal?: AbortSignal) {
  const branch = await gitValue(["symbolic-ref", "--short", "-q", "HEAD"], repo, signal);
  const remotes = (await gitValue(["remote"], repo, signal)).split("\n").filter(Boolean);
  const fallback = remotes.length === 1 ? remotes[0] : remotes.find((name) => name === "origin");
  if (!branch) return { remote: fallback };
  const remote = await gitValue(["config", "--get", `branch.${branch}.remote`], repo, signal);
  const merge = await gitValue(["config", "--get", `branch.${branch}.merge`], repo, signal);
  if (!remote || remote === "." || !merge) return { remote: fallback };
  // Only the local remote HEAD is read. The forge is never asked.
  const head = await gitValue(["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`], repo, signal);
  const prefix = `refs/remotes/${remote}/`;
  if (head.startsWith(prefix) && merge === `refs/heads/${head.slice(prefix.length)}`)
    return { remote };
  return undefined;
}

/**
 * A Pi Auto Goal on the default branch, or on a branch without upstream, runs on its own
 * goal/<slug> branch in an owned harness worktree, so landing never moves the user's checkout.
 * Other repositories are returned unchanged.
 */
export async function piAutoGoalRepositories(
  repos: string[],
  objective: string,
  owner: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result: string[] = [];
  for (const repo of repos) {
    const own = await ownBranchRemote(repo, signal);
    if (!own) {
      result.push(repo);
      continue;
    }
    // Pi Auto needs distinct directory names, so each repository's branch names it.
    const subject = repos.length > 1 ? `${basename(repo)} ${objective}` : objective;
    const suffix = () => randomBytes(12).toString("hex");
    const child = {
      taskId: `subagent-task-${suffix()}`,
      childId: `subagent-child-${suffix()}`,
      spec: {
        task: objective,
        cwd: repo,
        // The Goal starts from the commit. Uncommitted changes stay in the user's checkout.
        worktree: { branch: goalWorktreeBranch(subject), changes: "exclude" as const },
        worktreeInfo: undefined as WorktreeInfo | undefined,
      },
    };
    await provisionWorktrees([child], owner, signal, () => true);
    // No worker holds the worktree. The record stays owned for merged-PR completion.
    await releaseWorktree(owner, child.taskId, child.childId);
    const info = child.spec.worktreeInfo!;
    if (own.remote) {
      // Publish pushes to this branch and opens a PR against the default branch.
      await worktreeGit(["config", `branch.${info.branch}.remote`, own.remote], info.path, signal);
      await worktreeGit(
        ["config", `branch.${info.branch}.merge`, `refs/heads/${info.branch}`],
        info.path,
        signal,
      );
    }
    result.push(info.path);
  }
  return result;
}
