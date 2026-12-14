import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep, join } from "node:path";
import {
  ownedWorktrees,
  saveOwnedWorktree,
  serialized,
  worktreeGit,
  type OwnedWorktree,
} from "./subagent-worktrees.ts";
import { listWorktrees, worktreeInventory } from "../workflows/worktree/git.ts";
import { isNfsFileSystemType } from "./worktree-physical-identity.ts";
import { harnessReadOnlyRegistry } from "./harness-readonly.ts";
import { initial, step } from "./worktree-completion-machine.ts";
import {
  step as hostStep,
  type State as HostState,
  type Event as HostEvent,
} from "./worktree-host-machine.ts";
const observationState: HostState = { owner: "", allowed: [], ownerIds: [] };
function classify(event: HostEvent, state = observationState) {
  const result = hostStep(state, event);
  if (!result.ok) {
    if (event.type !== "permission" && typeof result.error === "string")
      throw new Error(result.error);
    throw result.error;
  }
  return result;
}
import { initial as initialReapPlan, step as reapPlanStep } from "./worktree-reap-plan-machine.ts";
import {
  initial as initialMergedReap,
  step as mergedReapStep,
} from "./merged-worktree-reap-machine.ts";
import {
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

/**
 * True when a directory holds nothing but Python bytecode caches: __pycache__ directories with
 * only .pyc or .pyo files, possibly nested in otherwise empty directories.
 */
async function onlyPythonBytecode(directory: string): Promise<boolean> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const observations: boolean[] = [];
  for (const entry of entries) {
    const event: Extract<HostEvent, { type: "bytecode-entry" }> = {
      type: "bytecode-entry",
      parent: directory,
      file: entry.isFile(),
      directory: entry.isDirectory(),
      name: entry.name,
    };
    let result = classify(event);
    if (result.effect === "recurse") {
      event.nested = await onlyPythonBytecode(join(directory, entry.name));
      result = classify(event);
    }
    observations.push(result.flag!);
    // Preserve short-circuit filesystem observation.
    if (!result.flag) break;
  }
  return classify({ type: "bytecode-directory", count: entries.length, entries: observations })
    .flag!;
}

