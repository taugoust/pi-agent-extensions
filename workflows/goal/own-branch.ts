import { promises as fs } from "node:fs";
import { basename, dirname } from "node:path";
import { goalWorktreeBranch, worktreeGit } from "../../shared/subagent-worktrees.ts";
import {
  defaultWorktreePath,
  pathEntryExists,
  unresolvableSymlinkAncestor,
} from "../worktree/git.ts";
import { loadWorktreeSettings } from "../worktree/settings.ts";
import type { GoalPr } from "./prs.ts";

/** Marks a clone this module made, so only those are ever removed after a merge. */
const MARKER = "pi.goalClone";

async function gitValue(args: string[], cwd: string, signal?: AbortSignal) {
  try {
    return (await worktreeGit(args, cwd, signal)).trim();
  } catch {
    signal?.throwIfAborted();
    return "";
  }
}
const lines = (value: string) => value.split("\n").filter(Boolean);

/** The remote a Goal branch publishes to, or nothing when the checkout should be kept. */
async function ownBranchRemote(repo: string, signal?: AbortSignal) {
  const branch = await gitValue(["symbolic-ref", "--short", "-q", "HEAD"], repo, signal);
  const remotes = lines(await gitValue(["remote"], repo, signal));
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

/** A free goal branch and clone path, with a readable -2, -3 suffix on collision. */
async function cloneTarget(repo: string, subject: string, remote?: string, signal?: AbortSignal) {
  const settings = await loadWorktreeSettings();
  if (settings.kind === "invalid") throw new Error("Worktree settings are invalid");
  const common = await gitValue(
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    repo,
    signal,
  );
  const main = basename(common) === ".git" ? dirname(common) : repo;
  const base = goalWorktreeBranch(subject);
  for (let index = 1; index <= 32; index++) {
    const branch = index === 1 ? base : `${base}-${index}`;
    const path = defaultWorktreePath(main, branch, settings.effectiveRoot);
    if (unresolvableSymlinkAncestor(path))
      throw new Error(`Unsafe symlink ancestor for Goal checkout: ${path}`);
    const refs = [`refs/heads/${branch}`, ...(remote ? [`refs/remotes/${remote}/${branch}`] : [])];
    let taken = pathEntryExists(path);
    for (const ref of refs)
      taken ||= !!(await gitValue(["rev-parse", "-q", "--verify", ref], repo, signal));
    if (!taken) return { branch, path };
  }
  throw new Error(`No free branch or path for ${base}`);
}

/** Make an ordinary clone on its own branch. Autonomous Drafts refuse linked worktrees. */
async function createGoalClone(
  repo: string,
  subject: string,
  remote: string | undefined,
  signal?: AbortSignal,
) {
  const head = await gitValue(["rev-parse", "HEAD"], repo, signal);
  if (!head) throw new Error(`Repository ${repo} has no commit to start a Goal from`);
  const { branch, path } = await cloneTarget(repo, subject, remote, signal);
  await fs.mkdir(dirname(path), { recursive: true });
  // Hardlinked objects only. Alternates and --shared may be refused by the Draft runtime.
  await worktreeGit(
    ["clone", "--quiet", "--local", "--no-checkout", "--origin", remote ?? "origin", repo, path],
    dirname(path),
    signal,
  );
  const git = (...args: string[]) => worktreeGit(args, path, signal);
  const initial = await gitValue(["symbolic-ref", "--short", "-q", "HEAD"], path, signal);
  await git("checkout", "--quiet", "-b", branch, head);
  if (initial && initial !== branch) await git("branch", "--quiet", "-D", initial);
  // The clone's remote-tracking refs name the source's branches. Replace them.
  const cloned = lines(
    await git("for-each-ref", "--format=%(refname)", `refs/remotes/${remote ?? "origin"}`),
  );
  for (const ref of cloned) await git("update-ref", "--no-deref", "-d", ref);
  if (!remote) {
    await git("remote", "remove", "origin");
  } else {
    // Publish resolves the same forge repository as the source checkout.
    for (const key of ["url", "pushurl"]) {
      await gitValue(["config", "--unset-all", `remote.${remote}.${key}`], path, signal);
      const values = lines(
        await gitValue(["config", "--get-all", `remote.${remote}.${key}`], repo, signal),
      );
      for (const value of values) await git("config", "--add", `remote.${remote}.${key}`, value);
    }
    const tracking = lines(
      await gitValue(
        ["for-each-ref", "--format=%(refname) %(objectname)", `refs/remotes/${remote}`],
        repo,
        signal,
      ),
    );
    for (const row of tracking) {
      const [ref, oid] = row.split(" ");
      if (!ref.endsWith("/HEAD")) await git("update-ref", ref, oid);
    }
    const defaultRef = await gitValue(
      ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`],
      repo,
      signal,
    );
    if (defaultRef) await git("symbolic-ref", `refs/remotes/${remote}/HEAD`, defaultRef);
    // Publish pushes to this branch and opens a PR against the default branch.
    await git("config", `branch.${branch}.remote`, remote);
    await git("config", `branch.${branch}.merge`, `refs/heads/${branch}`);
  }
  await git("config", MARKER, branch);
  return path;
}

/**
 * A Pi Auto Goal on the default branch, or on a branch without upstream, runs on its own
 * goal/<slug> branch in a separate clone, so landing never moves the user's checkout.
 * Other repositories are returned unchanged.
 */
export async function piAutoGoalRepositories(
  repos: string[],
  objective: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const result: string[] = [];
  for (const repo of repos) {
    const own = await ownBranchRemote(repo, signal);
    // Pi Auto needs distinct directory names, so each repository's branch names it.
    const subject = repos.length > 1 ? `${basename(repo)} ${objective}` : objective;
    result.push(own ? await createGoalClone(repo, subject, own.remote, signal) : repo);
  }
  return result;
}

/** The goal branch and head of a clone this module made, when it holds nothing else. */
async function cleanGoalClone(path: string, signal?: AbortSignal) {
  const git = (...args: string[]) => gitValue(args, path, signal);
  const branch = await git("config", "--get", MARKER);
  if (!branch || (await git("symbolic-ref", "--short", "-q", "HEAD")) !== branch) return;
  // An ordinary clone only. A linked worktree shares its repository with others.
  const gitDir = await git("rev-parse", "--path-format=absolute", "--git-dir");
  if (!gitDir || gitDir !== (await git("rev-parse", "--path-format=absolute", "--git-common-dir")))
    return;
  if (gitDir !== `${path}/.git`) return;
  if (await git("status", "--porcelain", "--ignored", "--untracked-files=all")) return;
  const refs = lines(await git("for-each-ref", "--format=%(refname)", "refs/heads", "refs/stash"));
  if (refs.join("\n") !== `refs/heads/${branch}`) return;
  const head = await git("rev-parse", "HEAD");
  return head ? { branch, head } : undefined;
}

/** The clone's head is the head of a merged PR from its goal branch. */
function mergedHead(prs: GoalPr[], clone: { branch: string; head: string }) {
  return prs.some(
    (pr) =>
      pr.state === "merged" && pr.branch === clone.branch && (pr.head ?? pr.headSha) === clone.head,
  );
}

/**
 * Remove the Goal clones whose work is merged. A clone stays unless it is one this module made,
 * is on its goal branch with nothing else in it, and its head is in a merged PR.
 */
export async function removeMergedGoalClones(
  repos: string[],
  prs: GoalPr[],
  signal?: AbortSignal,
): Promise<void> {
  for (const path of repos) {
    try {
      const clone = await cleanGoalClone(path, signal);
      if (clone && mergedHead(prs, clone)) await fs.rm(path, { recursive: true });
    } catch {
      // A clone that can't be checked is kept.
    }
  }
}

/**
 * Remove the Goal clones of a cleared or completed Goal. A clone this module made goes when it
 * has no uncommitted changes and every commit is on a remote or in a merged PR. Returns the
 * clones it kept.
 */
export async function removeFinishedGoalClones(
  repos: string[],
  prs: GoalPr[],
  signal?: AbortSignal,
): Promise<string[]> {
  const kept: string[] = [];
  for (const path of repos) {
    try {
      if (!(await gitValue(["config", "--get", MARKER], path, signal))) continue;
      const clone = await cleanGoalClone(path, signal);
      const unpushed = await worktreeGit(
        ["rev-list", "-n", "1", "HEAD", "--not", "--remotes"],
        path,
        signal,
      );
      if (clone && (mergedHead(prs, clone) || !unpushed.trim()))
        await fs.rm(path, { recursive: true });
      else kept.push(path);
    } catch {
      // A clone that can't be checked is kept.
      kept.push(path);
    }
  }
  return kept;
}
