import {
  sameWorktreeBranchIdentity,
  unverifiableLegacyNfsBranch,
} from "./worktree-physical-identity.ts";

/** Explicit model-judged completion, not evidence of merge or permission to delete.
 * Host bindings must authenticate the owning session before invoking this API.
 * No paths or profile names are accepted from the caller.
 */
export type WorktreeCompletion = {
  version: 1;
  taskId: string;
  ownerSessionId: string;
  decidedBySessionId: string;
  reason: string;
  completedAt: string;
  branchOid: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
  phase: "marked" | "removal-pending" | "worktree-removed" | "cleaned";
  blockedReason?: string;
  mergedPr?: {
    goalId: string;
    ref: string;
    repository: string;
    branch: string;
    /** The PR's head commit when it merged. Older records have none, so it is unknown. */
    head?: string;
  };
};
export interface CompletionInspection {
  /** Exact, validated ownership record still exists, including recorded path identity. */
  owned: boolean;
  released: boolean;
  retained: boolean;
  active: boolean;
  activeReason?: string;
  activityUnavailable?: string;
  /** Untracked/modified files, index flags and initialized submodules; excludes ignored output. */
  remainingFiles: boolean;
  /** Deterministically ordered paths for a bounded refusal diagnostic. */
  remainingPaths?: string[];
  /** Path/administrative identity changed, nested or linked checkout, branch used elsewhere. */
  identityChanged: boolean;
  worktreeExists: boolean;
  branchOid?: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
  /** Durable guarded reap proof for reconciling an already-removed checkout. */
  reap?: {
    phase: "intent" | "worktree-removed" | "cleaned";
    branchOid: string;
    branchIdentity?: string;
    branchName?: string;
    branchFsType?: string;
  };
}
export interface CompletionHost {
  /** Serialize with provisioning/resume/release and other cleanup operations. */
  exclusive<T>(owner: string, task: string, action: () => Promise<T>): Promise<T>;
  /** Authenticated context identity; never a request-supplied owner/profile. */
  authorize(task: string): Promise<{ ownerSessionId: string; actorSessionId: string }>;
  load(owner: string, task: string): Promise<WorktreeCompletion | undefined>;
  /** Atomic durable write; preserve this record after filesystem removal. */
  save(marker: WorktreeCompletion): Promise<void>;
  inspect(owner: string, task: string): Promise<CompletionInspection>;
  /** Non-force removal through existing permission boundary. Recheck before mutation. */
  removeWorktree(owner: string, task: string, expectedOid: string): Promise<void>;
  /** Recheck a durable authorization context immediately before destructive calls. */
  authorizeCleanup?(): Promise<void>;
  /** Compare-and-delete exact ref with expected OID; refuse a checked-out branch. */
  deleteBranch(owner: string, task: string, expectedOid: string): Promise<void>;
  /** True when the commit is the merged head or its ancestor. Without a head, true when the
   * commit is in a remote default branch. */
  commitMerged(owner: string, task: string, oid: string, head?: string): Promise<boolean>;
}
const MAX_DIAGNOSTIC_PATHS = 10;
const MAX_DIAGNOSTIC_CHARS = 1200;

