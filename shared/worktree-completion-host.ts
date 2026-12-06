import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep, join } from "node:path";
import {
  ownedWorktrees,
  saveOwnedWorktree,
  serialized,
  worktreeGit,
  sameWorktreeIdentity,
  type OwnedWorktree,
} from "./subagent-worktrees.ts";
import { listWorktrees, worktreeInventory } from "../workflows/worktree/git.ts";
import {
  isNfsFileSystemType,
  sameWorktreeBranchIdentity,
  sameWorktreeDirectoryIdentity,
  sameWorktreePhysicalIdentity,
} from "./worktree-physical-identity.ts";
import { harnessReadOnlyRegistry } from "./harness-readonly.ts";
import {
  formatRemainingPaths,
  type CompletionHost,
  type CompletionInspection,
  type WorktreeCompletion,
} from "./worktree-completion.ts";

const within = (root: string, path: string) => {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};
const isIgnorableProcReadError = (error: any) =>
  error.code === "ENOENT" || error.code === "ESRCH" || error.code === "EACCES";
/** On-demand same-user process evidence; inaccessible cwd/fd reads are skipped. */

/** Python writes these caches on every test run. They are safe to delete with the worktree. */
function pythonBytecode(path: string): boolean {
  return /(^|\/)__pycache__\/[^/]+\.py[co]$/.test(path);
}

/**
 * True when a directory holds nothing but Python bytecode caches: __pycache__ directories with
 * only .pyc or .pyo files, possibly nested in otherwise empty directories.
 */
async function onlyPythonBytecode(directory: string): Promise<boolean> {
  const cache = /(^|\/)__pycache__$/.test(directory);
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (!entries.length) return false;
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (cache && entry.isFile() && /\.py[co]$/.test(entry.name)) continue;
    if (!cache && entry.isDirectory() && (await onlyPythonBytecode(path))) continue;
    return false;
  }
  return true;
}

