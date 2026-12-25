import {
  initial,
  step,
  validateCompletionInput,
  validateWorktreeCompletion,
  type Event,
  type State,
} from "./worktree-completion-machine.ts";
export { formatRemainingPaths, validateWorktreeCompletion } from "./worktree-completion-machine.ts";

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
  /** Whether Git still registers this exact path as a linked worktree. */
  registeredWorktree?: boolean;
  branchOid?: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
  /** The recorded branch tip is in a remote-tracking branch. */
  branchPushed?: boolean;
  /** Why the checked-out commit of a worktree that switched branches is not safe to remove. */
  checkoutUnsaved?: string;
  /** Durable guarded reap proof for reconciling an already-removed checkout. */
  reap?: {
    phase: "intent" | "worktree-removed" | "cleaned";
    branchOid: string;
    branchIdentity?: string;
    branchName?: string;
    branchFsType?: string;
  };
}
type MergedPrIntent = NonNullable<WorktreeCompletion["mergedPr"]>;

export interface CompletionHost {
  /** Serialize with provisioning/resume/release and other cleanup operations. */
  exclusive<T>(owner: string, task: string, action: () => Promise<T>): Promise<T>;
  /** Authenticated context identity; never a request-supplied owner/profile. */
  authorize(task: string): Promise<{ ownerSessionId: string; actorSessionId: string }>;
  /** Read the durable completion record for the authenticated owner and task. */
  load(owner: string, task: string): Promise<WorktreeCompletion | undefined>;
  /** Atomic durable write; preserve this record after filesystem removal. */
  save(marker: WorktreeCompletion): Promise<void>;
  /** Inspect ownership, activity, repository state and physical branch identity. */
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

/** Interpret effects only. Every completion decision belongs to step. */
async function run(
  host: CompletionHost,
  owner: string,
  task: string,
  state: State,
  event: Event,
  cleanup = false,
): Promise<WorktreeCompletion> {
  const advance = (event: Event) => {
    const result = step(state, event);
    if (!result.ok) throw new Error(result.error);
    state = result.state;
  };
  advance(event);
  while (state.effects.length) {
    const effect = state.effects[0];
    try {
      switch (effect.type) {
        case "save":
          await host.save(effect.marker);
          advance({ type: "saved" });
          break;
        case "inspect":
          advance({ type: "inspection", inspection: await host.inspect(owner, task) });
          break;
        case "commitMerged":
          advance({
            type: "merged",
            merged: await host.commitMerged(owner, task, effect.oid, effect.head),
          });
          break;
        case "authorize":
          await host.authorizeCleanup?.();
          advance({ type: "authorized" });
          break;
        case "remove":
          await host.removeWorktree(owner, task, effect.oid);
          advance({ type: "removed" });
          break;
        case "delete":
          await host.deleteBranch(owner, task, effect.oid);
          advance({ type: "deleted" });
          break;
      }
    } catch (error) {
      if (!cleanup) throw error;
      advance({ type: "failed", message: error instanceof Error ? error.message : String(error) });
      // Attempt the failure journal once, as in the original catch.
      await host.save(state.marker!);
      return state.marker!;
    }
  }
  return state.marker!;
}
async function withRecord(
  host: CompletionHost,
  task: string,
  action: (state: State, owner: string, actor: string) => Promise<WorktreeCompletion>,
) {
  const identity = await host.authorize(task);
  return host.exclusive(identity.ownerSessionId, task, async () => {
    const marker = await host.load(identity.ownerSessionId, task);
    if (marker) validateWorktreeCompletion(marker, identity.ownerSessionId, task);
    return action(initial(marker), identity.ownerSessionId, identity.actorSessionId);
  });
}
export async function requestMergedPrCleanup(
  host: CompletionHost,
  task: string,
  intent: MergedPrIntent,
): Promise<WorktreeCompletion> {
  const inputError = validateCompletionInput({ type: "request", intent });
  if (inputError) throw new Error(inputError);
  return withRecord(host, task, (state, owner) =>
    run(host, owner, task, state, { type: "request", intent }),
  );
}
export async function markWorktreeComplete(
  host: CompletionHost,
  task: string,
  reason: string,
): Promise<WorktreeCompletion> {
  const inputError = validateCompletionInput({ type: "mark", reason });
  if (inputError) throw new Error(inputError);
  return withRecord(host, task, (state, owner, actor) =>
    run(host, owner, task, state, {
      type: "mark",
      owner,
      actor,
      task,
      reason,
      now: new Date().toISOString(),
    }),
  );
}
export async function cleanupCompletedWorktree(
  host: CompletionHost,
  task: string,
): Promise<WorktreeCompletion> {
  return withRecord(host, task, (state, owner) =>
    run(host, owner, task, state, { type: "cleanup" }, true),
  );
}
