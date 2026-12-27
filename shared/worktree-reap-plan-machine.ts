import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type { ReapIdentity, ReapReport, WorktreeReapRequest } from "./worktree-reap.ts";
import type { CompletionInspection } from "./worktree-completion.ts";
import { sameWorktreeBranchIdentity } from "./worktree-physical-identity.ts";
import { formatRemainingPaths } from "./worktree-completion-machine.ts";

type Request = Omit<WorktreeReapRequest, "context">;
type Audit = NonNullable<OwnedWorktree["reapAudits"]>[number];
export type Observation = {
  record: OwnedWorktree;
  exists: boolean;
};
export type State =
  | { phase: "inventory"; supplied: Request }
  | {
      phase: "planned";
      supplied: Request;
      request: Request;
      borrowedRoot?: OwnedWorktree;
      staleRootCandidate?: OwnedWorktree;
      staleRootReconciled: boolean;
      records: OwnedWorktree[];
      retainedRecords: OwnedWorktree[];
      selected: OwnedWorktree[];
      remainingCandidates: OwnedWorktree[];
      targets: Map<string, Request["descendants"][number]>;
      missingTargetCandidates: Set<string>;
      missingTargetReconciled: Set<string>;
      report: ReapReport;
    };
export type Event =
  | {
      type: "inventory";
      inventory: OwnedWorktree[];
      managedActivityAvailable?: boolean;
    }
  | { type: "remaining"; observations: Observation[]; pathsOnly?: boolean }
  | { type: "reconcile-scope"; inventory: OwnedWorktree[] }
  | { type: "audit-inspection"; regularDirectory: boolean; recordedIdentity: boolean }
  | { type: "validate-record"; record: OwnedWorktree; latest?: OwnedWorktree; auditOnly: boolean }
  | {
      type: "blocked";
      record: OwnedWorktree;
      reason: string;
      inspection?: Pick<CompletionInspection, "remainingFiles" | "remainingPaths">;
    }
  | { type: "removed"; record: OwnedWorktree }
  | { type: "retained-root"; record: OwnedWorktree; reason: string; exists: boolean }
  | { type: "idle-peer-root"; record: OwnedWorktree; inspection: CompletionInspection }
  | { type: "default-safety"; record: OwnedWorktree }
  | {
      type: "missing-target-inspection";
      record: OwnedWorktree;
      latest?: OwnedWorktree;
      inspection: CompletionInspection;
    }
  | {
      type: "stale-root-inspection";
      record: OwnedWorktree;
      latest?: OwnedWorktree;
      inspection: CompletionInspection;
    }
  | { type: "reconcile"; observations: Observation[]; auditOnly: boolean }
  | {
      type: "audit";
      record: OwnedWorktree;
      latest?: OwnedWorktree;
      at: string;
      observedPathIdentity?: Audit["observedPathIdentity"];
      regularDirectory?: boolean;
      inspection?: CompletionInspection;
      observationError?: string;
    }
  | {
      type: "removal-guard";
      record: OwnedWorktree;
      inspection: CompletionInspection;
      root: boolean;
      branchOid: string;
      branchIdentity?: string;
    };
export type Result =
  | { ok: false; error: string }
  | {
      ok: true;
      state: State;
      save?: OwnedWorktree;
      inspect?: boolean;
      scope?: OwnedWorktree[];
      root?: boolean;
      safety?: { active: boolean; retained: false };
    };
export const initial = (supplied: Request): State => ({ phase: "inventory", supplied });
const key = (row: { ownerSessionId: string; taskId: string }) =>
  `${row.ownerSessionId}\0${row.taskId}`;
const same = (
  a: { ownerSessionId: string; taskId: string; childId: string },
  b: { ownerSessionId: string; taskId: string; childId: string } | undefined,
) => !!b && key(a) === key(b) && a.childId === b.childId;
export const sameIdentity = (a: OwnedWorktree, b: OwnedWorktree) =>
  same(a, b) &&
  a.path === b.path &&
  a.repo === b.repo &&
  a.commonDir === b.commonDir &&
  a.branch === b.branch &&
  JSON.stringify(a.physicalIdentity) === JSON.stringify(b.physicalIdentity) &&
  JSON.stringify(a.checkoutIdentity) === JSON.stringify(b.checkoutIdentity);