export function formatRemainingPaths(paths: string[] | undefined): string {
  if (!paths?.length) return "";
  const ordered = [...new Set(paths)].sort();
  const shown: string[] = [];
  let chars = 0;
  for (const path of ordered) {
    if (shown.length >= MAX_DIAGNOSTIC_PATHS) break;
    const encoded = JSON.stringify(path);
    if (chars + encoded.length > MAX_DIAGNOSTIC_CHARS) break;
    shown.push(encoded);
    chars += encoded.length;
  }
  const omitted = ordered.length - shown.length;
  return (
    `:\nBlocking paths:\n${shown.map((path) => `  ${path}`).join("\n")}` +
    (omitted ? `\nAdditional paths omitted: ${omitted}.` : "")
  );
}
function blocker(s: CompletionInspection, marker: WorktreeCompletion): string | undefined {
  if (!s.owned) return "Harness ownership cannot be verified";
  if (s.retained) return "Explicit retention or retained evidence prevents cleanup";
  if (s.activityUnavailable) return s.activityUnavailable;
  if (s.active || !s.released)
    return s.activeReason ?? "An agent or user may still be using the worktree";
  if (s.identityChanged) return "Worktree or branch identity changed or is linked elsewhere";
  if (s.remainingFiles)
    return (
      "Worktree contains remaining files or protected repository state" +
      formatRemainingPaths(s.remainingPaths)
    );
  if (s.branchOid && unverifiableLegacyNfsBranch(marker, s))
    return (
      "Branch history of this older NFS record can't be verified. " +
      "Check the branch and remove the worktree by hand."
    );
  if (s.branchOid && !sameWorktreeBranchIdentity(marker, s))
    return marker.mergedPr && s.branchOid !== marker.branchOid
      ? "Branch history changed. Merge the current tip and retry cleanup. " +
          "Replaced branches need owner review."
      : "Branch reference history changed since completion";
  const externallyRemoved = !s.worktreeExists && !s.branchOid;
  if (
    s.branchOid !== marker.branchOid &&
    !externallyRemoved &&
    !(marker.phase === "worktree-removed" && !s.branchOid)
  )
    return "Branch advanced, was replaced, or disappeared since completion";
  if (marker.phase === "worktree-removed" && s.worktreeExists)
    return "Worktree path was reused after removal";
}
export function validateWorktreeCompletion(
  value: WorktreeCompletion,
  owner: string,
  task: string,
): void {
  if (
    !value ||
    value.version !== 1 ||
    value.ownerSessionId !== owner ||
    value.taskId !== task ||
    typeof value.decidedBySessionId !== "string" ||
    !value.decidedBySessionId ||
    typeof value.reason !== "string" ||
    !value.reason.trim() ||
    value.reason.length > 2000 ||
    typeof value.completedAt !== "string" ||
    !Number.isFinite(Date.parse(value.completedAt)) ||
    !/^[a-f0-9]{40,64}$/.test(value.branchOid) ||
    (value.branchIdentity !== undefined && !/^[a-f0-9]{64}$/.test(value.branchIdentity)) ||
    (value.branchName !== undefined &&
      (typeof value.branchName !== "string" || !value.branchName)) ||
    (value.branchFsType !== undefined && typeof value.branchFsType !== "string") ||
    !["marked", "removal-pending", "worktree-removed", "cleaned"].includes(value.phase) ||
    (value.blockedReason !== undefined &&
      (typeof value.blockedReason !== "string" || value.blockedReason.length > 2000)) ||
    (value.mergedPr !== undefined && !validMergedPrIntent(value.mergedPr))
  )
    throw new Error("Invalid worktree completion record");
}
function validMergedPrIntent(value: unknown): value is NonNullable<WorktreeCompletion["mergedPr"]> {
  if (!value || typeof value !== "object") return false;
  const intent = value as Record<string, unknown>;
  return (
    typeof intent.goalId === "string" &&
    intent.goalId.trim() === intent.goalId &&
    intent.goalId.length > 0 &&
    intent.goalId.length <= 128 &&
    typeof intent.repository === "string" &&
    /^[a-z0-9.-]+\.[a-z]{2,}\/[^#\s]+\/[^#\s]+$/i.test(intent.repository) &&
    typeof intent.ref === "string" &&
    intent.ref.startsWith(`${intent.repository}#`) &&
    /^\d+$/.test(intent.ref.slice(intent.repository.length + 1)) &&
    typeof intent.branch === "string" &&
    intent.branch.length > 0 &&
    intent.branch.length <= 200 &&
    (intent.head === undefined || isCommitOid(intent.head))
  );
}

function isCommitOid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40,64}$/.test(value);
}

type MergedPrIntent = NonNullable<WorktreeCompletion["mergedPr"]>;

function samePullRequest(left: MergedPrIntent, right: MergedPrIntent): boolean {
  return (
    left.goalId === right.goalId &&
    left.ref === right.ref &&
    left.repository === right.repository &&
    left.branch === right.branch
  );
}

/** The recorded intent with the head a later request learned, or undefined if they conflict. */
function mergeIntent(recorded: MergedPrIntent, intent: MergedPrIntent) {
  if (!samePullRequest(recorded, intent)) return undefined;
  if (!intent.head || recorded.head === intent.head) return recorded;
  if (recorded.head) return undefined;
  return { ...recorded, head: intent.head };
}

