import type { OwnedWorktree } from "./worktree-contract.ts";
import type { CompletionInspection } from "./worktree-contract.ts";
import { formatRemainingPaths } from "./worktree-completion-machine.ts";
import { sameWorktreeBranchIdentity } from "./worktree-physical-identity.ts";

export type Marker = NonNullable<OwnedWorktree["reap"]>;
export type State = {
  record: OwnedWorktree;
  root: boolean;
  phase:
    | "inspect"
    | "save-intent"
    | "revalidate"
    | "remove"
    | "save-removed"
    | "verify"
    | "save-cleaned"
    | "done";
  marker?: Marker;
  /** Reconcile an already absent owned root without ever authorizing checkout removal. */
  reconcileAbsentOnly?: true;
};
export type Event =
  | { type: "inspected"; inspection: CompletionInspection; requestedAt: string }
  | { type: "saved" }
  | { type: "removed" };
export type Effect = "inspect" | "save" | "remove" | "done";
export type Result = { ok: true; state: State; effect: Effect } | { ok: false; error: string };
export function initial(
  record: OwnedWorktree,
  root: boolean,
  options: { reconcileAbsentOnly?: true } = {},
): State {
  return {
    record,
    root,
    phase: "inspect",
    marker: record.reap,
    ...(options.reconcileAbsentOnly ? { reconcileAbsentOnly: true as const } : {}),
  };
}
const reject = (error: string): Result => ({ ok: false, error });
function next(state: State, phase: State["phase"], effect: Effect, marker = state.marker): Result {
  return { ok: true, state: { ...state, phase, marker }, effect };
}
export function blockerReason(state: CompletionInspection, root = false): string | undefined {
  if (!state.owned) return "Harness ownership cannot be verified";
  if (state.activityUnavailable) return state.activityUnavailable;
  if (state.retained) return "Explicit retention or retained evidence prevents worktree reap";
  if (state.active) return "An active agent, process, or user is still using the worktree";
  if (!root && !state.released) return "Worktree lifecycle is not released";
  if (state.identityChanged)
    return (
      state.checkoutUnsaved ??
      "Worktree path, physical identity, repository, or branch identity changed"
    );
  if (state.remainingFiles)
    return (
      "Worktree contains remaining files or protected repository state" +
      formatRemainingPaths(state.remainingPaths)
    );
}
function completionRemovalVerified(record: OwnedWorktree, state: CompletionInspection) {
  const c = record.completion;
  if (
    !c ||
    !["marked", "worktree-removed", "cleaned"].includes(c.phase) ||
    !state.owned ||
    !state.released ||
    state.retained ||
    state.active ||
    state.activityUnavailable ||
    state.identityChanged ||
    state.remainingFiles ||
    state.worktreeExists ||
    state.registeredWorktree !== false
  )
    return false;
  if (c.phase === "marked") return state.branchOid === undefined;
  if (c.phase === "worktree-removed") return sameWorktreeBranchIdentity(c, state);
  return state.branchOid === undefined;
}
function missing(
  record: OwnedWorktree,
  state: CompletionInspection,
  marker: Marker | undefined,
  root: boolean,
) {
  if (
    state.worktreeExists ||
    state.registeredWorktree !== false ||
    state.identityChanged ||
    state.active ||
    state.activityUnavailable ||
    state.remainingFiles ||
    !state.owned ||
    (!state.released && !root) ||
    state.retained
  )
    return false;
  if (!marker) {
    if (!/^[a-f0-9]{40,64}$/.test(record.baseCommit)) return false;
    if (state.branchOid === undefined) return true;
    return (
      /^[a-f0-9]{40,64}$/.test(state.branchOid) &&
      state.branchIdentity !== undefined &&
      /^[a-f0-9]{64}$/.test(state.branchIdentity)
    );
  }
  if (!/^[a-f0-9]{40,64}$/.test(marker.branchOid)) return false;
  return state.branchOid === undefined || sameWorktreeBranchIdentity(marker, state);
}
/** Observations are supplied by the shell. No path or process identity is inferred here. */
export function step(state: State, event: Event): Result {
  if (state.reconcileAbsentOnly && state.root) {
    if (event.type === "removed")
      return reject("Absent-root reconciliation cannot remove a checkout");
    if (
      event.type === "inspected" &&
      (event.inspection.worktreeExists || event.inspection.registeredWorktree !== false)
    )
      return reject(
        "Absent-root reconciliation requires the path and Git registration to stay absent",
      );
  }
  if (event.type === "saved") {
    if (state.phase === "save-intent") return next(state, "revalidate", "inspect");
    if (state.phase === "save-removed") return next(state, "verify", "inspect");
    if (state.phase === "save-cleaned") return next(state, "done", "done");
    return reject("Unexpected durable save acknowledgement");
  }
  if (event.type === "removed") {
    if (state.phase !== "remove") return reject("Unexpected checkout removal acknowledgement");
    return next(state, "save-removed", "save", { ...state.marker!, phase: "worktree-removed" });
  }
  const s = event.inspection;
  let marker = state.marker;
  if (state.phase === "inspect") {
    if (!marker) {
      if (completionRemovalVerified(state.record, s)) {
        const c = state.record.completion!;
        return next(state, "save-cleaned", "save", {
          version: 1,
          phase: "cleaned",
          requestedAt: event.requestedAt,
          branchOid: c.branchOid,
          branchIdentity: c.branchIdentity,
          branchName: c.branchName,
          branchFsType: c.branchFsType,
        });
      }
      if (missing(state.record, s, undefined, state.root)) {
        if (!s.branchOid)
          return next(state, "save-cleaned", "save", {
            version: 1,
            phase: "cleaned",
            requestedAt: event.requestedAt,
            branchOid: state.record.baseCommit,
          });
      } else {
        const blocked = blockerReason(s, state.root);
        if (blocked) return reject(blocked);
        if (!s.worktreeExists)
          return reject("Recorded worktree path is missing before reap intent");
        if (!s.branchOid) return reject("Recorded branch identity is unavailable");
      }
      marker = {
        version: 1,
        phase: "intent",
        requestedAt: event.requestedAt,
        branchOid: s.branchOid!,
        branchIdentity: s.branchIdentity,
        branchName: s.branchName,
        branchFsType: s.branchFsType,
      };
      return next(state, "save-intent", "save", marker);
    }
    if (marker.phase === "cleaned") {
      if (s.worktreeExists || s.registeredWorktree !== false || s.identityChanged || s.active)
        return reject(
          blockerReason(s, state.root) ?? "Cleaned worktree path or identity was reused",
        );
      return next(state, "done", "done");
    }
    if (missing(state.record, s, marker, state.root) && !s.branchOid)
      return next(state, "save-cleaned", "save", { ...marker, phase: "cleaned" });
    return next(state, marker.phase === "worktree-removed" ? "verify" : "revalidate", "inspect");
  }
  if (state.phase === "revalidate") {
    if (!sameWorktreeBranchIdentity(marker!, s))
      return reject("Branch identity or history changed since reap intent");
    if (s.worktreeExists) {
      const blocked = blockerReason(s, state.root);
      if (blocked) return reject(blocked);
      return next(state, "remove", "remove");
    }
    if (s.registeredWorktree !== false)
      return reject("Git worktree registration remains after checkout removal");
    return next(state, "save-removed", "save", { ...marker!, phase: "worktree-removed" });
  }
  if (state.phase === "verify") {
    if (
      s.worktreeExists ||
      s.registeredWorktree !== false ||
      s.identityChanged ||
      s.active ||
      s.activityUnavailable
    )
      return reject(
        blockerReason(s, state.root) ??
          "Removed worktree path or identity could not be safely verified",
      );
    if (!sameWorktreeBranchIdentity(marker!, s))
      return reject("Branch identity or history changed while recording worktree removal");
    return next(state, "save-cleaned", "save", { ...marker!, phase: "cleaned" });
  }
  return reject("Unexpected inspection");
}
