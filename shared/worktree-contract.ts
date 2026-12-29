import type {
  WorktreeDirectoryIdentity,
  WorktreePhysicalIdentity,
} from "./worktree-physical-identity.ts";

export type WorktreeIdentity = { ownerSessionId: string; taskId: string; childId: string };
export type WorkerWorktreeContext = {
  sessionId: string;
  automaticWorktrees: boolean;
  self: WorktreeIdentity;
  worktree?: WorktreeIdentity;
};
export type WorktreeOption =
  | boolean
  | { changes?: "include" | "exclude"; base?: string; branch?: string };
export type WorktreeInfo = {
  path: string;
  branch: string;
  baseCommit: string;
  includedChanges: boolean;
  identity?: WorktreeIdentity;
  borrowed?: boolean;
};
export type WorktreeBorrower = WorktreeIdentity & {
  released: boolean;
  supervisor?: WorktreeIdentity;
};
export type WorktreeReap = {
  version: 1;
  phase: "intent" | "worktree-removed" | "cleaned";
  requestedAt: string;
  branchOid: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
};
export type WorktreeReapAudit = {
  at: string;
  actorSessionId: string;
  root?: WorktreeIdentity;
  recordedIdentity: WorktreeIdentity;
  requestedRoot?: WorktreeIdentity;
  reason: string;
  path: string;
  recordedPhysicalIdentity?: { dev: string; ino: string; birthtimeMs: string };
  observedPathIdentity?: { dev: string; ino: string; birthtimeMs: string };
  provenance: "verified" | "uncertain" | "missing";
  uncertainty?: string;
};
export type OwnedWorktree = {
  borrowers?: WorktreeBorrower[];
  reapAudits?: WorktreeReapAudit[];
  reap?: WorktreeReap;
  completion?: WorktreeCompletion;
  retain?: boolean;
  version: 1;
  ownerSessionId: string;
  taskId: string;
  childId: string;
  title: string;
  canonicalDisplayName?: string;
  repo: string;
  commonDir: string;
  path: string;
  cwd: string;
  branch: string;
  baseCommit: string;
  includedChanges: boolean;
  branchCreatedByChild?: true;
  createdAt: string;
  released: boolean;
  state: "preparing" | "ready" | "failed";
  physicalIdentity?: WorktreePhysicalIdentity;
  checkoutIdentity?: WorktreeDirectoryIdentity;
  error?: string;
};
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
    head?: string;
  };
};
export interface CompletionInspection {
  owned: boolean;
  released: boolean;
  retained: boolean;
  active: boolean;
  activeReason?: string;
  activityUnavailable?: string;
  remainingFiles: boolean;
  remainingPaths?: string[];
  identityChanged: boolean;
  worktreeExists: boolean;
  registeredWorktree?: boolean;
  baseCommit?: string;
  branchOid?: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
  branchPushed?: boolean;
  checkoutUnsaved?: string;
  reap?: Pick<
    WorktreeReap,
    "phase" | "branchOid" | "branchIdentity" | "branchName" | "branchFsType"
  >;
}
export interface CompletionHost {
  exclusive<T>(owner: string, task: string, action: () => Promise<T>): Promise<T>;
  authorize(task: string): Promise<{ ownerSessionId: string; actorSessionId: string }>;
  load(owner: string, task: string): Promise<WorktreeCompletion | undefined>;
  save(marker: WorktreeCompletion): Promise<void>;
  inspect(owner: string, task: string): Promise<CompletionInspection>;
  removeWorktree(owner: string, task: string, expectedOid: string): Promise<void>;
  authorizeCleanup?(): Promise<void>;
  deleteBranch(owner: string, task: string, expectedOid: string): Promise<void>;
  commitMerged(owner: string, task: string, oid: string, head?: string): Promise<boolean>;
}
export type CompletionContext = {
  sessionManager: { getSessionId(): string };
  cwd: string;
  isIdle(): boolean;
  hasPendingMessages(): boolean;
  managedWorktreeActivity?: (path: string) => Promise<boolean>;
};
export type CompletionSafety = (
  record: OwnedWorktree,
) => Promise<{ active: boolean; retained: boolean; activeReason?: string }>;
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
    unusedRootBase?: string,
  ): Promise<void>;
};
export type ReapTarget = WorktreeIdentity & {
  reaped: boolean;
  attempt?: number;
  mergedRootPolicy?: boolean;
};
export type WorktreeReapRequest = {
  actorSessionId: string;
  root?: WorktreeIdentity;
  descendants: ReapTarget[];
  ownedSessionIds: string[];
  context: Pick<CompletionContext, "cwd" | "isIdle" | "hasPendingMessages"> & {
    safety?: CompletionSafety;
    managedWorktreeActivity?: (path: string) => Promise<boolean>;
    managedWorktreeIdlePeers?: (path: string) => Promise<boolean>;
  };
  mergedRootPolicy?: boolean;
  unusedRootBase?: string;
  automatic?: boolean;
  cleanupBorrowedRoot?: boolean;
  force?: boolean;
  reason?: string;
};
export type ReapIdentity = WorktreeIdentity & {
  path: string;
  physicalIdentity?: OwnedWorktree["physicalIdentity"];
};
export type ReapReport = {
  scope: "registered-harness-worktrees-only";
  limitation: "Externally created or unregistered worktrees are not inventoried or removed";
  removed: string[];
  blocked: (ReapIdentity & {
    requestedRoot?: WorktreeIdentity;
    reason: string;
    remainingFiles?: boolean;
    remainingPaths?: string[];
  })[];
  remaining: string[];
  remainingWorktrees: ReapIdentity[];
  retainedParentWorktrees: ReapIdentity[];
  retainedWorktrees?: (ReapIdentity & { reason: string })[];
  audited: boolean;
};