/** Why a merged PR cleanup keeps the branch, or undefined when deleting it loses nothing. */
async function unmergedBranch(
  host: CompletionHost,
  owner: string,
  task: string,
  marker: WorktreeCompletion,
): Promise<string | undefined> {
  const intent = marker.mergedPr;
  if (!intent) return undefined;
  if (await host.commitMerged(owner, task, marker.branchOid, intent.head)) return undefined;
  if (intent.head && (await host.commitMerged(owner, task, marker.branchOid))) return undefined;
  if (intent.head) return "Merge the remaining commits before retrying automatic cleanup.";
  return (
    "The merged PR head is unknown. Refresh merge evidence or merge the current tip " +
    "into the default branch before retrying cleanup."
  );
}

/** Recheck advanced merged work, not the old completion snapshot, under the record lock. */
async function currentMergedSnapshot(
  host: CompletionHost,
  marker: WorktreeCompletion,
  state: CompletionInspection,
): Promise<WorktreeCompletion> {
  if (
    !marker.mergedPr ||
    !state.branchOid ||
    state.branchOid === marker.branchOid ||
    !state.owned ||
    !state.released ||
    state.active ||
    state.retained ||
    state.activityUnavailable ||
    state.identityChanged ||
    state.remainingFiles ||
    (marker.phase === "worktree-removed" && state.worktreeExists) ||
    (marker.branchName !== undefined && marker.branchName !== state.branchName) ||
    unverifiableLegacyNfsBranch(marker, state)
  )
    return marker;
  const owner = marker.ownerSessionId;
  const task = marker.taskId;
  // An unrelated replacement branch must not inherit the old completion decision.
  if (!(await host.commitMerged(owner, task, marker.branchOid, state.branchOid))) return marker;
  const merged =
    (await host.commitMerged(owner, task, state.branchOid, marker.mergedPr.head)) ||
    (await host.commitMerged(owner, task, state.branchOid));
  if (!merged) return marker;
  return {
    ...marker,
    branchOid: state.branchOid,
    branchIdentity: state.branchIdentity,
    branchName: state.branchName,
    branchFsType: state.branchFsType,
    blockedReason: undefined,
  };
}

export async function requestMergedPrCleanup(
  host: CompletionHost,
  task: string,
  intent: NonNullable<WorktreeCompletion["mergedPr"]>,
): Promise<WorktreeCompletion> {
  if (!validMergedPrIntent(intent)) throw new Error("Invalid merged PR cleanup intent");
  const identity = await host.authorize(task);
  return host.exclusive(identity.ownerSessionId, task, async () => {
    const marker = await host.load(identity.ownerSessionId, task);
    if (!marker) throw new Error("Explicit completion is required before merged PR cleanup");
    validateWorktreeCompletion(marker, identity.ownerSessionId, task);
    if (marker.mergedPr) {
      const merged = mergeIntent(marker.mergedPr, intent);
      if (!merged) throw new Error("Merged PR cleanup intent does not match the recorded request");
      if (merged === marker.mergedPr) return marker;
      const learned = { ...marker, mergedPr: merged };
      validateWorktreeCompletion(learned, identity.ownerSessionId, task);
      await host.save(learned);
      return learned;
    }
    const requested = { ...marker, mergedPr: intent };
    validateWorktreeCompletion(requested, identity.ownerSessionId, task);
    await host.save(requested);
    return requested;
  });
}

