import { promises as fs } from "node:fs";
import {
  ownedWorktrees,
  saveOwnedWorktree,
  serialized,
  type OwnedWorktree,
} from "./subagent-worktrees.ts";
import { initial, step, type Event } from "./worktree-reap-machine.ts";
import {
  initial as initialPlan,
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

export type ReapTarget = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  reaped: boolean;
  attempt?: number;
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
  };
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
type ReapHost = WorktreeReapHost;

/** Authenticated exact-record cleanup. Never marks completion or deletes branches. */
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
  let plan: PlanState = initialPlan(input);
  function dispatch(event: PlanEvent) {
    const result = planStep(plan, event);
    if (!result.ok) throw new Error(result.error);
    plan = result.state;
    return result;
  }
  dispatch({
    type: "inventory",
    inventory: await ownedWorktrees(),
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
    const scope = dispatch({ type: "reconcile-scope", inventory: await ownedWorktrees() }).scope!;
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
  async function inspectRecord(record: OwnedWorktree, root: boolean) {
    const inspection = await host.inspectForReap(record.taskId, root, record.ownerSessionId);
    if (isMissingTargetCandidate(record)) {
      const latest = (await ownedWorktrees(record.ownerSessionId)).find(
        (row) => row.taskId === record.taskId,
      );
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
      dispatch({ type: "blocked", record, reason: String(error) });
    }
  }
  if (report().blocked.length) {
    await collectRemaining(remainingCandidates);
    throw reportError(report());
  }
  if (request.force) {
    for (const record of selected) {
      try {
        await serialized(record.ownerSessionId, record.taskId, async () => {
          const latest = (await ownedWorktrees(record.ownerSessionId)).find(
            (row) => row.taskId === record.taskId,
          );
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
  if (report().blocked.length) {
    await collectRemaining(remainingCandidates);
    throw reportError(report());
  }
  for (let index = 0; index < selected.length; index++) {
    const record = selected[index];
    try {
      await serialized(record.ownerSessionId, record.taskId, async () => {
        const latest = (await ownedWorktrees(record.ownerSessionId)).find(
          (row) => row.taskId === record.taskId,
        );
        const root = dispatch({ type: "validate-record", record, latest, auditOnly: false }).root!;
        let machine = initial(latest!, root);
        let event: Event = {
          type: "inspected",
          inspection: await inspectRecord(record, root),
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
            const current = (await ownedWorktrees(record.ownerSessionId)).find(
              (row) => row.taskId === record.taskId,
            )!;
            await saveOwnedWorktree({ ...current, reap: machine.marker });
            event = { type: "saved" };
          } else {
            await host.removeForReap(
              record.taskId,
              machine.marker!.branchOid,
              root,
              record.ownerSessionId,
              machine.marker!.branchIdentity,
            );
            event = { type: "removed" };
          }
        }
        dispatch({ type: "removed", record });
      });
    } catch (error) {
      dispatch({ type: "blocked", record, reason: String(error) });
      await collectRemaining(selected.slice(index));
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
