import type { OwnedWorktree, WorktreeBorrower } from "./subagent-worktrees.ts";
import type { WorktreeIdentity } from "./worker-worktree-context.ts";

export type Result<S> = { ok: true; state: S } | { ok: false; state: S };

/** All paths and repository identities are observations, never resolved here. */
export type State = {
  phase:
    | "empty"
    | "planned"
    | "reserved"
    | "preparing"
    | "added"
    | "ready"
    | "failed"
    | "forgotten";
  record?: OwnedWorktree;
};
export type Event =
  | {
      type: "plan";
      record: OwnedWorktree;
      dirty: boolean;
      changes?: "include" | "exclude";
      head: string;
      sourceInsideCheckout: boolean;
    }
  | {
      type: "reserve";
      branchOccupied: boolean;
      pathOccupied: boolean;
      unsafeSymlink: boolean;
      insideCheckout: boolean;
    }
  | { type: "prepare"; contextCurrent: boolean; sourceUnchanged: boolean }
  | {
      type: "added";
      physicalIdentity: OwnedWorktree["physicalIdentity"];
      checkoutIdentity: OwnedWorktree["checkoutIdentity"];
      valid: boolean;
    }
  | { type: "include"; sourceUnchanged: boolean }
  | { type: "ready"; cwd: string; valid: boolean; contextCurrent: boolean }
  | { type: "failed"; error: string }
  | {
      type: "borrow";
      attachment: WorktreeBorrower;
      supervisors: WorktreeIdentity[];
      previousChildId?: string;
      reusable: boolean;
      activityClear: boolean;
      contextCurrent: boolean;
    }
  | {
      type: "resume";
      childId: string;
      previousChildId?: string;
      reusable: boolean;
      activityClear: boolean;
      contextCurrent: boolean;
    }
  | { type: "release"; identity: WorktreeIdentity }
  | { type: "prune"; canForget: boolean; pathAbsent: boolean; branchAbsent: boolean };
export const sameWorktreeIdentity = (
  a: WorktreeIdentity | undefined,
  b: WorktreeIdentity | undefined,
) =>
  !!a &&
  !!b &&
  a.ownerSessionId === b.ownerSessionId &&
  a.taskId === b.taskId &&
  a.childId === b.childId;
const same = sameWorktreeIdentity;
export const retained = (record: OwnedWorktree): State => ({ phase: record.state, record });
export function step(state: State, event: Event): Result<State> {
  const reject = (): Result<State> => ({ ok: false, state });
  const accept = (phase: State["phase"], record = state.record): Result<State> => ({
    ok: true,
    state: { phase, ...(record ? { record } : {}) },
  });
  const record = state.record;
  if (event.type === "plan") {
    if (
      state.phase !== "empty" ||
      !event.sourceInsideCheckout ||
      (event.dirty && !event.changes) ||
      (event.dirty && event.changes === "include" && event.head !== event.record.baseCommit)
    )
      return reject();
    return accept("planned", event.record);
  }
  if (event.type === "reserve") {
    if (
      state.phase !== "planned" ||
      event.branchOccupied ||
      event.pathOccupied ||
      event.unsafeSymlink ||
      event.insideCheckout
    )
      return reject();
    return accept("reserved");
  }
  if (!record) return reject();
  switch (event.type) {
    case "prepare":
      return state.phase === "reserved" && event.contextCurrent && event.sourceUnchanged
        ? accept("preparing", { ...record, state: "preparing" })
        : reject();
    case "added":
      return state.phase === "preparing" &&
        event.valid &&
        !!event.physicalIdentity &&
        !!event.checkoutIdentity
        ? accept("added", {
            ...record,
            physicalIdentity: event.physicalIdentity,
            checkoutIdentity: event.checkoutIdentity,
          })
        : reject();
    case "include":
      return state.phase === "added" && event.sourceUnchanged ? accept("added") : reject();
    case "ready":
      return state.phase === "added" && event.valid && event.contextCurrent
        ? accept("ready", { ...record, cwd: event.cwd, state: "ready" })
        : reject();
    case "failed":
      return ["preparing", "added", "ready"].includes(state.phase)
        ? accept("failed", {
            ...record,
            state: "failed",
            released: true,
            error: event.error.slice(0, 2000),
          })
        : reject();
    case "borrow": {
      const rows = record.borrowers ?? [];
      const prior = rows.find(
        (row) =>
          row.ownerSessionId === event.attachment.ownerSessionId &&
          row.taskId === event.attachment.taskId,
      );
      if (
        state.phase !== "ready" ||
        !event.reusable ||
        !event.activityClear ||
        !event.contextCurrent ||
        (record.ownerSessionId !== event.attachment.ownerSessionId && !event.supervisors.length) ||
        (!record.released && !event.supervisors.some((row) => same(row, record))) ||
        (event.previousChildId &&
          (!prior || prior.childId !== event.previousChildId || !prior.released)) ||
        rows.some((row) => !row.released && !event.supervisors.some((id) => same(id, row))) ||
        (!prior && rows.length >= 32)
      )
        return reject();
      return accept("ready", {
        ...record,
        borrowers: [...rows.filter((row) => row !== prior), event.attachment],
      });
    }
    case "resume":
      if (
        state.phase !== "ready" ||
        record.completion ||
        record.reap ||
        !record.released ||
        !event.reusable ||
        !event.activityClear ||
        !event.contextCurrent ||
        (event.previousChildId && event.previousChildId !== record.childId) ||
        record.borrowers?.some((row) => !row.released)
      )
        return reject();
      return accept("ready", { ...record, childId: event.childId, released: false });
    case "release":
      if (
        !same(record, event.identity) &&
        !record.borrowers?.some((row) => same(row, event.identity))
      )
        return reject();
      return accept(state.phase, {
        ...record,
        ...(same(record, event.identity) ? { released: true } : {}),
        ...(record.borrowers
          ? {
              borrowers: record.borrowers.map((row) =>
                same(row, event.identity) ? { ...row, released: true } : row,
              ),
            }
          : {}),
      });
    case "prune":
      if (
        state.phase !== "ready" ||
        !record.released ||
        record.retain ||
        record.error ||
        record.borrowers?.some((row) => !row.released) ||
        (record.completion && !["cleaned", "worktree-removed"].includes(record.completion.phase)) ||
        (record.reap && record.reap.phase !== "cleaned") ||
        !event.canForget ||
        !event.pathAbsent ||
        (record.completion && record.completion.phase !== "cleaned" && !event.branchAbsent)
      )
        return reject();
      return accept("forgotten");
  }
}
export function transition(state: State, event: Event): State {
  const result = step(state, event);
  if (!result.ok) throw new Error("Worktree transition refused");
  return result.state;
}
