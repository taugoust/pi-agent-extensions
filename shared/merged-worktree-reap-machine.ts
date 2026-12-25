import { formatRemainingPaths } from "./worktree-completion-machine.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";

/** The PR the root's completion recorded, as the reducer compares it. */
export function recordedPrFact(record: OwnedWorktree) {
  const completion = record.completion,
    intent = completion?.mergedPr;
  return intent
    ? {
        recordedPr: {
          ownerSessionId: completion!.ownerSessionId,
          taskId: completion!.taskId,
          branch: intent.branch,
          head: intent.head,
          phase: completion!.phase,
        },
      }
    : {};
}

/** Whether the branch tip is in the recorded PR head, when both are known. */
export async function prAncestryFact(
  record: OwnedWorktree,
  oid: string | undefined,
  isAncestor: (oid: string, head: string) => Promise<boolean>,
) {
  const head = record.completion?.mergedPr?.head;
  return oid && head
    ? { ancestorOid: oid, headOid: head, ancestor: await isAncestor(oid, head) }
    : undefined;
}

export type Decision =
  | "start"
  | "inspect"
  | "audit"
  | "refuse"
  | "retain"
  | "remove"
  | "retry-branch"
  | "reconcile-root"
  | "branch-check"
  | "delete-branch"
  | "done"
  | "retained-reported";
export type RecordedPrProof = {
  ownerSessionId: string;
  taskId: string;
  branch: string;
  head?: string;
  phase: string;
};
export type State = {
  decision: Decision;
  reason?: string;
  deleteBranchAfterReconcile?: boolean;
  policyTarget?: "default-root" | "none";
};
export type Event =
  | { type: "start"; force: boolean; applyMergedRoot?: boolean }
  | { type: "retained-reported" }
  | { type: "missing-root-record" }
  | {
      type: "observed";
      force: boolean;
      owned: boolean;
      active: boolean;
      activityUnavailable?: string;
      subject: { ownerSessionId: string; taskId: string; childId: string; branch: string };
      recordedPr?: RecordedPrProof;
      branchOid?: string;
      branchIdentity?: string;
      prAncestry?: { ancestorOid: string; headOid: string; ancestor: boolean };
      borrowers: {
        ownerSessionId: string;
        taskId: string;
        childId: string;
        released: boolean;
      }[];
      identityChanged: boolean;
      /** Why a worktree that switched branches can't go. Its commit isn't merged or pushed. */
      checkoutUnsaved?: string;
      /** The recorded branch tip is in a remote-tracking branch. */
      branchPushed?: boolean;
      dirty: boolean;
      dirtyPaths?: string[];
      worktreeExists: boolean;
      worktreeRegistered?: boolean;
      reapMarker?: { phase: string; branchOid: string; branchIdentity?: string };
      completionRemovalVerified: boolean;
      genericAbsenceReconciled: boolean;
      baseMerged: boolean;
    }
  | { type: "begin-branch-check" }
  | { type: "worktree-removed" }
  | {
      type: "branch-observed";
      owned: boolean;
      active: boolean;
      activityUnavailable?: string;
      identityChanged: boolean;
      checkoutUnsaved?: string;
      worktreeExists: boolean;
      worktreeRegistered?: boolean;
      branchOid?: string;
      expectedOid: string;
      branchIdentity?: string;
      expectedIdentity: string;
      subject: { ownerSessionId: string; taskId: string; branch: string };
      recordedPr?: RecordedPrProof;
      prAncestry?: { ancestorOid: string; headOid: string; ancestor: boolean };
      baseMerged: boolean;
    }
  | { type: "branch-deleted" };
export type Result = { ok: true; state: State } | { ok: false; error: string };

export const initial = (): State => ({ decision: "start", policyTarget: "none" });
function isMerged(
  subject: { ownerSessionId: string; taskId: string; branch: string },
  recordedPr: RecordedPrProof | undefined,
  branchOid: string | undefined,
  prAncestry: { ancestorOid: string; headOid: string; ancestor: boolean } | undefined,
  baseMerged: boolean,
): boolean {
  return (
    baseMerged ||
    (!!recordedPr &&
      recordedPr.ownerSessionId === subject.ownerSessionId &&
      recordedPr.taskId === subject.taskId &&
      recordedPr.branch === subject.branch &&
      !!recordedPr.head &&
      !!prAncestry?.ancestor &&
      prAncestry.ancestorOid === branchOid &&
      prAncestry.headOid === recordedPr.head)
  );
}