export async function worktreeHasActiveUsers(
  path: string,
  excludeCurrentProcess = false,
): Promise<boolean> {
  if (process.platform !== "linux" || !process.getuid)
    throw new Error("Active-user inspection is unavailable on this platform");
  const processes = (await fs.readdir("/proc")).filter((name) => /^\d+$/.test(name));
  if (processes.length > 16384)
    throw new Error("Active-user process inventory exceeds the safe inspection limit");
  let descriptors = 0;
  for (const name of processes) {
    if (!/^\d+$/.test(name)) continue;
    // A reserved root's authenticated, idle owner is allowed to inspect/reap its
    // own checkout. Its current cwd and descriptors are not independent users.
    if (excludeCurrentProcess && name === String(process.pid)) continue;
    const base = join("/proc", name);
    try {
      if ((await fs.stat(base)).uid !== process.getuid()) continue;
    } catch (error: any) {
      if (error.code === "ENOENT" || error.code === "ESRCH") continue;
      throw new Error(`Cannot verify active users: ${error.message}`);
    }
    try {
      if (within(path, (await fs.readlink(join(base, "cwd"))).replace(/ \(deleted\)$/, "")))
        return true;
    } catch (error: any) {
      if (isIgnorableProcReadError(error)) continue;
      throw new Error(`Cannot verify active users: ${error.message}`);
    }
    let fds: string[];
    try {
      fds = await fs.readdir(join(base, "fd"));
    } catch (error: any) {
      if (isIgnorableProcReadError(error)) continue;
      throw new Error(`Cannot verify active users: ${error.message}`);
    }
    for (const fd of fds) {
      if (++descriptors > 65536)
        throw new Error("Active-user descriptor inventory exceeds the safe inspection limit");
      try {
        if (within(path, (await fs.readlink(join(base, "fd", fd))).replace(/ \(deleted\)$/, "")))
          return true;
      } catch (error: any) {
        if (!isIgnorableProcReadError(error))
          throw new Error(`Cannot verify active users: ${error.message}`);
      }
    }
  }
  return false;
}
export type CompletionContext = {
  sessionManager: { getSessionId(): string };
  cwd: string;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  /** Authenticated worker-controller observation used only by coordinator reap. */
  managedWorktreeActivity?: (path: string) => Promise<boolean>;
};
/** Reaping proves the attempt ended. Its outcome alone is not retained worktree evidence. */
export async function currentOwnerWorktreeSafety(ctx: CompletionContext, record: OwnedWorktree) {
  const owner = ctx.sessionManager.getSessionId(),
    service = harnessReadOnlyRegistry()?.subagents;
  if (!service || service.sessionId !== owner || record.ownerSessionId !== owner)
    throw new Error("Worker activity/evidence inventory unavailable for this owner session");
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const snapshot = await service.list({ sessionId: owner, limit: 50, cursor });
    if (snapshot.state !== "available" || snapshot.sessionId !== owner)
      throw new Error("Worker activity/evidence inventory is unavailable");
    // Inventory snapshots intentionally advertise stale=true; they locate identity only.
    const task = snapshot.items.find(
      (row) => row.taskId === record.taskId && row.childId === record.childId,
    );
    if (task) {
      if (!service.sessionSource) throw new Error("Verified worker session source unavailable");
      const source = await service.sessionSource({
        sessionId: owner,
        taskId: task.taskId,
        childId: task.childId,
        attempt: task.attempt,
        runtimeId: task.runtimeId,
      });
      if (
        source.taskId !== record.taskId ||
        source.childId !== record.childId ||
        source.attempt !== task.attempt ||
        source.runtimeId !== task.runtimeId ||
        source.cwd !== record.cwd
      )
        throw new Error("Worker source identity changed");
      return {
        active: source.status === "running" || source.reaped !== true,
        retained: false,
        ...(source.reaped !== true && source.status === "failed"
          ? { activeReason: "Reap the failed attempt to allow cleanup." }
          : {}),
      };
    }
    cursor = snapshot.nextCursor;
    if (!cursor) break;
  }
  throw new Error("Worker activity/evidence record unavailable. Cleanup requires owner review");
}
export type CompletionSafety = (
  record: OwnedWorktree,
) => Promise<{ active: boolean; retained: boolean; activeReason?: string }>;
/** Identity is captured from a real command/service context, never from request data. */
export type WorktreeReapHost = CompletionHost & {
  inspectForReap(
    task: string,
    reservedRoot?: boolean,
    subjectOwner?: string,
  ): Promise<CompletionInspection>;
  removeForReap(
    task: string,
    oid: string,
    allowReservedUnreleased: boolean,
    subjectOwner?: string,
    expectedBranchIdentity?: string,
  ): Promise<void>;
};
export function ownedWorktreeCompletionHost(
  ctx: CompletionContext,
  safety: CompletionSafety,
  signal?: AbortSignal,
  guard: () => void = () => {},
  reapRoot?: { ownerSessionId: string; taskId: string; childId: string },
  reapAllowed: { ownerSessionId: string; taskId: string; childId: string }[] = [],
  reapOwnerIds: string[] = [],
  reservedBorrower?: import("./worker-worktree-context.ts").WorktreeIdentity,
  permissionGuard?: () => Promise<void>,
): WorktreeReapHost {
  const owner = ctx.sessionManager.getSessionId();
  const current = () => {
    guard();
    if (!owner || ctx.sessionManager.getSessionId() !== owner || signal?.aborted)
      throw new Error("Worktree owner session changed or operation cancelled");
  };
  const authorizeCleanup = async () => {
    current();
    await permissionGuard?.();
    current();
  };
  const record = async (task: string, subjectOwner = owner, allowManifestRoot = false) => {
    current();
    const permitted =
      subjectOwner === owner ||
      (allowManifestRoot &&
        (reapOwnerIds.includes(subjectOwner) ||
          (reapRoot?.ownerSessionId === subjectOwner && reapRoot.taskId === task) ||
          reapAllowed.some(
            (target) => target.ownerSessionId === subjectOwner && target.taskId === task,
          )));
    if (!permitted) throw new Error("Worktree is not in authenticated ancestry");
    const value = (await ownedWorktrees(subjectOwner)).find((r) => r.taskId === task);
    const exact =
      reapRoot?.ownerSessionId === subjectOwner && reapRoot.taskId === task
        ? reapRoot
        : reapAllowed.find(
            (target) => target.ownerSessionId === subjectOwner && target.taskId === task,
          );
    if (!value)
      throw new Error(
        subjectOwner === owner
          ? "Worktree is not owned by the current session"
          : "Exact attributed worktree registry identity unavailable",
      );
    if (allowManifestRoot && exact && value.childId !== exact.childId)
      throw new Error("Exact attributed worktree registry identity unavailable");
    return value;
  };
  const exec = async (_command: string, args: string[], options: any = {}) => ({
    code: 0,
    killed: false,
    stderr: "",
    stdout: await worktreeGit(args, options.cwd, signal),
  });
  async function inspect(
    task: string,
    reservedRoot = false,
    subjectOwner = owner,
  ): Promise<CompletionInspection> {
    const r = await record(task, subjectOwner, true);
    let activityUnavailable: string | undefined;
    const extra = await safety(r).catch((error) => {
      if (!reservedRoot) activityUnavailable = error.message;
      return { active: true, retained: false, activeReason: undefined };
    });
    let exists = true;
    try {
      const stat = await fs.lstat(r.path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Worktree path replaced");
    } catch (error: any) {
      if (error.code === "ENOENT") exists = false;
      else throw error;
    }
    // The authenticated exact registry owner/task/child record is the provenance boundary;
    // `pi/` was only the legacy naming convention, not an ownership credential.
    if (!isAbsolute(r.path) || !r.branch || r.path === r.repo || !r.physicalIdentity)
      throw new Error("Harness worktree provenance unavailable");
    if ((await fs.realpath(r.commonDir)) !== r.commonDir)
      throw new Error("Repository identity changed");
    // A missing nested checkout may outlive its source coordinator checkout,
    // even before a reap marker exists. Inspect its stable common Git directory.
    const repository = exists ? r.repo : r.commonDir;
    if ((await fs.realpath(repository)) !== repository)
      throw new Error("Repository identity changed");
    const common = (
      await worktreeGit(
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        repository,
        signal,
      )
    ).trim();
    if (common !== r.commonDir) throw new Error("Repository common directory changed");
    await worktreeGit(["check-ref-format", `refs/heads/${r.branch}`], repository, signal);
    const trees = await listWorktrees({ exec }, repository, signal);
    const own = trees.find((t) => t.path === r.path);
    let identityChanged = exists
      ? !own ||
        own.branch !== r.branch ||
        own.lockedReason !== undefined ||
        own.prunableReason !== undefined
      : !!own;
    if (
      trees.some(
        (t) =>
          t.path !== r.path &&
          (t.branch === r.branch || within(r.path, t.path) || within(t.path, r.path)),
      )
    )
      identityChanged = true;
    let remainingFiles = false;
    const remainingPaths = new Set<string>();
    if (exists) {
      if ((await fs.realpath(r.path)) !== r.path) identityChanged = true;
      const gitDir = (
          await worktreeGit(["rev-parse", "--path-format=absolute", "--git-dir"], r.path, signal)
        ).trim(),
        realGitDir = await fs.realpath(gitDir),
        stat = await fs.stat(realGitDir),
        gitFs = await fs.statfs(realGitDir),
        checkoutStat = await fs.lstat(r.path),
        checkoutFs = await fs.statfs(r.path);
      if (
        gitDir !== realGitDir ||
        !sameWorktreePhysicalIdentity(r.physicalIdentity, {
          dev: String(stat.dev),
          ino: String(stat.ino),
          birthtimeMs: String(stat.birthtimeMs),
          fsType: String(gitFs.type),
          gitDir: realGitDir,
        }) ||
        (r.checkoutIdentity !== undefined &&
          !sameWorktreeDirectoryIdentity(r.checkoutIdentity, {
            dev: String(checkoutStat.dev),
            ino: String(checkoutStat.ino),
            birthtimeMs: String(checkoutStat.birthtimeMs),
            fsType: String(checkoutFs.type),
          }))
      )
        identityChanged = true;
      if (
        (
          await worktreeGit(
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            r.path,
            signal,
          )
        ).trim() !== r.commonDir
      )
        identityChanged = true;
      const inventory = await worktreeInventory({ exec }, r.path, signal);
      const ignoredPaths = inventory
        .filter((entry) => entry.startsWith("!! "))
        .map((entry) => entry.slice(3).replace(/\/$/, ""));
      for (const entry of inventory) {
        if (entry.startsWith("!! ")) continue;
        if (entry.startsWith("?? ") && pythonBytecode(entry.slice(3))) continue;
        remainingFiles = true;
        const protectedEntry = entry.match(/^(?:initialized submodule|index flag [^:]+): (.*)$/);
        const statusPath = entry.length >= 4 ? entry.slice(3) : entry;
        const candidates = protectedEntry ? [protectedEntry[1]] : statusPath.split(" -> ");
        for (const candidate of candidates) if (candidate) remainingPaths.add(candidate);
      }
      // Git status omits empty untracked directories: preserve those artifacts too.
      const tracked = (await worktreeGit(["ls-files", "-z"], r.path, signal))
        .split("\0")
        .filter(Boolean);
      const ignored = (path: string) =>
        ignoredPaths.some((entry) => path === entry || path.startsWith(`${entry}/`));
      const inspectDirectory = async (directory: string, prefix = ""): Promise<void> => {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          const path = prefix + entry.name;
          if (path === ".git" || ignored(path)) continue;
          if (entry.isDirectory()) {
            const untracked =
              !tracked.includes(path) && !tracked.some((file) => file.startsWith(`${path}/`));
            if (untracked && (await onlyPythonBytecode(join(directory, entry.name)))) continue;
            if (untracked) {
              remainingFiles = true;
              remainingPaths.add(path);
            } else await inspectDirectory(join(directory, entry.name), `${path}/`);
          } else if (!tracked.includes(path)) {
            remainingFiles = true;
            remainingPaths.add(path);
          }
        }
      };
      await inspectDirectory(r.path);
    }
    let branchOid: string | undefined,
      branchIdentity: string | undefined,
      branchFsType: string | undefined;
    const refs = await worktreeGit(
      ["for-each-ref", "--format=%(refname)%00%(objectname)", `refs/heads/${r.branch}`],
      repository,
      signal,
    );
    const exact = refs
      .trim()
      .split("\n")
      .find((line) => line.split("\0")[0] === `refs/heads/${r.branch}`);
    if (exact) {
      branchOid = exact.split("\0")[1];
      // Ref storage may be mounted separately from the worktree and common Git directory.
      const refPath = join(r.commonDir, "refs", "heads", r.branch),
        digest = createHash("sha256");
      let refStat: Awaited<ReturnType<typeof fs.lstat>> | undefined;
      try {
        refStat = await fs.lstat(refPath);
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
      }
      if (refStat) {
        if (!refStat.isFile() || refStat.isSymbolicLink()) throw new Error("Unsafe branch ref");
        branchFsType = String((await fs.statfs(refPath)).type);
        digest.update(
          `${isNfsFileSystemType(branchFsType) ? "" : `${refStat.dev}:`}${refStat.ino}:` +
            `${refStat.birthtimeMs}:${refStat.mtimeMs}:${refStat.ctimeMs}`,
        );
      } else {
        digest.update("packed");
        const packedRefs = join(r.commonDir, "packed-refs");
        try {
          const packedStat = await fs.lstat(packedRefs);
          if (!packedStat.isFile() || packedStat.isSymbolicLink())
            throw new Error("Unsafe packed branch refs");
          branchFsType = String((await fs.statfs(packedRefs)).type);
        } catch (error: any) {
          if (error.code !== "ENOENT") throw error;
          // If no packed-ref file exists, refs live under the common Git directory.
          branchFsType = String((await fs.statfs(r.commonDir)).type);
        }
      }
      try {
        digest.update(await fs.readFile(join(r.commonDir, "logs", "refs", "heads", r.branch)));
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
        throw new Error("Branch history evidence unavailable");
      }
      branchIdentity = digest.digest("hex");
    }
    const idleReservedRoot = reservedRoot && ctx.isIdle() && !ctx.hasPendingMessages();
    let processActive = true;
    try {
      // Coordinator reap uses its authenticated agent/job controllers instead
      // of host-wide process enumeration. General worktree completion leaves
      // the Linux cwd/fd inspection unchanged.
      processActive = ctx.managedWorktreeActivity
        ? await ctx.managedWorktreeActivity(r.path)
        : await worktreeHasActiveUsers(r.path, idleReservedRoot);
    } catch (error: any) {
      activityUnavailable = error.message;
    }
    return {
      activityUnavailable,
      activeReason: extra.activeReason,
      owned: true,
      released: r.released,
      retained: !!r.retain || r.state !== "ready" || !!r.error || (!reservedRoot && extra.retained),
      active:
        !!r.borrowers?.some(
          (b) => !b.released && !(reservedRoot && sameWorktreeIdentity(b, reservedBorrower)),
        ) ||
        (!reservedRoot && extra.active) ||
        (!idleReservedRoot && within(r.path, ctx.cwd)) ||
        processActive,
      remainingFiles,
      remainingPaths: [...remainingPaths].sort(),
      identityChanged,
      worktreeExists: exists,
      branchOid,
      branchIdentity,
      branchName: r.branch,
      branchFsType,
      reap: r.reap,
    };
  }
  async function guarded(task: string, oid: string, removed: boolean) {
    current();
    const r = await record(task),
      state = await inspect(task),
      marker = r.completion;
    if (
      !marker ||
      marker.phase !== (removed ? "worktree-removed" : "removal-pending") ||
      marker.branchOid !== oid ||
      state.branchOid !== oid ||
      !sameWorktreeBranchIdentity(marker, state) ||
      !state.released ||
      state.active ||
      state.retained ||
      state.identityChanged ||
      state.remainingFiles ||
      state.worktreeExists === removed
    )
      throw new Error(
        state.remainingFiles
          ? `Worktree cleanup preconditions changed${formatRemainingPaths(state.remainingPaths)}`
          : "Worktree cleanup preconditions changed",
      );
    return r;
  }
  const host: Omit<WorktreeReapHost, "removeForReap"> = {
    authorizeCleanup,
    inspectForReap: async (task: string, reservedRoot = false, subjectOwner = owner) =>
      inspect(task, reservedRoot, subjectOwner),
    authorize: async (task) => {
      await record(task);
      return { ownerSessionId: owner, actorSessionId: owner };
    },
    exclusive: async (session, task, action) => {
      if (session !== owner) throw new Error("Owner mismatch");
      return serialized(owner, task, action);
    },
    load: async (_session, task) => (await record(task)).completion,
    save: async (marker) => {
      current();
      const r = await record(marker.taskId);
      if (marker.ownerSessionId !== owner) throw new Error("Owner mismatch");
      await saveOwnedWorktree({ ...r, completion: marker });
    },
    inspect: async (_session, task) => inspect(task),
    removeWorktree: async (_session, task, oid) => {
      const r = await guarded(task, oid, false);
      await authorizeCleanup();
      await removeIgnoredWorktreeFiles(r.path, signal);
      await authorizeCleanup();
      await worktreeGit(["worktree", "remove", r.path], r.repo, signal);
    },
    deleteBranch: async (_session, task, oid) => {
      const r = await guarded(task, oid, true);
      await authorizeCleanup();
      await worktreeGit(["update-ref", "-d", `refs/heads/${r.branch}`, oid], r.repo, signal);
    },
    commitMerged: async (_session, task, oid, head) => {
      current();
      const r = await record(task);
      if (head) return isAncestor(oid, head, r.commonDir, signal);
      return inRemoteDefaultBranch(oid, r.commonDir, signal);
    },
  };
  return Object.assign(host, {
    removeForReap: async (
      task: string,
      oid: string,
      allowReservedUnreleased: boolean,
      subjectOwner = owner,
      expectedBranchIdentity?: string,
    ) => {
      current();
      const r = await record(task, subjectOwner, true),
        state = await inspect(task, allowReservedUnreleased, subjectOwner);
      if (!state.owned) throw new Error("Harness ownership cannot be verified");
      if (!allowReservedUnreleased && !state.released)
        throw new Error("Worktree lifecycle is not released");
      if (state.retained)
        throw new Error("Explicit retention or retained evidence prevents worktree reap");
      if (state.activityUnavailable) throw new Error(state.activityUnavailable);
      if (state.active) throw new Error("An agent, process, or user is still using the worktree");
      if (state.identityChanged)
        throw new Error("Worktree path, physical identity, repository, or branch identity changed");
      if (state.remainingFiles)
        throw new Error(
          "Worktree contains remaining files or protected repository state" +
            formatRemainingPaths(state.remainingPaths),
        );
      if (!state.worktreeExists)
        throw new Error("Recorded worktree path is missing before removal");
      const expected = r.reap
        ? {
            ...r.reap,
            branchOid: oid,
            branchIdentity: expectedBranchIdentity ?? r.reap.branchIdentity,
          }
        : { branchOid: oid, branchIdentity: expectedBranchIdentity, branchName: r.branch };
      if (!sameWorktreeBranchIdentity(expected, state))
        throw new Error("Branch identity or history changed since reap intent");
      await removeIgnoredWorktreeFiles(r.path, signal);
      await worktreeGit(["worktree", "remove", r.path], r.repo, signal);
    },
  });
}

