import { promises as fs } from "node:fs";
import {
  ownedWorktree,
  ownedWorktrees,
  worktreesNeedingCleanup,
  saveOwnedWorktree,
  serialized,
  type OwnedWorktree,
} from "./subagent-worktrees.ts";
import { initial, step, type Event } from "./worktree-reap-machine.ts";
import {
  initial as initialPlan,
  sameIdentity as sameReapIdentity,
  step as planStep,
  type State as PlanState,
  type Event as PlanEvent,
} from "./worktree-reap-plan-machine.ts";
import {
  ownedWorktreeReapHost,
  type CompletionContext,
  type CompletionSafety,
  type WorktreeReapHost,
} from "./worktree-completion-host.ts";
import { decideMergedWorktreeReap, type MergedReapDecision } from "./merged-worktree-reap.ts";
import type { CompletionInspection } from "./worktree-completion.ts";
import {
  initial as initialMergedReap,
  step as mergedReapStep,
} from "./merged-worktree-reap-machine.ts";

export type ReapTarget = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  reaped: boolean;
  attempt?: number;
  mergedRootPolicy?: boolean;
};
export type WorktreeReapRequest = {
  actorSessionId: string;
  /** Exact root identity supplied by the trusted manifest. */
  root?: Pick<ReapTarget, "ownerSessionId" | "taskId" | "childId">;
  /** Exact direct/nested targets from authenticated descendant ancestry. */
  descendants: ReapTarget[];
  /** All reachable owner sessions. Every registry record for these owners is accounted for. */
  ownedSessionIds: string[];
  context: Pick<CompletionContext, "cwd" | "isIdle" | "hasPendingMessages"> & {
    safety?: CompletionSafety;
    managedWorktreeActivity?: (path: string) => Promise<boolean>;
    /** Reap-only controller evidence. Dead unreaped co-tenants require retaining the tree. */
    managedWorktreeIdlePeers?: (path: string) => Promise<boolean>;
  };
  /** Apply dirty/merge cleanup policy to this authenticated root without narrowing descendants. */
  mergedRootPolicy?: boolean;
  /** The controller continuously proves this root was never launched and is still at its base. */
  unusedRootBase?: string;
  /** Automatic cleanup retains unfinished or unsafe trees and continues with independent ones. */
  automatic?: boolean;
  /** Explicit request to remove a borrowed physical root rather than release its attachment. */
  cleanupBorrowedRoot?: boolean;
  force?: boolean;
  reason?: string;
};
export type ReapIdentity = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  path: string;
  physicalIdentity?: OwnedWorktree["physicalIdentity"];
};
export type ReapReport = {
  scope: "registered-harness-worktrees-only";
  limitation: "Externally created or unregistered worktrees are not inventoried or removed";
  removed: string[];
  blocked: (ReapIdentity & {
    requestedRoot?: Pick<ReapTarget, "ownerSessionId" | "taskId" | "childId">;
    reason: string;
    /** Raw dirty-file observations retained for refusal policy, never inferred from prose. */
    remainingFiles?: boolean;
    remainingPaths?: string[];
  })[];
  remaining: string[];
  remainingWorktrees: ReapIdentity[];
  retainedParentWorktrees: ReapIdentity[];
  /** Refused worktrees kept while their dead owner was reaped. */
  retainedWorktrees?: (ReapIdentity & { reason: string })[];
  audited: boolean;
};
export class WorktreeReapError extends Error {
  readonly report: ReapReport;
  constructor(message: string, report: ReapReport) {
    super(message);
    this.report = report;
    this.name = "WorktreeReapError";
  }
}
/** Worker retirement keeps every checkout that its deletion plan could not remove. */
export function keptWorktreeReapReport(report: ReapReport): ReapReport {
  const kept = new Map<string, ReapIdentity & { reason: string }>(
    (report.retainedWorktrees ?? []).map((row) => [row.path, { ...row }]),
  );
  for (const row of report.remainingWorktrees)
    if (!kept.has(row.path))
      kept.set(row.path, { ...row, reason: "Cleanup stopped after another worktree was kept" });
  for (const { requestedRoot: _root, ...row } of report.blocked) kept.set(row.path, row);
  return {
    ...report,
    blocked: [],
    remaining: [],
    remainingWorktrees: [],
    retainedWorktrees: [...kept.values()],
  };
}
type ReapHost = WorktreeReapHost;