/** Inspects an ignored subtree through reducer-selected recursion and fail-closed observations. */
async function inspectIgnoredSubtree(
  directory: string,
  prefix: string,
  ignoredPaths: string[],
): Promise<boolean> {
  let entries: import("node:fs").Dirent[];
  try {
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("path is not a real directory");
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    return classify({
      type: "ignored-subtree-directory",
      path: prefix,
      ignoredPaths,
      entries: [],
      error: String(error),
    }).flag!;
  }
  const children: boolean[] = [];
  for (const entry of entries) {
    const observation = classify({
      type: "ignored-subtree-entry",
      directory: entry.isDirectory(),
      file: entry.isFile(),
      symlink: entry.isSymbolicLink(),
    });
    children.push(
      observation.effect === "recurse"
        ? await inspectIgnoredSubtree(
            join(directory, entry.name),
            `${prefix}/${entry.name}`,
            ignoredPaths,
          )
        : observation.flag!,
    );
  }
  return classify({
    type: "ignored-subtree-directory",
    path: prefix,
    ignoredPaths,
    entries: children,
  }).flag!;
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
  const state = { ...observationState, owner };
  classify(
    {
      type: "safety-service",
      serviceOwner: service?.sessionId,
      recordOwner: record.ownerSessionId,
    },
    state,
  );
  let cursor: string | undefined;
  for (let page = 0; page < 20; page++) {
    const snapshot = await service!.list({ sessionId: owner, limit: 50, cursor });
    const decision = classify(
      { type: "safety-page", record, snapshot, page, sourceAvailable: !!service!.sessionSource },
      state,
    );
    const task = decision.task;
    if (task) {
      const source = await service!.sessionSource!({
        sessionId: owner,
        taskId: task.taskId,
        childId: task.childId,
        attempt: task.attempt,
        runtimeId: task.runtimeId,
      });
      return classify({ type: "safety-source", record, task, source }, state).safety!;
    }
    cursor = decision.cursor;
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
    requireMergedPolicy?: boolean,
  ): Promise<void>;
  commitMergedForReap(
    subjectOwner: string,
    task: string,
    oid: string,
    head?: string,
  ): Promise<boolean>;
  deleteBranchForReap(
    task: string,
    oid: string,
    expectedBranchIdentity: string,
    subjectOwner?: string,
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
  const hostState = { owner, root: reapRoot, allowed: reapAllowed, ownerIds: reapOwnerIds };
  const decide = (event: HostEvent) => classify(event, hostState);
  const current = () => {
    guard();
    decide({
      type: "current",
      observedOwner: ctx.sessionManager.getSessionId(),
      aborted: signal?.aborted === true,
    });
  };
  const authorizeCleanup = async () => {
    current();
    let outcome: Extract<HostEvent, { type: "permission" }>["outcome"] = { ok: true };
    try {
      await permissionGuard?.();
    } catch (error) {
      outcome = { ok: false, error };
    }
    decide({ type: "permission", outcome });
    current();
  };
  const record = async (task: string, subjectOwner = owner, allowManifestRoot = false) => {
    current();
    decide({ type: "admit-owner", subjectOwner, task, manifest: allowManifestRoot });
    const value = (await ownedWorktrees(subjectOwner)).find((r) => r.taskId === task);
    decide({
      type: "admit-record",
      subjectOwner,
      task,
      manifest: allowManifestRoot,
      record: value,
    });
    return value!;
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
    let safetyError: string | undefined;
    const extra = await safety(r).catch((error) => {
      safetyError = error.message;
      return undefined;
    });
    let exists = true;
    try {
      const stat = await fs.lstat(r.path);
      decide({ type: "directory", directory: stat.isDirectory(), symlink: stat.isSymbolicLink() });
    } catch (error: any) {
      if (error.code === "ENOENT") exists = false;
      else throw error;
    }
    // The authenticated exact registry owner/task/child record is the provenance boundary;
    // `pi/` was only the legacy naming convention, not an ownership credential.
    decide({ type: "provenance", record: r, absolute: isAbsolute(r.path) });
    decide({ type: "repository", expected: r.commonDir, observed: await fs.realpath(r.commonDir) });
    // The recorded source checkout may have been removed while this worktree remains.
    // Inspect the target itself when present, or its stable common Git directory otherwise.
    const repository = exists ? r.path : r.commonDir;
    decide({ type: "repository", expected: repository, observed: await fs.realpath(repository) });
    const common = (
      await worktreeGit(
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
        repository,
        signal,
      )
    ).trim();
    decide({ type: "repository", expected: r.commonDir, observed: common, common: true });
    await worktreeGit(["check-ref-format", `refs/heads/${r.branch}`], repository, signal);
    const trees = await listWorktrees({ exec }, repository, signal);
    const treeObservation = decide({
      type: "trees",
      record: r,
      exists,
      trees: trees.map((t) => ({
        ...t,
        overlaps: within(r.path, t.path) || within(t.path, r.path),
      })),
    });
    let identityChanged = treeObservation.flag!;
    const registeredWorktree = treeObservation.registered!;
    const idleReservedRoot = decide({
      type: "idle-root",
      reserved: reservedRoot,
      idle: reservedRoot ? ctx.isIdle() : false,
      pending: reservedRoot ? ctx.hasPendingMessages() : false,
    }).flag!;
    let processError: string | undefined;
    let processActive: boolean | undefined;
    let processFailed = false;
    try {
      // Coordinator reap uses its authenticated agent/job controllers instead
      // of host-wide process enumeration. General worktree completion leaves
      // the Linux cwd/fd inspection unchanged.
      processActive = ctx.managedWorktreeActivity
        ? await ctx.managedWorktreeActivity(r.path)
        : await worktreeHasActiveUsers(r.path, idleReservedRoot);
    } catch (error: any) {
      processError = error.message;
      processFailed = true;
    }
    let remainingFiles = false;
    const remainingPaths = new Set<string>();
    if (exists && !processActive) {
      const realPath = await fs.realpath(r.path);
      const gitDir = (
          await worktreeGit(["rev-parse", "--path-format=absolute", "--git-dir"], r.path, signal)
        ).trim(),
        realGitDir = await fs.realpath(gitDir),
        stat = await fs.stat(realGitDir),
        gitFs = await fs.statfs(realGitDir),
        checkoutStat = await fs.lstat(r.path),
        checkoutFs = await fs.statfs(r.path);
      const physicalChanged = decide({
        type: "physical",
        record: r,
        path: realPath,
        gitDir,
        physical: {
          dev: String(stat.dev),
          ino: String(stat.ino),
          birthtimeMs: String(stat.birthtimeMs),
          fsType: String(gitFs.type),
          gitDir: realGitDir,
        },
        checkout: {
          dev: String(checkoutStat.dev),
          ino: String(checkoutStat.ino),
          birthtimeMs: String(checkoutStat.birthtimeMs),
          fsType: String(checkoutFs.type),
        },
        common: (
          await worktreeGit(
            ["rev-parse", "--path-format=absolute", "--git-common-dir"],
            r.path,
            signal,
          )
        ).trim(),
      }).flag!;
      identityChanged ||= physicalChanged;
      const inventory = await worktreeInventory({ exec }, r.path, signal);
      const artifacts = decide({ type: "inventory", entries: inventory });
      const ignoredPaths = artifacts.ignored!;
      remainingFiles = artifacts.flag!;
      for (const path of artifacts.remaining!) remainingPaths.add(path);
      // Git status omits empty untracked directories: preserve those artifacts too.
      const tracked = (await worktreeGit(["ls-files", "-z"], r.path, signal))
        .split("\0")
        .filter(Boolean);
      const inspectDirectory = async (directory: string, prefix = ""): Promise<void> => {
        for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
          const path = prefix + entry.name;
          const event: Extract<HostEvent, { type: "artifact" }> = {
            type: "artifact",
            path,
            directory: entry.isDirectory(),
            tracked,
            ignored: ignoredPaths,
          };
          let result = decide(event);
          if (result.effect === "ignored-container") {
            const allowed = await inspectIgnoredSubtree(
              join(directory, entry.name),
              path,
              ignoredPaths,
            );
            result = { ...result, effect: allowed ? "skip" : "retain" };
          }
          if (result.effect === "bytecode") {
            event.bytecodeOnly = await onlyPythonBytecode(join(directory, entry.name));
            result = decide(event);
          }
          if (result.effect === "recurse")
            await inspectDirectory(join(directory, entry.name), `${path}/`);
          if (result.effect === "retain") {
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
        decide({
          type: "ref-file",
          file: refStat.isFile(),
          symlink: refStat.isSymbolicLink(),
          packed: false,
        });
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
          decide({
            type: "ref-file",
            file: packedStat.isFile(),
            symlink: packedStat.isSymbolicLink(),
            packed: true,
          });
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
    const inspection = decide({
      type: "inspection",
      record: r,
      reserved: reservedRoot,
      idleRoot: idleReservedRoot,
      borrower: reservedBorrower,
      cwdWithin: within(r.path, ctx.cwd),
      extra,
      safetyError,
      processError,
      processFailed,
      processActive,
      facts: {
        remainingFiles,
        remainingPaths: [...remainingPaths].sort(),
        identityChanged,
        worktreeExists: exists,
        registeredWorktree,
        branchOid,
        branchIdentity,
        branchFsType,
      },
    }).inspection!;
    return inspection;
  }
  async function guarded(task: string, oid: string, removed: boolean) {
    current();
    const r = await record(task),
      state = await inspect(task),
      marker = r.completion;
    const result = step(initial(marker), {
      type: "guard",
      expectedOid: oid,
      removed,
      inspection: state,
    });
    if (!result.ok) throw new Error(result.error);
    return r;
  }
  const host: Omit<WorktreeReapHost, "removeForReap" | "deleteBranchForReap"> = {
    authorizeCleanup,
    inspectForReap: async (task: string, reservedRoot = false, subjectOwner = owner) =>
      inspect(task, reservedRoot, subjectOwner),
    authorize: async (task) => {
      await record(task);
      return { ownerSessionId: owner, actorSessionId: owner };
    },
    exclusive: async (session, task, action) => {
      decide({ type: "owner-match", observedOwner: session });
      return serialized(owner, task, action);
    },
    load: async (_session, task) => (await record(task)).completion,
    save: async (marker) => {
      current();
      const r = await record(marker.taskId);
      decide({ type: "owner-match", observedOwner: marker.ownerSessionId });
      await saveOwnedWorktree({ ...r, completion: marker });
    },
    inspect: async (_session, task) => inspect(task),
    removeWorktree: async (_session, task, oid) => {
      const r = await guarded(task, oid, false);
      await authorizeCleanup();
      await removeIgnoredWorktreeFiles(r.path, signal);
      await authorizeCleanup();
      await worktreeGit(["worktree", "remove", r.path], r.commonDir, signal);
    },
    deleteBranch: async (_session, task, oid) => {
      const r = await guarded(task, oid, true);
      await authorizeCleanup();
      await worktreeGit(["update-ref", "-d", `refs/heads/${r.branch}`, oid], r.commonDir, signal);
    },
    commitMerged: async (_session, task, oid, head) => {
      current();
      const r = await record(task);
      if (head) return isAncestor(oid, head, r.commonDir, signal);
      return inRemoteDefaultBranch(oid, r.commonDir, signal);
    },
    commitMergedForReap: async (subjectOwner, task, oid, head) => {
      current();
      const r = await record(task, subjectOwner, true);
      if (head) return isAncestor(oid, head, r.commonDir, signal);
      return inRemoteDefaultBranch(oid, r.commonDir, signal);
    },
  };
  async function requireMergedRemoval(r: OwnedWorktree, inspection: CompletionInspection) {
    const intent = r.completion?.mergedPr;
    const prAncestry =
      inspection.branchOid && intent?.head
        ? {
            ancestorOid: inspection.branchOid,
            headOid: intent.head,
            ancestor: await isAncestor(inspection.branchOid, intent.head, r.commonDir, signal),
          }
        : undefined;
    let decision = mergedReapStep(initialMergedReap(), {
      type: "start",
      force: false,
      applyMergedRoot: true,
    });
    if (!decision.ok) throw new Error(decision.error);
    decision = mergedReapStep(decision.state, {
      type: "observed",
      force: false,
      owned: inspection.owned,
      active: inspection.active,
      activityUnavailable: inspection.activityUnavailable,
      subject: {
        ownerSessionId: r.ownerSessionId,
        taskId: r.taskId,
        childId: r.childId,
        branch: r.branch,
      },
      ...(intent
        ? {
            recordedPr: {
              ownerSessionId: r.completion!.ownerSessionId,
              taskId: r.completion!.taskId,
              branch: intent.branch,
              head: intent.head,
              phase: r.completion!.phase,
            },
          }
        : {}),
      branchOid: inspection.branchOid,
      branchIdentity: inspection.branchIdentity,
      prAncestry,
      borrowers: (r.borrowers ?? []).map((borrower) => ({
        ownerSessionId: borrower.ownerSessionId,
        taskId: borrower.taskId,
        childId: borrower.childId,
        released: borrower.released,
      })),
      identityChanged: inspection.identityChanged,
      dirty: inspection.remainingFiles,
      dirtyPaths: inspection.remainingPaths,
      worktreeExists: inspection.worktreeExists,
      worktreeRegistered: inspection.registeredWorktree,
      reapMarker: r.reap,
      completionRemovalVerified: false,
      genericAbsenceReconciled: false,
      baseMerged:
        inspection.branchOid !== undefined &&
        (await inRemoteDefaultBranch(inspection.branchOid, r.commonDir, signal)),
    });
    if (!decision.ok) throw new Error(decision.error);
    if (decision.state.decision !== "remove")
      throw new Error(decision.state.reason ?? "Merged worktree removal is not safe");
  }
  return Object.assign(host, {
    removeForReap: async (
      task: string,
      oid: string,
      allowReservedUnreleased: boolean,
      subjectOwner = owner,
      expectedBranchIdentity?: string,
      requireMergedPolicy = false,
    ) => {
      if (requireMergedPolicy) await authorizeCleanup();
      current();
      const r = await record(task, subjectOwner, true),
        state = await inspect(task, allowReservedUnreleased, subjectOwner);
      if (requireMergedPolicy) await requireMergedRemoval(r, state);
      const result = reapPlanStep(
        initialReapPlan({
          actorSessionId: owner,
          descendants: [],
          ownedSessionIds: [],
        }),
        {
          type: "removal-guard",
          record: r,
          inspection: state,
          root: allowReservedUnreleased,
          branchOid: oid,
          branchIdentity: expectedBranchIdentity,
        },
      );
      if (!result.ok) throw new Error(result.error);
      await removeIgnoredWorktreeFiles(r.path, signal);
      await worktreeGit(["worktree", "remove", r.path], r.commonDir, signal);
    },
    deleteBranchForReap: async (
      task: string,
      oid: string,
      expectedBranchIdentity: string,
      subjectOwner = owner,
    ) => {
      await authorizeCleanup();
      current();
      const r = await record(task, subjectOwner, true);
      const inspection = await inspect(task, false, subjectOwner);
      const intent = r.completion?.mergedPr;
      const prAncestry =
        inspection.branchOid && intent?.head
          ? {
              ancestorOid: inspection.branchOid,
              headOid: intent.head,
              ancestor: await isAncestor(inspection.branchOid, intent.head, r.commonDir, signal),
            }
          : undefined;
      let decision = mergedReapStep(initialMergedReap(), { type: "begin-branch-check" });
      if (!decision.ok) throw new Error(decision.error);
      decision = mergedReapStep(decision.state, {
        type: "branch-observed",
        owned: inspection.owned,
        active: inspection.active,
        activityUnavailable: inspection.activityUnavailable,
        identityChanged: inspection.identityChanged,
        worktreeExists: inspection.worktreeExists,
        worktreeRegistered: inspection.registeredWorktree,
        branchOid: inspection.branchOid,
        expectedOid: oid,
        branchIdentity: inspection.branchIdentity,
        expectedIdentity: expectedBranchIdentity,
        subject: {
          ownerSessionId: r.ownerSessionId,
          taskId: r.taskId,
          branch: r.branch,
        },
        ...(intent
          ? {
              recordedPr: {
                ownerSessionId: r.completion!.ownerSessionId,
                taskId: r.completion!.taskId,
                branch: intent.branch,
                head: intent.head,
                phase: r.completion!.phase,
              },
            }
          : {}),
        prAncestry,
        baseMerged:
          inspection.branchOid !== undefined &&
          (await inRemoteDefaultBranch(inspection.branchOid, r.commonDir, signal)),
      });
      if (!decision.ok) throw new Error(decision.error);
      if (decision.state.decision !== "delete-branch")
        throw new Error(decision.state.reason ?? "Branch cleanup is not safe");
      // update-ref's expected old OID is an atomic compare-and-delete guard.
      await worktreeGit(["update-ref", "-d", `refs/heads/${r.branch}`, oid], r.commonDir, signal);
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

/** Use locally recorded remote defaults, not a provisioning selected base or a remote fetch. */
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
  const paths = (await worktreeGit(["ls-files", "--others", "-z"], path, signal)).split("\0");
  const untracked = classify({ type: "bytecode-files", paths }).remaining!;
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