export function identity(record: OwnedWorktree): ReapIdentity {
  return {
    ownerSessionId: record.ownerSessionId,
    taskId: record.taskId,
    childId: record.childId,
    path: record.path,
    ...(record.physicalIdentity ? { physicalIdentity: record.physicalIdentity } : {}),
  };
}
function reconciliationScope(
  state: Extract<State, { phase: "planned" }>,
  inventory: OwnedWorktree[],
) {
  const owners = new Set(state.request.ownedSessionIds);
  return inventory.filter(
    (row) =>
      (owners.has(row.ownerSessionId) ||
        (!!state.request.root && key(row) === key(state.request.root))) &&
      !state.report.retainedParentWorktrees.some((retained) => same(retained, row)) &&
      !state.retainedRecords.some((retained) => sameIdentity(retained, row)),
  );
}
const reject = (error: string): Result => ({ ok: false, error });
/** All paths and physical/Git observations are opaque input facts. */
export function step(state: State, event: Event): Result {
  if (event.type === "removal-guard") {
    const s = event.inspection;
    if (!s.owned) return reject("Harness ownership cannot be verified");
    if (!event.root && !s.released) return reject("Worktree lifecycle is not released");
    if (s.retained) return reject("Explicit retention or retained evidence prevents worktree reap");
    if (s.activityUnavailable) return reject(s.activityUnavailable);
    if (s.active) return reject("An agent, process, or user is still using the worktree");
    if (s.identityChanged)
      return reject("Worktree path, physical identity, repository, or branch identity changed");
    if (s.remainingFiles)
      return reject(
        "Worktree contains remaining files or protected repository state" +
          formatRemainingPaths(s.remainingPaths),
      );
    if (!s.worktreeExists) return reject("Recorded worktree path is missing before removal");
    const expected = event.record.reap
      ? {
          ...event.record.reap,
          branchOid: event.branchOid,
          branchIdentity: event.branchIdentity ?? event.record.reap.branchIdentity,
        }
      : {
          branchOid: event.branchOid,
          branchIdentity: event.branchIdentity,
          branchName: event.record.branch,
        };
    if (!sameWorktreeBranchIdentity(expected, s))
      return reject("Branch identity or history changed since reap intent");
    return { ok: true, state };
  }
  if (event.type === "inventory") {
    if (state.phase !== "inventory") return reject("Unexpected reap inventory");
    const { supplied } = state;
    const { inventory } = event;
    const borrowed =
      supplied.root && !inventory.some((row) => key(row) === key(supplied.root!))
        ? inventory.filter((row) => row.borrowers?.some((b) => same(b, supplied.root)))
        : [];
    if (borrowed.length > 1)
      return reject("Ambiguous worktree attachment ownership. Refusing reap");
    const borrowedRoot = borrowed[0];
    const retainBorrowedRoot = !!borrowedRoot && !supplied.cleanupBorrowedRoot && !supplied.force;
    const request: Request = borrowedRoot
      ? {
          ...supplied,
          root: retainBorrowedRoot
            ? undefined
            : {
                ownerSessionId: borrowedRoot.ownerSessionId,
                taskId: borrowedRoot.taskId,
                childId: borrowedRoot.childId,
              },
        }
      : supplied;
    const targets = new Map(request.descendants.map((row) => [key(row), row]));
    if (targets.size !== request.descendants.length)
      return reject("Duplicate attributed reap target");
    if (!request.actorSessionId) return reject("Authenticated actor session is required");
    // UTF-8 bytes without platform APIs or implicit filesystem observations.
    if (
      request.force &&
      (!request.reason?.trim() || new TextEncoder().encode(request.reason).length > 1000)
    )
      return reject("Force audit requires a reason of 1–1000 bytes");
    const owners = new Set(request.ownedSessionIds);
    const records = inventory.filter(
      (row) => owners.has(row.ownerSessionId) && !(retainBorrowedRoot && same(row, borrowedRoot)),
    );
    const rootCandidate = request.root && inventory.find((row) => key(row) === key(request.root!));
    if (rootCandidate && !records.some((row) => key(row) === key(rootCandidate)))
      records.push(rootCandidate);
    const report: ReapReport = {
      scope: "registered-harness-worktrees-only",
      limitation: "Externally created or unregistered worktrees are not inventoried or removed",
      removed: [],
      blocked: [],
      remaining: [],
      remainingWorktrees: [],
      retainedParentWorktrees: retainBorrowedRoot ? [identity(borrowedRoot!)] : [],
      audited: !!request.force,
    };
    if (borrowedRoot && !retainBorrowedRoot && !borrowedRoot.released && !request.force)
      report.blocked.push({
        ...identity(borrowedRoot),
        requestedRoot: supplied.root,
        reason:
          "Borrowed worktree creator/supervisor remains attached. " +
          "Retain the shared tree and reap its owner instead",
      });
    const rootRecord = rootCandidate?.childId === request.root?.childId ? rootCandidate : undefined;
    const mismatch = !!request.root && !!rootCandidate && !rootRecord;
    if (mismatch && !request.force)
      report.blocked.push({
        ...identity(rootCandidate!),
        requestedRoot: request.root,
        reason:
          "Manifest root identity does not match the current registry child. " +
          "Refusing to remove a newer or replaced attempt",
      });
    const missingTargetCandidates = new Set<string>();
    for (const record of records) {
      if (request.root && key(record) === key(request.root)) continue;
      const target = targets.get(key(record));
      if (!request.force) {
        if (!target || target.childId !== record.childId) {
          const candidate =
            !target &&
            event.managedActivityAvailable === true &&
            request.actorSessionId === record.ownerSessionId &&
            record.released &&
            !!record.physicalIdentity &&
            !!record.checkoutIdentity;
          if (candidate) missingTargetCandidates.add(key(record));
          else
            report.blocked.push({
              ...identity(record),
              reason:
                "Owned registry record is missing exact authenticated ancestry/lifecycle evidence",
            });
        } else if (!target.reaped || !record.released)
          report.blocked.push({
            ...identity(record),
            reason: "Descendant is not verified reaped and released",
          });
      }
    }
    const selected = records
      .filter((row) => !request.root || key(row) !== key(request.root))
      .sort(
        (a, b) =>
          a.taskId.localeCompare(b.taskId) || a.ownerSessionId.localeCompare(b.ownerSessionId),
      );
    if (request.force && mismatch && rootCandidate) selected.push(rootCandidate);
    else if (rootRecord) selected.push(rootRecord);
    return {
      ok: true,
      state: {
        phase: "planned",
        supplied,
        request,
        borrowedRoot,
        staleRootCandidate: mismatch && !request.force ? rootCandidate : undefined,
        staleRootReconciled: false,
        targets,
        missingTargetCandidates,
        missingTargetReconciled: new Set(),
        records,
        retainedRecords: [],
        selected,
        report,
        remainingCandidates:
          mismatch && rootCandidate && !selected.some((row) => sameIdentity(row, rootCandidate))
            ? [...selected, rootCandidate]
            : selected,
      },
    };
  }
  if (state.phase !== "planned") return reject("Reap inventory is required");
  if (event.type === "audit-inspection")
    return { ok: true, state, inspect: event.regularDirectory && event.recordedIdentity };
  if (event.type === "reconcile-scope")
    return { ok: true, state, scope: reconciliationScope(state, event.inventory) };
  if (event.type === "default-safety")
    return {
      ok: true,
      state,
      safety: {
        // Root activity comes from its authenticated controller and the separate process gate.
        active:
          !same(event.record, state.request.root) &&
          state.targets.get(key(event.record))?.reaped !== true &&
          !state.missingTargetCandidates.has(key(event.record)),
        retained: false,
      },
    };
  if (event.type === "stale-root-inspection") {
    const requested = state.request.root;
    if (
      !requested ||
      !state.staleRootCandidate ||
      event.record.childId === requested.childId ||
      key(event.record) !== key(requested) ||
      !sameIdentity(event.record, state.staleRootCandidate)
    )
      return reject("Stale-root reconciliation does not match the newer registry identity");
    if (!event.latest || !sameIdentity(event.record, event.latest))
      return reject("Stale-root registry identity changed");
    if (!event.record.released || !event.latest.released)
      return reject("Stale-root worktree lifecycle is not released");
    const inspection = event.inspection;
    if (!inspection.owned || !inspection.released)
      return reject("Stale-root ownership cannot be verified");
    if (inspection.retained || inspection.active || inspection.activityUnavailable)
      return reject("Stale-root activity or retention prevents reconciliation");
    if (inspection.identityChanged || inspection.remainingFiles)
      return reject("Stale-root checkout identity or contents prevent reconciliation");
    if (inspection.worktreeExists || inspection.registeredWorktree !== false)
      return reject("Stale-root checkout or Git registration is present");
    const report = {
      ...state.report,
      blocked: state.report.blocked.filter(
        (row) => row.requestedRoot?.childId !== requested.childId,
      ),
    };
    return {
      ok: true,
      state: {
        ...state,
        report,
        staleRootReconciled: true,
        retainedRecords: [...state.retainedRecords, event.record],
        remainingCandidates: state.remainingCandidates.filter(
          (row) => !sameIdentity(row, event.record),
        ),
      },
    };
  }
  if (event.type === "missing-target-inspection") {
    const recordKey = key(event.record);
    if (!state.missingTargetCandidates.has(recordKey))
      return reject("Worktree is not an authenticated missing-target candidate");
    if (state.request.actorSessionId !== event.record.ownerSessionId)
      return reject("Missing-target reconciliation requires the exact worktree owner");
    if (!event.latest || !sameIdentity(event.record, event.latest))
      return reject("Owned registry identity changed");
    const inspection = event.inspection;
    if (!inspection.owned) return reject("Harness ownership cannot be verified");
    if (!inspection.released || !event.latest.released)
      return reject("Worktree lifecycle is not released");
    if (inspection.retained) return reject("Explicit retention or retained evidence prevents reap");
    if (inspection.activityUnavailable) return reject(inspection.activityUnavailable);
    if (inspection.active) return reject("An agent, process, or user is still using the worktree");
    if (inspection.identityChanged)
      return reject("Worktree path, physical identity, repository, or branch identity changed");
    if (inspection.remainingFiles)
      return reject("Worktree contains remaining files or protected repository state");
    if (inspection.worktreeExists)
      return reject("Missing-target reconciliation requires an absent worktree path");
    if (inspection.registeredWorktree !== false)
      return reject("Missing-target reconciliation requires absent Git worktree registration");
    if (
      inspection.branchOid !== undefined &&
      !/^[a-f0-9]{64}$/.test(inspection.branchIdentity ?? "")
    )
      return reject("Missing-target branch identity is unavailable");
    return {
      ok: true,
      state: {
        ...state,
        missingTargetReconciled: new Set(state.missingTargetReconciled).add(recordKey),
      },
    };
  }
  const report: ReapReport = {
    ...state.report,
    blocked: [...state.report.blocked],
    removed: [...state.report.removed],
    remaining: [...state.report.remaining],
    remainingWorktrees: [...state.report.remainingWorktrees],
  };
  const next = { ...state, report };
  if (event.type === "idle-peer-root") {
    // Retention permits the worker reap, not unsafe checkout cleanup. Keep every removal
    // guard, including independent process activity, dirty files and borrower attachments.
    const guard = step(state, {
      type: "removal-guard",
      record: event.record,
      inspection: event.inspection,
      root: true,
      branchOid: event.inspection.branchOid ?? "",
      branchIdentity: event.inspection.branchIdentity,
    });
    if (!guard.ok) return guard;
    return step(state, {
      type: "retained-root",
      record: event.record,
      reason: "Finished workers still share this worktree. Retry guarded cleanup after their reap.",
      exists: event.inspection.worktreeExists,
    });
  }
  if (event.type === "retained-root") {
    const target = state.targets.get(key(event.record));
    if (
      !(
        same(event.record, state.request.root) ||
        (target?.mergedRootPolicy && same(event.record, target))
      ) ||
      !state.records.some((record) => sameIdentity(record, event.record))
    )
      return reject("Only authenticated cleanup policy targets may retain worktrees");
    if (state.retainedRecords.some((record) => sameIdentity(record, event.record)))
      return { ok: true, state };
    report.retainedWorktrees ??= [];
    report.retainedWorktrees.push({ ...identity(event.record), reason: event.reason });
    if (event.exists) {
      if (!report.remaining.includes(event.record.path)) report.remaining.push(event.record.path);
      if (!report.remainingWorktrees.some((row) => same(row, event.record)))
        report.remainingWorktrees.push(identity(event.record));
    }
    return {
      ok: true,
      state: { ...next, retainedRecords: [...state.retainedRecords, event.record] },
    };
  }
  if (event.type === "validate-record") {
    if (!event.latest || !sameIdentity(event.record, event.latest))
      return reject("Owned registry identity changed");
    const root = !!state.request.root && key(event.record) === key(state.request.root);
    const target = state.targets.get(key(event.record));
    if (
      !event.auditOnly &&
      !root &&
      ((!target?.reaped && !state.missingTargetReconciled.has(key(event.record))) ||
        !event.latest.released)
    )
      return reject("Descendant is not verified reaped and released");
    return { ok: true, state, root };
  }
  if (event.type === "blocked")
    report.blocked.push({
      ...identity(event.record),
      reason: event.inspection?.remainingFiles
        ? "Worktree contains uncommitted changes" +
          formatRemainingPaths(event.inspection.remainingPaths)
        : event.reason,
      ...(event.inspection
        ? {
            remainingFiles: event.inspection.remainingFiles,
            ...(event.inspection.remainingPaths
              ? { remainingPaths: [...event.inspection.remainingPaths] }
              : {}),
          }
        : {}),
    });
  if (event.type === "removed") report.removed.push(event.record.path);
  if (event.type === "remaining") {
    const identities = new Map(report.remainingWorktrees.map((row) => [key(row), row]));
    for (const { record, exists } of event.observations) {
      if (!exists) continue;
      if (!event.pathsOnly) identities.set(key(record), identity(record));
      if (!report.remaining.includes(record.path)) report.remaining.push(record.path);
    }
    report.remainingWorktrees = [...identities.values()];
  }
  if (event.type === "reconcile") {
    const scope = reconciliationScope(
      state,
      event.observations.map(({ record }) => record),
    );
    const current = event.observations.filter(({ record }) => scope.includes(record));
    for (const { record: row, exists } of current) {
      const known = state.records.some((record) => sameIdentity(record, row));
      if (!known || (!event.auditOnly && exists))
        report.blocked.push({
          ...identity(row),
          reason: known
            ? "Registered owned worktree remains after cleanup. Retry guarded reconciliation"
            : "Attributable worktree inventory changed during reap. Retry to reconcile or audit " +
              "its exact identity",
        });
    }
    if (report.blocked.length) return step(next, { type: "remaining", observations: current });
  }
  if (event.type === "audit") {
    if (!state.request.force) return reject("Force audit was not requested");
    const { record, latest } = event;
    if (!latest || !sameIdentity(record, latest)) return reject("Owned registry identity changed");
    const isRoot = !!state.request.root && key(record) === key(state.request.root);
    let uncertainty = event.observationError;
    let provenance: Audit["provenance"] = "uncertain";
    if (!uncertainty) {
      if (!event.regularDirectory)
        uncertainty = "Recorded path is not a regular worktree directory";
      else if (!record.physicalIdentity) uncertainty = "Registry physical identity is unavailable";
      else if (event.inspection?.identityChanged || !event.inspection?.worktreeExists)
        uncertainty = "Worktree provenance could not be verified";
      else provenance = "verified";
    }
    if (!event.observedPathIdentity && uncertainty?.includes("ENOENT")) provenance = "missing";
    const audit: Audit = {
      at: event.at,
      actorSessionId: state.request.actorSessionId,
      ...(state.supplied.root ? { root: state.supplied.root } : {}),
      recordedIdentity: {
        ownerSessionId: record.ownerSessionId,
        taskId: record.taskId,
        childId: record.childId,
      },
      ...(isRoot ? { requestedRoot: state.supplied.root } : {}),
      reason: state.request.reason!.trim(),
      path: record.path,
      ...(record.physicalIdentity ? { recordedPhysicalIdentity: record.physicalIdentity } : {}),
      ...(event.observedPathIdentity ? { observedPathIdentity: event.observedPathIdentity } : {}),
      provenance,
      ...(uncertainty ? { uncertainty } : {}),
    };
    const audits = latest.reapAudits ?? [];
    const auditIdentity = (entry: Audit) => JSON.stringify({ ...entry, at: undefined });
    if (audits.some((entry) => auditIdentity(entry) === auditIdentity(audit)))
      return { ok: true, state };
    if (audits.length >= 32)
      return reject(
        "Durable worktree reap audit history is full. Operator review/archive required",
      );
    return { ok: true, state, save: { ...latest, reapAudits: [...audits, audit] } };
  }
  return { ok: true, state: next };
}