/** Worktree cleanup policy. All Git/filesystem facts arrive as observations. */
export function step(state: State, event: Event): Result {
  if (event.type === "start") {
    if (state.decision !== "start") return { ok: false, error: "Unexpected merged reap start" };
    return {
      ok: true,
      state: {
        decision: event.force ? "audit" : "inspect",
        policyTarget: event.applyMergedRoot ? "default-root" : "none",
      },
    };
  }
  if (event.type === "missing-root-record") {
    if (state.decision !== "inspect") return { ok: false, error: "Unexpected missing root record" };
    return {
      ok: true,
      state: {
        ...state,
        decision: "refuse",
        reason: "Authenticated worker worktree record is unavailable",
      },
    };
  }
  if (event.type === "retained-reported") {
    if (
      state.decision !== "retain" &&
      !(
        (state.decision === "reconcile-root" || state.decision === "remove") &&
        state.deleteBranchAfterReconcile === false
      )
    )
      return { ok: false, error: "Unexpected retained worktree report" };
    return { ok: true, state: { ...state, decision: "retained-reported" } };
  }
  if (event.type === "begin-branch-check") {
    if (state.decision !== "start")
      return { ok: false, error: "Unexpected branch deletion check start" };
    return { ok: true, state: { decision: "branch-check" } };
  }
  if (event.type === "worktree-removed") {
    if (state.decision !== "remove")
      return { ok: false, error: "Unexpected worktree removal acknowledgement" };
    return { ok: true, state: { decision: "branch-check" } };
  }
  if (event.type === "branch-deleted") {
    if (state.decision !== "delete-branch")
      return { ok: false, error: "Unexpected branch deletion acknowledgement" };
    return { ok: true, state: { decision: "done" } };
  }
  if (event.type === "branch-observed") {
    if (state.decision !== "branch-check")
      return { ok: false, error: "Unexpected branch deletion observation" };
    const reason = !event.owned
      ? "Harness ownership cannot be verified"
      : event.activityUnavailable
        ? event.activityUnavailable
        : event.active
          ? "An agent, process, or user is still using the worktree"
          : event.identityChanged
            ? (event.checkoutUnsaved ?? "Worktree identity changed")
            : event.worktreeExists
              ? "Worktree still exists after cleanup"
              : event.worktreeRegistered !== false
                ? "Git still registers the removed worktree"
                : event.branchOid !== event.expectedOid ||
                    event.branchIdentity !== event.expectedIdentity
                  ? "Branch identity changed after worktree cleanup"
                  : !isMerged(
                        event.subject,
                        event.recordedPr,
                        event.branchOid,
                        event.prAncestry,
                        event.baseMerged,
                      )
                    ? "Branch is no longer contained in the base or recorded merged PR head"
                    : undefined;
    return reason
      ? { ok: true, state: { decision: "refuse", reason } }
      : { ok: true, state: { decision: "delete-branch" } };
  }
  if (state.decision !== "inspect" && state.decision !== "audit")
    return { ok: false, error: "Unexpected merged reap observation" };
  if (event.force) return { ok: true, state: { decision: "audit" } };
  if (!event.owned)
    return {
      ok: true,
      state: { decision: "refuse", reason: "Harness ownership cannot be verified" },
    };
  if (event.activityUnavailable)
    return { ok: true, state: { decision: "refuse", reason: event.activityUnavailable } };
  if (event.active)
    return {
      ok: true,
      state: {
        decision: "refuse",
        reason: "An agent, process, or user is still using the worktree",
      },
    };
  if (
    event.borrowers.some(
      (borrower) =>
        !borrower.released &&
        (borrower.ownerSessionId !== event.subject.ownerSessionId ||
          borrower.taskId !== event.subject.taskId ||
          borrower.childId !== event.subject.childId),
    )
  )
    return {
      ok: true,
      state: { decision: "refuse", reason: "Worktree is shared with another worker" },
    };
  if (event.identityChanged)
    return {
      ok: true,
      state: { decision: "refuse", reason: event.checkoutUnsaved ?? "Worktree identity changed" },
    };
  if (event.dirty)
    return {
      ok: true,
      state: {
        decision: "refuse",
        reason: "Worktree contains uncommitted changes" + formatRemainingPaths(event.dirtyPaths),
      },
    };
  if (!event.worktreeExists) {
    if (event.worktreeRegistered !== false)
      return {
        ok: true,
        state: { decision: "refuse", reason: "Git worktree registration is unavailable" },
      };
    if (event.branchOid === undefined) {
      const marker = event.reapMarker;
      const reapProof =
        marker?.phase === "cleaned" &&
        /^[a-f0-9]{40,64}$/.test(marker.branchOid) &&
        /^[a-f0-9]{64}$/.test(marker.branchIdentity ?? "");
      return reapProof || event.completionRemovalVerified || event.genericAbsenceReconciled
        ? { ok: true, state: { decision: "done", policyTarget: state.policyTarget } }
        : {
            ok: true,
            state: { decision: "refuse", reason: "Missing checkout has no cleanup proof" },
          };
    }
    const marker = event.reapMarker;
    const markerMatches =
      !marker ||
      (["intent", "worktree-removed", "cleaned"].includes(marker.phase) &&
        marker.branchOid === event.branchOid &&
        !!marker.branchIdentity &&
        marker.branchIdentity === event.branchIdentity);
    if (!markerMatches)
      return {
        ok: true,
        state: { decision: "refuse", reason: "Branch identity differs from reap evidence" },
      };
    const merged = isMerged(
      event.subject,
      event.recordedPr,
      event.branchOid,
      event.prAncestry,
      event.baseMerged,
    );
    if (marker && merged && ["worktree-removed", "cleaned"].includes(marker.phase))
      return { ok: true, state: { decision: "retry-branch", policyTarget: state.policyTarget } };
    if (!event.genericAbsenceReconciled)
      return {
        ok: true,
        state: { decision: "refuse", reason: "Absent checkout cannot be reconciled" },
      };
    return {
      ok: true,
      state: {
        decision: "reconcile-root",
        policyTarget: state.policyTarget,
        deleteBranchAfterReconcile: merged,
        ...(!merged ? { reason: "Keeping the local branch because it is not merged" } : {}),
      },
    };
  }
  if (event.worktreeRegistered !== true)
    return { ok: true, state: { decision: "refuse", reason: "Worktree is not registered by Git" } };
  if (
    !isMerged(event.subject, event.recordedPr, event.branchOid, event.prAncestry, event.baseMerged)
  )
    return event.branchPushed
      ? {
          ok: true,
          state: {
            decision: "remove",
            deleteBranchAfterReconcile: false,
            reason: "Keeping the local branch because it is not merged. Its commits are pushed",
          },
        }
      : {
          ok: true,
          state: {
            decision: "retain",
            reason: "Branch has commits that are neither merged nor pushed",
          },
        };
  return { ok: true, state: { decision: "remove" } };
}