export async function markWorktreeComplete(
  host: CompletionHost,
  task: string,
  reason: string,
): Promise<WorktreeCompletion> {
  if (!reason.trim() || reason.length > 2000)
    throw new Error("A completion rationale of 1–2000 characters is required");
  const identity = await host.authorize(task);
  return host.exclusive(identity.ownerSessionId, task, async () => {
    const previous = await host.load(identity.ownerSessionId, task);
    if (previous) {
      validateWorktreeCompletion(previous, identity.ownerSessionId, task);
      return previous;
    } // Repeated completion cannot move the deletion snapshot.
    const state = await host.inspect(identity.ownerSessionId, task);
    let branch = state;
    if (!state.worktreeExists) {
      const reap = state.reap;
      if (
        !reap ||
        reap.phase !== "cleaned" ||
        !state.owned ||
        !state.released ||
        state.retained ||
        state.active ||
        state.activityUnavailable ||
        state.identityChanged ||
        state.remainingFiles ||
        !/^[a-f0-9]{40,64}$/.test(reap.branchOid) ||
        (state.branchOid !== undefined &&
          (!reap.branchIdentity ||
            !/^[a-f0-9]{64}$/.test(reap.branchIdentity) ||
            reap.branchIdentity !== state.branchIdentity ||
            !sameWorktreeBranchIdentity(reap, state)))
      )
        throw new Error("Harness worktree identity cannot be verified for completion");
      branch = {
        ...state,
        branchOid: reap.branchOid,
        branchIdentity: reap.branchIdentity,
        branchName: reap.branchName,
        branchFsType: reap.branchFsType,
      };
    }
    if (!state.owned || state.identityChanged || (!state.branchOid && state.worktreeExists))
      throw new Error("Harness worktree identity cannot be verified for completion");
    const marker: WorktreeCompletion = {
      version: 1,
      taskId: task,
      ownerSessionId: identity.ownerSessionId,
      decidedBySessionId: identity.actorSessionId,
      reason: reason.trim(),
      completedAt: new Date().toISOString(),
      branchOid: branch.branchOid!,
      branchIdentity: branch.branchIdentity,
      branchName: branch.branchName,
      branchFsType: branch.branchFsType,
      phase: "marked",
    };
    validateWorktreeCompletion(marker, identity.ownerSessionId, task);
    await host.save(marker);
    return marker;
  });
}
export async function cleanupCompletedWorktree(
  host: CompletionHost,
  task: string,
): Promise<WorktreeCompletion> {
  const identity = await host.authorize(task);
  return host.exclusive(identity.ownerSessionId, task, async () => {
    let marker = await host.load(identity.ownerSessionId, task);
    if (!marker) throw new Error("Explicit completion is required before cleanup");
    validateWorktreeCompletion(marker, identity.ownerSessionId, task);
    if (marker.ownerSessionId !== identity.ownerSessionId || marker.taskId !== task)
      throw new Error("Completion ownership mismatch");
    if (marker.phase === "cleaned") return marker;
    const persist = async (patch: Partial<WorktreeCompletion>) => {
      marker = {
        ...marker!,
        ...patch,
        ...(patch.blockedReason ? { blockedReason: patch.blockedReason.slice(0, 2000) } : {}),
      };
      await host.save(marker);
      return marker;
    };
    try {
      let state = await host.inspect(identity.ownerSessionId, task);
      const refreshed = await currentMergedSnapshot(host, marker, state);
      if (refreshed !== marker) await persist(refreshed);
      let blocked = blocker(state, marker);
      if (blocked) return await persist({ blockedReason: blocked });
      if (marker.phase !== "worktree-removed") {
        const unmerged = await unmergedBranch(host, identity.ownerSessionId, task, marker);
        if (unmerged) return await persist({ blockedReason: unmerged });
        await persist({ phase: "removal-pending", blockedReason: undefined });
        // Durable intent allows recovery when removal succeeds but the next save fails.
        state = await host.inspect(identity.ownerSessionId, task);
        blocked = blocker(state, marker);
        if (blocked) return await persist({ blockedReason: blocked });
        if (state.worktreeExists) {
          await host.authorizeCleanup?.();
          await host.removeWorktree(identity.ownerSessionId, task, marker.branchOid);
        }
        await persist({ phase: "worktree-removed", blockedReason: undefined });
      }
      state = await host.inspect(identity.ownerSessionId, task);
      blocked = blocker(state, marker);
      if (blocked) return await persist({ blockedReason: blocked });
      if (state.branchOid) {
        const kept = await unmergedBranch(host, identity.ownerSessionId, task, marker);
        if (kept) return await persist({ blockedReason: kept });
        await host.authorizeCleanup?.();
        await host.deleteBranch(identity.ownerSessionId, task, marker.branchOid);
      }
      return await persist({ phase: "cleaned", blockedReason: undefined });
    } catch (error) {
      return persist({
        blockedReason: `Cleanup stopped: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  });
}
