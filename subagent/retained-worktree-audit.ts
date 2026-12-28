import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { ownedWorktrees, worktreeGit } from "../shared/subagent-worktrees.ts";
import type { WorktreeInfo } from "../shared/worktree-contract.ts";
import { atomicPrivateJson, readPrivateJson } from "./tui-worker-store.ts";

type Worker = {
  childId: string;
  taskId: string;
  attempt: number;
  activityCwd?: string;
  spec: { cwd: string; worktreeInfo?: WorktreeInfo };
};
type Audit = {
  groupId: string;
  owner: string;
  childId: string;
  taskId: string;
  attempt: number;
  at: string;
  path?: string;
  branch?: string;
  baseCommit?: string;
  worktreeIdentity?: string;
  repo?: string;
  commonDir?: string;
  repoIdentity?: string;
  commonIdentity?: string;
  pathAbsent: boolean;
  branchAbsent: boolean;
  result: "gone" | "path-present" | "branch-present" | "unavailable-or-ambiguous";
};
// A bounded, private journal survives worker deletion. Older entries never authorize cleanup.
const MAX_AUDITS = 512;
const sameWorker = (a: Audit, b: Audit) =>
  a.groupId === b.groupId &&
  a.owner === b.owner &&
  a.childId === b.childId &&
  a.taskId === b.taskId &&
  a.attempt === b.attempt;
