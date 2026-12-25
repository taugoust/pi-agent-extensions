import type { Result } from "./worktree-provision-machine.ts";
import type { CompletionInspection, WorktreeCompletion } from "./worktree-completion.ts";
import {
  sameWorktreeBranchIdentity,
  unverifiableLegacyNfsBranch,
} from "./worktree-physical-identity.ts";

type Marker = WorktreeCompletion;
type Intent = NonNullable<Marker["mergedPr"]>;

const MAX_DIAGNOSTIC_PATHS = 10;
const MAX_DIAGNOSTIC_CHARS = 1200;

/** Formats a bounded, deterministic diagnostic for paths that prevent cleanup. */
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

/** Why cleanup is blocked, or undefined when the observed state is safe to proceed. */
export function blocker(s: CompletionInspection, marker: WorktreeCompletion): string | undefined {
  if (!s.owned) return "Harness ownership cannot be verified";
  if (s.retained) return "Explicit retention or retained evidence prevents cleanup";
  if (s.activityUnavailable) return s.activityUnavailable;
  if (s.active || !s.released)
    return s.activeReason ?? "An agent or user may still be using the worktree";
  if (s.identityChanged)
    return s.checkoutUnsaved ?? "Worktree or branch identity changed or is linked elsewhere";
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

/** Validates the durable completion record against its authenticated owner and task. */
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

/** Validates a merged-PR cleanup intent supplied by the caller. */
export function validMergedPrIntent(
  value: unknown,
): value is NonNullable<WorktreeCompletion["mergedPr"]> {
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
    (intent.head === undefined ||
      (typeof intent.head === "string" && /^[a-f0-9]{40,64}$/.test(intent.head)))
  );
}

/** Merges a newly learned head into the matching recorded pull request intent. */
export function mergeIntent(recorded: Intent, intent: Intent): Intent | undefined {
  if (
    recorded.goalId !== intent.goalId ||
    recorded.ref !== intent.ref ||
    recorded.repository !== intent.repository ||
    recorded.branch !== intent.branch
  )
    return undefined;
  if (!intent.head || recorded.head === intent.head) return recorded;
  if (recorded.head) return undefined;
  return { ...recorded, head: intent.head };
}

/** Validates public request input before authorization or effects begin. */
export function validateCompletionInput(
  input: { type: "mark"; reason: string } | { type: "request"; intent: unknown },
): string | undefined {
  if (input.type === "mark")
    return !input.reason.trim() || input.reason.length > 2000
      ? "A completion rationale of 1–2000 characters is required"
      : undefined;
  return validMergedPrIntent(input.intent) ? undefined : "Invalid merged PR cleanup intent";
}
export type PrRepositoryIdentity = { host: string; path: string };
export type PrWorktreeObservation<T> = {
  record: T;
  /** Undefined, empty or partially unresolved observations prove no repository identity. */
  repositories: (PrRepositoryIdentity | undefined)[] | undefined;
};
export function mergedPrBranchCandidates<T extends { branch: string }>(
  records: T[],
  branch: string,
): T[] {
  return records.filter((record) => record.branch === branch);
}

/** Select only one exact branch and repository match. URLs are resolved by the shell. */
export function selectMergedPrWorktree<T extends { branch: string }>(
  branch: string,
  expected: PrRepositoryIdentity,
  observations: PrWorktreeObservation<T>[],
): { kind: "none" } | { kind: "ambiguous" } | { kind: "one"; record: T } {
  const matches: T[] = [];
  for (const { record, repositories } of observations) {
    if (record.branch !== branch) continue;
    if (!repositories?.length || repositories.some((identity) => !identity))
      return { kind: "none" };
    if (
      repositories.some(
        (identity) => identity!.host === expected.host && identity!.path === expected.path,
      )
    )
      matches.push(record);
  }
  if (!matches.length) return { kind: "none" };
  return matches.length === 1 ? { kind: "one", record: matches[0] } : { kind: "ambiguous" };
}

