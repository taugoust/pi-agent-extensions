import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type { CompletionInspection } from "./worktree-completion.ts";
import type { WorktreeReapHost } from "./worktree-completion-host.ts";
import {
  initial as initialWorktreeReap,
  step as worktreeReapStep,
  type Event as WorktreeReapEvent,
} from "./worktree-reap-machine.ts";
import { initial, step, type Event, type State } from "./merged-worktree-reap-machine.ts";

export type MergedReapDecision = State & { inspection?: CompletionInspection };

function genericAbsentRootReconciles(record: OwnedWorktree, inspection: CompletionInspection) {
  if (
    inspection.worktreeExists ||
    inspection.registeredWorktree !== false ||
    inspection.branchOid === undefined
  )
    return false;
  let machine = initialWorktreeReap(record, true, { reconcileAbsentOnly: true });
  let event: WorktreeReapEvent = {
    type: "inspected",
    inspection,
    requestedAt: new Date().toISOString(),
  };
  for (let count = 0; count < 12; count++) {
    const result = worktreeReapStep(machine, event);
    if (!result.ok) return false;
    machine = result.state;
    if (result.effect === "done") return true;
    if (result.effect === "remove") return false;
    event =
      result.effect === "save"
        ? { type: "saved" as const }
        : { type: "inspected" as const, inspection, requestedAt: new Date().toISOString() };
  }
  return false;
}

/** Gather root-worker facts. Only the reducer chooses retention or cleanup. */
export async function decideMergedWorktreeReap(
  host: Pick<WorktreeReapHost, "inspectForReap" | "commitMergedForReap">,
  record: OwnedWorktree,
  force = false,
  observedInspection?: CompletionInspection,
): Promise<MergedReapDecision> {
  const start = step(initial(), { type: "start", force, applyMergedRoot: true });
  if (!start.ok) throw new Error(start.error);
  if (start.state.decision === "audit") return start.state;
  const inspection =
    observedInspection ?? (await host.inspectForReap(record.taskId, true, record.ownerSessionId));
  const oid = inspection.branchOid;
  const baseMerged =
    oid !== undefined &&
    (await host.commitMergedForReap(record.ownerSessionId, record.taskId, oid));
  const intent = record.completion?.mergedPr;
  const prAncestry =
    oid && intent?.head
      ? {
          ancestorOid: oid,
          headOid: intent.head,
          ancestor: await host.commitMergedForReap(
            record.ownerSessionId,
            record.taskId,
            oid,
            intent.head,
          ),
        }
      : undefined;
  const completionProbe = record.completion
    ? worktreeReapStep(initialWorktreeReap(record, true), {
        type: "inspected",
        inspection,
        requestedAt: new Date().toISOString(),
      })
    : undefined;
  const completionRemovalVerified =
    !!completionProbe?.ok &&
    completionProbe.state.marker?.phase === "cleaned" &&
    (completionProbe.effect === "save" || completionProbe.effect === "done");
  const observed: Event = {
    type: "observed",
    force: false,
    owned: inspection.owned,
    active: inspection.active,
    ...(inspection.activityUnavailable
      ? { activityUnavailable: inspection.activityUnavailable }
      : {}),
    subject: {
      ownerSessionId: record.ownerSessionId,
      taskId: record.taskId,
      childId: record.childId,
      branch: record.branch,
    },
    ...(intent
      ? {
          recordedPr: {
            ownerSessionId: record.completion!.ownerSessionId,
            taskId: record.completion!.taskId,
            branch: intent.branch,
            head: intent.head,
            phase: record.completion!.phase,
          },
        }
      : {}),
    branchOid: oid,
    branchIdentity: inspection.branchIdentity,
    prAncestry,
    borrowers: (record.borrowers ?? []).map((borrower) => ({
      ownerSessionId: borrower.ownerSessionId,
      taskId: borrower.taskId,
      childId: borrower.childId,
      released: borrower.released,
    })),
    identityChanged: inspection.identityChanged,
    dirty: inspection.remainingFiles,
    ...(inspection.remainingPaths ? { dirtyPaths: inspection.remainingPaths } : {}),
    worktreeExists: inspection.worktreeExists,
    worktreeRegistered: inspection.registeredWorktree,
    reapMarker: record.reap,
    completionRemovalVerified,
    genericAbsenceReconciled: genericAbsentRootReconciles(record, inspection),
    baseMerged,
  };
  const result = step(start.state, observed);
  if (!result.ok) throw new Error(result.error);
  return { ...result.state, inspection };
}