/** Authenticated exact-record cleanup. Never marks completion. Branch removal is limited to the
 * reducer-authorized clean merged worker root path. */
export async function reapOwnedWorktrees(
  host: ReapHost,
  request: WorktreeReapRequest,
): Promise<ReapReport>;
export async function reapOwnedWorktrees(request: WorktreeReapRequest): Promise<ReapReport>;
export async function reapOwnedWorktrees(
  first: ReapHost | WorktreeReapRequest,
  maybeRequest?: WorktreeReapRequest,
): Promise<ReapReport> {
  const supplied = maybeRequest ?? (first as WorktreeReapRequest);
  const { context: _context, ...input } = supplied;
  let mergedPolicy = mergedReapStep(initialMergedReap(), {
    type: "start",
    force: supplied.force === true,
    applyMergedRoot: supplied.mergedRootPolicy === true,
  });
  if (!mergedPolicy.ok) throw new Error(mergedPolicy.error);
  let plan: PlanState = initialPlan(input);
  function dispatch(event: PlanEvent) {
    const result = planStep(plan, event);
    if (!result.ok) throw new Error(result.error);
    plan = result.state;
    return result;
  }
  const inventory = async () => {
    const records = (await ownedWorktrees()).filter(
      (record) =>
        supplied.ownedSessionIds.includes(record.ownerSessionId) ||
        (supplied.root &&
          [record, ...(record.borrowers ?? [])].some(
            (identity) =>
              identity.ownerSessionId === supplied.root!.ownerSessionId &&
              identity.taskId === supplied.root!.taskId,
          )),
    );
    return worktreesNeedingCleanup(records, supplied.root);
  };
  dispatch({
    type: "inventory",
    inventory: await inventory(),
    managedActivityAvailable: !!supplied.context.managedWorktreeActivity,
  });
  if (plan.phase !== "planned") throw new Error("Reap inventory is required");
  const { request, borrowedRoot, selected, remainingCandidates } = plan;
  const report = () => {
    if (plan.phase !== "planned") throw new Error("Reap inventory is required");
    return plan.report;
  };
  async function collectRemaining(records: OwnedWorktree[]) {
    dispatch({ type: "remaining", observations: await observePaths(records) });
  }
  async function reconcile(auditOnly: boolean) {
    const scope = dispatch({
      type: "reconcile-scope",
      inventory: await inventory(),
    }).scope!;
    dispatch({
      type: "reconcile",
      observations: await observePaths(scope),
      auditOnly,
    });
  }
  const safety: CompletionSafety =
    supplied.context.safety ??
    (async (record) => dispatch({ type: "default-safety", record }).safety!);
  const ctx: CompletionContext = {
    cwd: supplied.context.cwd,
    isIdle: supplied.context.isIdle,
    hasPendingMessages: supplied.context.hasPendingMessages,
    ...(supplied.context.managedWorktreeActivity
      ? { managedWorktreeActivity: supplied.context.managedWorktreeActivity }
      : {}),
    sessionManager: { getSessionId: () => request.actorSessionId },
  };
  const host = maybeRequest
    ? (first as ReapHost)
    : ownedWorktreeReapHost(
        ctx,
        safety,
        undefined,
        undefined,
        request.root,
        request.descendants,
        request.ownedSessionIds,
        borrowedRoot ? supplied.root : undefined,
      );
  if (plan.phase !== "planned") throw new Error("Reap inventory is required");
  const isMissingTargetCandidate = (record: OwnedWorktree) =>
    plan.phase === "planned" &&
    plan.missingTargetCandidates.has(`${record.ownerSessionId}\u0000${record.taskId}`);
  const inspections = new Map<OwnedWorktree, CompletionInspection>();
  async function inspectRecord(record: OwnedWorktree, root: boolean) {
    const inspection = await host.inspectForReap(record.taskId, root, record.ownerSessionId);
    inspections.set(record, inspection);
    if (isMissingTargetCandidate(record)) {
      const latest = await ownedWorktree(record.ownerSessionId, record.taskId);
      dispatch({ type: "missing-target-inspection", record, latest, inspection });
    }
    return inspection;
  }
  for (const record of selected) {
    if (!isMissingTargetCandidate(record)) continue;
    try {
      await serialized(record.ownerSessionId, record.taskId, async () => {
        // Preflight every orphan before any ordinary removal begins.
        await inspectRecord(record, false);
      });
    } catch (error) {
      dispatch({
        type: "blocked",
        record,
        reason: String(error),
        inspection: inspections.get(record),
      });
    }
  }
  if (plan.staleRootCandidate) {
    const staleRoot = plan.staleRootCandidate;
    try {
      await serialized(staleRoot.ownerSessionId, staleRoot.taskId, async () => {
        const latestBefore = await ownedWorktree(staleRoot.ownerSessionId, staleRoot.taskId);
        const observer = maybeRequest
          ? host
          : ownedWorktreeReapHost(
              ctx,
              safety,
              undefined,
              undefined,
              {
                ownerSessionId: staleRoot.ownerSessionId,
                taskId: staleRoot.taskId,
                childId: staleRoot.childId,
              },
              request.descendants,
              request.ownedSessionIds,
            );
        const inspection = await observer.inspectForReap(
          staleRoot.taskId,
          true,
          staleRoot.ownerSessionId,
        );
        const latest = await ownedWorktree(staleRoot.ownerSessionId, staleRoot.taskId);
        if (!latestBefore || !sameReapIdentity(staleRoot, latestBefore))
          throw new Error("Stale-root registry identity changed before absence inspection");
        dispatch({ type: "stale-root-inspection", record: staleRoot, latest, inspection });
      });
    } catch (error) {
      dispatch({ type: "blocked", record: staleRoot, reason: String(error) });
    }
  }
  if (report().blocked.length) {
    await collectRemaining(
      plan.phase === "planned" ? plan.remainingCandidates : remainingCandidates,
    );
    throw reportError(report());
  }
  if (request.force) {
    for (const record of selected) {
      try {
        await serialized(record.ownerSessionId, record.taskId, async () => {
          const latest = await ownedWorktree(record.ownerSessionId, record.taskId);
          const root = dispatch({ type: "validate-record", record, latest, auditOnly: true }).root!;
          // Observe only. The reducer classifies provenance and decides whether to persist.
          const observation: Extract<PlanEvent, { type: "audit" }> = {
            type: "audit",
            record,
            latest,
            at: new Date().toISOString(),
          };
          try {
            const stat = await fs.lstat(record.path);
            observation.observedPathIdentity = {
              dev: String(stat.dev),
              ino: String(stat.ino),
              birthtimeMs: String(stat.birthtimeMs),
            };
            observation.regularDirectory = stat.isDirectory() && !stat.isSymbolicLink();
            if (
              dispatch({
                type: "audit-inspection",
                regularDirectory: observation.regularDirectory,
                recordedIdentity: !!record.physicalIdentity,
              }).inspect
            ) {
              observation.inspection = await host.inspectForReap(
                record.taskId,
                root,
                record.ownerSessionId,
              );
            }
          } catch (error) {
            observation.observationError =
              error instanceof Error ? error.message.slice(0, 2000) : String(error).slice(0, 2000);
          }
          const result = dispatch(observation);
          if (result.save) await saveOwnedWorktree(result.save);
        });
        // Preserve the force path's existing path-only observation before aggregate collection.
        dispatch({
          type: "remaining",
          observations: await observePaths([record]),
          pathsOnly: true,
        });
      } catch (error) {
        dispatch({ type: "blocked", record, reason: `Force audit failed: ${String(error)}` });
      }
    }
    await collectRemaining(selected);
    await reconcile(true);
    if (report().blocked.length) throw reportError(report());
    return report();
  }
  const rootRecord = request.mergedRootPolicy
    ? selected.find(
        (record) =>
          request.root &&
          record.ownerSessionId === request.root.ownerSessionId &&
          record.taskId === request.root.taskId &&
          record.childId === request.root.childId,
      )
    : undefined;
  if (request.mergedRootPolicy && !rootRecord) {
    mergedPolicy = mergedReapStep(mergedPolicy.state, { type: "missing-root-record" });
    if (!mergedPolicy.ok) throw new Error(mergedPolicy.error);
    throw new WorktreeReapError(mergedPolicy.state.reason!, {
      ...report(),
      blocked: [
        ...report().blocked,
        {
          ownerSessionId: request.root?.ownerSessionId ?? request.actorSessionId,
          taskId: request.root?.taskId ?? "unknown",
          childId: request.root?.childId ?? "unknown",
          path: "unknown",
          reason: mergedPolicy.state.reason!,
        },
      ],
    });
  }
  let rootAbsenceOnly = false;
  if (request.mergedRootPolicy && rootRecord) {
    let preflight: MergedReapDecision | undefined;
    await serialized(rootRecord.ownerSessionId, rootRecord.taskId, async () => {
      const latest = await ownedWorktree(rootRecord.ownerSessionId, rootRecord.taskId);
      const root = dispatch({
        type: "validate-record",
        record: rootRecord,
        latest,
        auditOnly: false,
      }).root!;
      const inspection = await host.inspectForReap(
        rootRecord.taskId,
        root,
        rootRecord.ownerSessionId,
      );
      preflight = await decideMergedWorktreeReap(
        host,
        latest!,
        false,
        inspection,
        supplied.automatic === true,
      );
    });
    rootAbsenceOnly =
      preflight?.decision === "reconcile-root" ||
      preflight?.decision === "retry-branch" ||
      preflight?.decision === "done";
    if (preflight?.decision === "refuse" && !supplied.automatic) {
      dispatch({
        type: "blocked",
        record: rootRecord,
        reason: preflight.reason ?? "Worktree cleanup was refused",
        inspection: preflight.inspection,
      });
      await collectRemaining(selected);
      throw reportError(report());
    }
  }
  for (let index = 0; index < selected.length; index++) {
    const record = selected[index];
    try {
      await serialized(record.ownerSessionId, record.taskId, async () => {
        const latest = await ownedWorktree(record.ownerSessionId, record.taskId);
        const root = dispatch({ type: "validate-record", record, latest, auditOnly: false }).root!;
        const inspection = await inspectRecord(record, root);
        const mergedDecision =
          (request.mergedRootPolicy && root) ||
          request.descendants.some(
            (target) =>
              target.ownerSessionId === record.ownerSessionId &&
              target.taskId === record.taskId &&
              target.childId === record.childId &&
              target.mergedRootPolicy,
          )
            ? await decideMergedWorktreeReap(
                host,
                latest!,
                false,
                inspection,
                supplied.automatic === true,
              )
            : undefined;
        if (supplied.automatic && !root) {
          const automatic = await decideMergedWorktreeReap(host, latest!, false, inspection, true);
          if (automatic.decision === "retain")
            throw new Error(automatic.reason ?? "Unmerged worktree is kept for follow-up");
        }
        let machine = initial(latest!, root, {
          ...((root && rootAbsenceOnly) ||
          mergedDecision?.decision === "reconcile-root" ||
          mergedDecision?.decision === "retry-branch" ||
          mergedDecision?.decision === "done"
            ? { reconcileAbsentOnly: true }
            : {}),
        });
        if (mergedDecision?.decision === "refuse")
          throw new Error(mergedDecision.reason ?? "Worktree cleanup was refused");
        if (root && (await supplied.context.managedWorktreeIdlePeers?.(record.path))) {
          dispatch({ type: "idle-peer-root", record, inspection });
          return;
        }
        if (mergedDecision?.decision === "retain") {
          mergedPolicy = mergedReapStep(mergedDecision, { type: "retained-reported" });
          if (!mergedPolicy.ok) throw new Error(mergedPolicy.error);
          dispatch({
            type: "retained-root",
            record,
            reason: mergedPolicy.state.reason ?? "Worktree retained",
            exists: inspection.worktreeExists,
          });
          return;
        }
        if (
          mergedDecision &&
          mergedDecision.decision !== "remove" &&
          mergedDecision.decision !== "retry-branch" &&
          mergedDecision.decision !== "reconcile-root" &&
          mergedDecision.decision !== "done"
        )
          throw new Error("Merged worktree cleanup did not authorize removal");
        let event: Event = {
          type: "inspected",
          inspection,
          requestedAt: new Date().toISOString(),
        };
        for (;;) {
          const result = step(machine, event);
          if (!result.ok) throw new Error(result.error);
          machine = result.state;
          if (result.effect === "done") break;
          if (result.effect === "inspect") {
            event = {
              type: "inspected",
              inspection: await inspectRecord(record, root),
              requestedAt: new Date().toISOString(),
            };
          } else if (result.effect === "save") {
            const current = (await ownedWorktree(record.ownerSessionId, record.taskId))!;
            await saveOwnedWorktree({ ...current, reap: machine.marker });
            event = { type: "saved" };
          } else {
            await host.removeForReap(
              record.taskId,
              machine.marker!.branchOid,
              root,
              record.ownerSessionId,
              machine.marker!.branchIdentity,
              mergedDecision?.decision === "remove",
            );
            event = { type: "removed" };
          }
        }
        const deleteRootBranch =
          (mergedDecision?.decision === "remove" &&
            mergedDecision.deleteBranchAfterReconcile !== false) ||
          mergedDecision?.decision === "retry-branch" ||
          (mergedDecision?.decision === "reconcile-root" &&
            mergedDecision.deleteBranchAfterReconcile === true);
        const deleteUnusedBranch =
          root && supplied.unusedRootBase !== undefined && latest!.branchCreatedByChild === true;
        if (deleteRootBranch || deleteUnusedBranch) {
          if (!machine.marker?.branchIdentity)
            throw new Error("Branch identity is unavailable after worktree cleanup");
          await host.deleteBranchForReap(
            record.taskId,
            machine.marker.branchOid,
            machine.marker.branchIdentity,
            record.ownerSessionId,
            deleteUnusedBranch ? supplied.unusedRootBase : undefined,
          );
        }
        dispatch({ type: "removed", record });
        if (
          (mergedDecision?.decision === "reconcile-root" ||
            mergedDecision?.decision === "remove") &&
          mergedDecision.deleteBranchAfterReconcile === false
        ) {
          mergedPolicy = mergedReapStep(mergedDecision, { type: "retained-reported" });
          if (!mergedPolicy.ok) throw new Error(mergedPolicy.error);
          dispatch({
            type: "retained-root",
            record,
            reason: mergedPolicy.state.reason ?? "Local branch retained",
            exists: false,
          });
        }
      });
    } catch (error) {
      try {
        await serialized(record.ownerSessionId, record.taskId, async () => {
          const latest = await ownedWorktree(record.ownerSessionId, record.taskId);
          const root = dispatch({
            type: "validate-record",
            record,
            latest,
            auditOnly: false,
          }).root!;
          await inspectRecord(record, root);
        });
      } catch {
        // Preserve the last authenticated observation when ownership or inspection is unavailable.
      }
      dispatch({
        type: "blocked",
        record,
        reason: String(error),
        inspection: inspections.get(record),
      });
      await collectRemaining(selected.slice(index));
      if (supplied.automatic) continue;
      break;
    }
  }
  if (!report().blocked.length) await reconcile(false);
  if (report().blocked.length) throw reportError(report());
  return report();
}
async function observePaths(records: OwnedWorktree[]) {
  return Promise.all(
    records.map(async (record) => ({ record, exists: await exists(record.path) })),
  );
}
function reportError(report: ReapReport) {
  return new WorktreeReapError(formatBlockers(report), report);
}
async function exists(path: string) {
  try {
    await fs.lstat(path);
    return true;
  } catch (error: any) {
    return error.code !== "ENOENT";
  }
}
function formatBlockers(report: ReapReport) {
  const remaining = [...new Set(report.remaining)];
  return `Worktree reap blocked.\n${report.blocked
    .map(
      (row) => `${row.ownerSessionId}/${row.taskId}/${row.childId} (${row.path}):\n${row.reason}`,
    )
    .join(
      "\n",
    )}\nRemaining paths:\n${remaining.map((path) => `  ${path}`).join("\n") || "  none removed"}`;
}