type Stage =
  | "idle"
  | "mark"
  | "inspect"
  | "refresh-ancestor"
  | "refresh-head"
  | "refresh-default"
  | "merge-head"
  | "merge-default"
  | "remove-inspect"
  | "remove-authorized"
  | "removed"
  | "delete-inspect"
  | "delete-authorized"
  | "deleted"
  | "done";
export type Effect =
  | { type: "inspect" }
  | { type: "save"; marker: Marker }
  | { type: "commitMerged"; oid: string; head?: string }
  | { type: "authorize" }
  | { type: "remove"; oid: string }
  | { type: "delete"; oid: string };
export type State = {
  stage: Stage;
  marker?: Marker;
  effects: Effect[];
  inspection?: CompletionInspection;
  afterSave?: Stage;
  afterMerge?: "remove" | "delete";
  mark?: { owner: string; actor: string; task: string; reason: string; now: string };
};
export type Event =
  | { type: "mark"; owner: string; actor: string; task: string; reason: string; now: string }
  | { type: "request"; intent: Intent }
  | { type: "cleanup" }
  | { type: "guard"; expectedOid: string; removed: boolean; inspection: CompletionInspection }
  | { type: "checked" }
  | { type: "inspection"; inspection: CompletionInspection }
  | { type: "merged"; merged: boolean }
  | { type: "saved" }
  | { type: "authorized" }
  | { type: "removed" }
  | { type: "deleted" }
  | { type: "failed"; message: string };
export type Transition = Result<State> & { error?: string };
export const initial = (marker?: Marker): State => ({ stage: "idle", marker, effects: [] });