/** True when the commit is the head or its ancestor. A head missing locally proves nothing. */
async function isAncestor(
  oid: string,
  head: string,
  repository: string,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    await worktreeGit(["merge-base", "--is-ancestor", oid, head], repository, signal);
    return true;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/** True when the commit is in the default branch of a remote, as its remote HEAD names it. */
async function inRemoteDefaultBranch(
  oid: string,
  repository: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const symrefs = await worktreeGit(
    ["for-each-ref", "--format=%(symref)", "refs/remotes/"],
    repository,
    signal,
  );
  const defaults = symrefs.split("\n").filter(Boolean);
  for (const branch of defaults) {
    if (await isAncestor(oid, branch, repository, signal)) return true;
  }
  return false;
}

async function removeIgnoredWorktreeFiles(path: string, signal?: AbortSignal): Promise<void> {
  await worktreeGit(["clean", "-fdX"], path, signal);
  await removeUntrackedPythonBytecode(path, signal);
}

/** Delete untracked Python bytecode so it doesn't stop Git from removing the worktree. */
async function removeUntrackedPythonBytecode(path: string, signal?: AbortSignal): Promise<void> {
  const untracked = (await worktreeGit(["ls-files", "--others", "-z"], path, signal))
    .split("\0")
    .filter(pythonBytecode);
  for (const file of untracked) await fs.rm(join(path, file), { force: true });
}

export function ownedWorktreeReapHost(
  ctx: CompletionContext,
  safety: CompletionSafety,
  signal?: AbortSignal,
  guard: () => void = () => {},
  root?: { ownerSessionId: string; taskId: string; childId: string },
  allowed: { ownerSessionId: string; taskId: string; childId: string }[] = [],
  ownerIds: string[] = [],
  reservedBorrower?: import("./worker-worktree-context.ts").WorktreeIdentity,
): WorktreeReapHost {
  return ownedWorktreeCompletionHost(
    ctx,
    safety,
    signal,
    guard,
    root,
    allowed,
    ownerIds,
    reservedBorrower,
  );
}