const canonical = (path: string) => isAbsolute(path) && resolve(path) === path;
const identity = (path: string) => {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path)
    throw new Error("Ambiguous retained repository directory");
  return `${info.dev}:${info.ino}`;
};
/** Missing ancestors count as absence, but symlinks, permission errors and ENOTDIR do not. */
function checkoutAbsent(path: string): boolean {
  if (!canonical(path)) throw new Error("Invalid retained checkout path");
  const ancestors = [path];
  while (dirname(ancestors[0]) !== ancestors[0]) ancestors.unshift(dirname(ancestors[0]));
  for (const ancestor of ancestors) {
    try {
      const info = lstatSync(ancestor);
      if (info.isSymbolicLink() || (ancestor !== path && !info.isDirectory()))
        throw new Error("Ambiguous retained checkout ancestor");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
  return false;
}

/** Read-only substitute for a MISSING cleanup receipt. Never accepts an unresolved receipt. */
export async function auditMissingWorktreeCleanup(
  root: string,
  group: { id: string; owner: string },
  child: Worker,
): Promise<boolean> {
  const journal = join(root, ".group-retention-worktree-audit.json");
  let entries: Audit[] = [];
  try {
    const saved = readPrivateJson(journal) as any;
    if (saved.version !== 1 || !Array.isArray(saved.entries) || saved.entries.length > MAX_AUDITS)
      return false;
    entries = saved.entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const audit: Audit = {
    groupId: group.id,
    owner: group.owner,
    childId: child.childId,
    taskId: child.taskId,
    attempt: child.attempt ?? 1,
    at: new Date().toISOString(),
    pathAbsent: false,
    branchAbsent: false,
    result: "unavailable-or-ambiguous",
  };
  try {
    const info = child.spec.worktreeInfo;
    if (
      !info ||
      !canonical(info.path) ||
      [child.spec.cwd, ...(child.activityCwd === undefined ? [] : [child.activityCwd])].some(
        (cwd) => !canonical(cwd) || (cwd !== info.path && !cwd.startsWith(info.path + sep)),
      )
    )
      throw new Error("Missing or inconsistent recorded checkout identity");
    audit.path = info.path;
    audit.branch = info.branch;
    audit.baseCommit = info.baseCommit;
    audit.worktreeIdentity =
      info.identity === undefined
        ? undefined
        : JSON.stringify([
            info.identity.ownerSessionId,
            info.identity.taskId,
            info.identity.childId,
          ]);
    const tuple = { ownerSessionId: group.owner, taskId: child.taskId, childId: child.childId };
    const related = (await ownedWorktrees()).filter((record) =>
      [record, ...(record.borrowers ?? [])].some(
        (user) =>
          user.ownerSessionId === tuple.ownerSessionId &&
          user.taskId === tuple.taskId &&
          user.childId === tuple.childId,
      ),
    );
    if (
      related.some(
        (record) =>
          record.path !== info.path ||
          record.branch !== info.branch ||
          record.baseCommit !== info.baseCommit ||
          (info.identity !== undefined &&
            (record.ownerSessionId !== info.identity.ownerSessionId ||
              record.taskId !== info.identity.taskId ||
              record.childId !== info.identity.childId)),
      )
    )
      throw new Error("Additional recorded checkouts need cleanup proof");
    const matches = related;
    // Existing GC may prune the registry after a successful check. Reuse only its recorded
    // repository identity, NEVER the old result. Recheck both the checkout and branch below.
    const previous = entries.find(
      (entry) =>
        sameWorker(entry, audit) &&
        entry.result === "gone" &&
        entry.path === info.path &&
        entry.branch === info.branch &&
        entry.baseCommit === info.baseCommit &&
        entry.worktreeIdentity === audit.worktreeIdentity,
    );
    if (matches.length > 1 || (!matches.length && !previous))
      throw new Error("Owning repository is not uniquely recorded");
    const source = matches[0] ?? previous!;
    const repo = source.repo!;
    const commonDir = source.commonDir!;
    if (!canonical(repo) || !canonical(commonDir))
      throw new Error("Invalid recorded repository path");
    audit.repo = repo;
    audit.commonDir = commonDir;
    audit.repoIdentity = identity(repo);
    audit.commonIdentity = identity(commonDir);
    if (
      !matches.length &&
      (previous!.repoIdentity !== audit.repoIdentity ||
        previous!.commonIdentity !== audit.commonIdentity)
    )
      throw new Error("Previously checked repository was replaced");
    const observedCommon = (
      await worktreeGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo)
    ).trim();
    const observedRoot = (await worktreeGit(["rev-parse", "--show-toplevel"], repo)).trim();
    if (observedCommon !== commonDir || observedRoot !== repo)
      throw new Error("Recorded repository no longer matches Git");
    await worktreeGit(["check-ref-format", `refs/heads/${info.branch}`], repo);
    if (!/^[a-f0-9]{40,64}$/.test(info.baseCommit)) throw new Error("Invalid recorded base commit");
    audit.pathAbsent = checkoutAbsent(info.path);
    if (!audit.pathAbsent) audit.result = "path-present";
    else {
      // A successful enumeration, not a failed Git invocation, proves branch absence.
      const refs = await worktreeGit(
        ["for-each-ref", "--format=%(refname)", `refs/heads/${info.branch}`],
        repo,
      );
      // Git can omit a broken loose ref from enumeration. Such a ref is ambiguous, not gone.
      audit.branchAbsent =
        refs.trim() === "" && checkoutAbsent(join(commonDir, "refs", "heads", info.branch));
      audit.result = audit.branchAbsent ? "gone" : "branch-present";
    }
    if (
      identity(repo) !== audit.repoIdentity ||
      identity(commonDir) !== audit.commonIdentity ||
      (audit.pathAbsent && !checkoutAbsent(info.path))
    ) {
      audit.pathAbsent = false;
      audit.result = "unavailable-or-ambiguous";
    }
  } catch {
    audit.result = "unavailable-or-ambiguous";
  }
  try {
    atomicPrivateJson(journal, {
      version: 1,
      entries: [
        ...entries.filter(
          (entry) =>
            !sameWorker(entry, audit) || (audit.result !== "gone" && entry.result === "gone"),
        ),
        audit,
      ].slice(-MAX_AUDITS),
    });
    // A successful durable write is part of the proof, not optional diagnostics.
    return audit.result === "gone";
  } catch {
    return false;
  }
}