/** Observations enter as events. This function never resolves paths or performs effects. */
export function step(state: State, event: Event): Transition {
  const reject = (error = "Unexpected completion event"): Transition => ({
    ok: false,
    state,
    error,
  });
  if (state.effects.length) {
    const expected = {
      save: "saved",
      inspect: "inspection",
      commitMerged: "merged",
      authorize: "authorized",
      remove: "removed",
      delete: "deleted",
    }[state.effects[0].type];
    if (event.type !== "failed" && event.type !== expected) return reject();
  }
  const next = (patch: Partial<State>): Transition => ({
    ok: true,
    state: { ...state, effects: [], ...patch },
  });
  const effect = (stage: Stage, value: Effect, patch: Partial<State> = {}) =>
    next({ ...patch, stage, effects: [value] });
  const save = (marker: Marker, afterSave: Stage) =>
    effect(state.stage, { type: "save", marker }, { marker, afterSave });
  const persist = (patch: Partial<Marker>, afterSave: Stage = "done") => {
    const marker = { ...state.marker!, ...patch };
    if (marker.blockedReason) marker.blockedReason = marker.blockedReason.slice(0, 2000);
    return save(marker, afterSave);
  };
  const blocked = (reason: string) => persist({ blockedReason: reason });
  const inspect = (stage: Stage) => effect(stage, { type: "inspect" });
  const probe = (stage: Stage, oid: string, head?: string) =>
    effect(stage, { type: "commitMerged", oid, head });
  const merge = (afterMerge: "remove" | "delete"): Transition => {
    const marker = state.marker!;
    if (marker.mergedPr)
      return effect(
        "merge-head",
        { type: "commitMerged", oid: marker.branchOid, head: marker.mergedPr.head },
        { afterMerge },
      );
    return afterMerge === "remove"
      ? persist({ phase: "removal-pending", blockedReason: undefined }, "remove-inspect")
      : effect("delete-authorized", { type: "authorize" });
  };
  const checkInitial = (): Transition => {
    const reason = blocker(state.inspection!, state.marker!);
    if (reason) return blocked(reason);
    return state.marker!.phase === "worktree-removed" ? inspect("delete-inspect") : merge("remove");
  };
  if (event.type === "guard") {
    if (state.stage !== "idle") return reject();
    const marker = state.marker;
    const inspection = event.inspection;
    if (
      !marker ||
      marker.phase !== (event.removed ? "worktree-removed" : "removal-pending") ||
      marker.branchOid !== event.expectedOid ||
      inspection.branchOid !== event.expectedOid ||
      !sameWorktreeBranchIdentity(marker, inspection) ||
      !inspection.released ||
      inspection.active ||
      inspection.retained ||
      inspection.identityChanged ||
      inspection.remainingFiles ||
      inspection.worktreeExists === event.removed
    )
      return reject(
        inspection.remainingFiles
          ? "Worktree cleanup preconditions changed" +
              formatRemainingPaths(inspection.remainingPaths)
          : "Worktree cleanup preconditions changed",
      );
    return next({ stage: "done", inspection });
  }
  if (event.type === "checked") {
    if (state.stage !== "inspect" || !state.inspection || state.effects.length) return reject();
    return checkInitial();
  }
  if (event.type === "failed") {
    if (!state.marker || state.stage === "idle" || state.stage === "mark" || state.stage === "done")
      return reject(event.message);
    return persist({ blockedReason: `Cleanup stopped: ${event.message}` });
  }
  if (event.type === "saved") {
    if (state.effects[0]?.type !== "save" || !state.afterSave) return reject();
    const stage = state.afterSave;
    if (stage === "remove-inspect" || stage === "delete-inspect") return inspect(stage);
    if (stage === "inspect")
      return step({ ...state, stage, effects: [], afterSave: undefined }, { type: "checked" });
    return next({ stage, afterSave: undefined });
  }
  if (event.type === "mark") {
    if (state.stage !== "idle") return reject();
    const inputError = validateCompletionInput({ type: "mark", reason: event.reason });
    if (inputError) return reject(inputError);
    if (state.marker) return next({ stage: "done" });
    return effect("mark", { type: "inspect" }, { mark: event });
  }
  if (event.type === "request") {
    if (state.stage !== "idle") return reject();
    const inputError = validateCompletionInput({ type: "request", intent: event.intent });
    if (inputError) return reject(inputError);
    if (!state.marker) return reject("Explicit completion is required before merged PR cleanup");
    const intent = state.marker.mergedPr
      ? mergeIntent(state.marker.mergedPr, event.intent)
      : event.intent;
    if (!intent) return reject("Merged PR cleanup intent does not match the recorded request");
    if (intent === state.marker.mergedPr) return next({ stage: "done" });
    return save({ ...state.marker, mergedPr: intent }, "done");
  }
  if (event.type === "cleanup") {
    if (state.stage !== "idle") return reject();
    if (!state.marker) return reject("Explicit completion is required before cleanup");
    return state.marker.phase === "cleaned" ? next({ stage: "done" }) : inspect("inspect");
  }
  if (event.type === "inspection") {
    if (state.effects[0]?.type !== "inspect") return reject();
    const s = event.inspection;
    if (state.stage === "mark") {
      const m = state.mark!;
      let branch = s;
      if (!s.worktreeExists) {
        const reap = s.reap;
        if (
          !reap ||
          reap.phase !== "cleaned" ||
          !s.owned ||
          !s.released ||
          s.retained ||
          s.active ||
          s.activityUnavailable ||
          s.identityChanged ||
          s.remainingFiles ||
          !/^[a-f0-9]{40,64}$/.test(reap.branchOid) ||
          (s.branchOid !== undefined &&
            (!reap.branchIdentity ||
              !/^[a-f0-9]{64}$/.test(reap.branchIdentity) ||
              reap.branchIdentity !== s.branchIdentity ||
              !sameWorktreeBranchIdentity(reap, s)))
        )
          return reject("Harness worktree identity cannot be verified for completion");
        branch = {
          ...s,
          branchOid: reap.branchOid,
          branchIdentity: reap.branchIdentity,
          branchName: reap.branchName,
          branchFsType: reap.branchFsType,
        };
      }
      if (!s.owned || s.identityChanged || (!s.branchOid && s.worktreeExists))
        return reject("Harness worktree identity cannot be verified for completion");
      const marker: Marker = {
        version: 1,
        taskId: m.task,
        ownerSessionId: m.owner,
        decidedBySessionId: m.actor,
        reason: m.reason.trim(),
        completedAt: m.now,
        branchOid: branch.branchOid!,
        branchIdentity: branch.branchIdentity,
        branchName: branch.branchName,
        branchFsType: branch.branchFsType,
        phase: "marked",
      };
      try {
        validateWorktreeCompletion(marker, m.owner, m.task);
      } catch {
        return reject("Invalid worktree completion record");
      }
      return save(marker, "done");
    }
    const marker = state.marker!;
    const observed = { ...state, inspection: s };
    if (state.stage === "inspect") {
      if (
        marker.mergedPr &&
        s.branchOid &&
        s.branchOid !== marker.branchOid &&
        s.owned &&
        s.released &&
        !s.active &&
        !s.retained &&
        !s.activityUnavailable &&
        !s.identityChanged &&
        !s.remainingFiles &&
        !(marker.phase === "worktree-removed" && s.worktreeExists) &&
        !(marker.branchName !== undefined && marker.branchName !== s.branchName) &&
        !unverifiableLegacyNfsBranch(marker, s)
      )
        return effect(
          "refresh-ancestor",
          { type: "commitMerged", oid: marker.branchOid, head: s.branchOid },
          { inspection: s },
        );
      return step({ ...observed, effects: [] }, { type: "checked" });
    }
    const reason = blocker(s, marker);
    if (reason) return blocked(reason);
    if (state.stage === "remove-inspect")
      return s.worktreeExists
        ? effect("remove-authorized", { type: "authorize" })
        : persist({ phase: "worktree-removed", blockedReason: undefined }, "delete-inspect");
    if (state.stage === "delete-inspect")
      return s.branchOid
        ? merge("delete")
        : persist({ phase: "cleaned", blockedReason: undefined });
    return reject();
  }
  if (event.type === "merged") {
    if (state.effects[0]?.type !== "commitMerged") return reject();
    const marker = state.marker!;
    if (state.stage === "refresh-ancestor")
      return event.merged
        ? probe("refresh-head", state.inspection!.branchOid!, marker.mergedPr!.head)
        : checkInitial();
    if (state.stage === "refresh-head" && !event.merged)
      return probe("refresh-default", state.inspection!.branchOid!);
    if (state.stage === "refresh-head" || state.stage === "refresh-default") {
      if (!event.merged) return checkInitial();
      const s = state.inspection!;
      return save(
        {
          ...marker,
          branchOid: s.branchOid!,
          branchIdentity: s.branchIdentity,
          branchName: s.branchName,
          branchFsType: s.branchFsType,
          blockedReason: undefined,
        },
        "inspect",
      );
    }
    if (state.stage === "merge-head" && !event.merged && marker.mergedPr!.head)
      return probe("merge-default", marker.branchOid);
    if (state.stage === "merge-head" || state.stage === "merge-default") {
      if (!event.merged)
        return blocked(
          marker.mergedPr!.head
            ? "Merge the remaining commits before retrying automatic cleanup."
            : "The merged PR head is unknown. Refresh merge evidence or merge the current tip " +
                "into the default branch before retrying cleanup.",
        );
      return state.afterMerge === "remove"
        ? persist({ phase: "removal-pending", blockedReason: undefined }, "remove-inspect")
        : effect("delete-authorized", { type: "authorize" });
    }
    return reject();
  }
  if (event.type === "authorized") {
    if (state.effects[0]?.type !== "authorize") return reject();
    if (state.stage === "remove-authorized")
      return effect("removed", { type: "remove", oid: state.marker!.branchOid });
    if (state.stage === "delete-authorized")
      return effect("deleted", { type: "delete", oid: state.marker!.branchOid });
    return reject();
  }
  if (event.type === "removed" && state.stage === "removed" && state.effects[0]?.type === "remove")
    return persist({ phase: "worktree-removed", blockedReason: undefined }, "delete-inspect");
  if (event.type === "deleted" && state.stage === "deleted" && state.effects[0]?.type === "delete")
    return persist({ phase: "cleaned", blockedReason: undefined });
  return reject();
}
