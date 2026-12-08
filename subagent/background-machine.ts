import type {
  BackgroundSubagentRecord as Record,
  BackgroundSubagentChild as Child,
  BackgroundSubagentChildStatus,
  BackgroundSubagentChildDescriptor,
  BackgroundSubagentNotificationState,
} from "./background.js";

export type ChildGroup = { sessionId: string; children: Map<number, Child>; updatedAt: string };
export type State = {
  pendingLaunches?: Map<string, string>;
  selectedLaunches?: string[];
  selectedJobs?: string[];
  reaping?: Set<string>;
  reaped?: Set<string>;
  groups?: Map<string, ChildGroup>;
  removals?: string[];
  record?: Record;
  session?: { phase: "active" | "reloading" | "closed"; generation: number };
  child?: Child;
  notifications?: BackgroundSubagentNotificationState;
};
export type Event =
  | { type: "session-select"; sessionId: string; records: Record[]; includePending: boolean }
  | { type: "storage-write"; directory: string }
  | { type: "reap-revalidate"; directory: string; unchanged: boolean; busy: boolean }
  | { type: "pending-admit"; id: string; sessionId: string }
  | { type: "pending-release"; id: string }
  | { type: "reap-reserve"; directory: string }
  | { type: "reap-publish"; directory: string }
  | { type: "reap-release"; directory: string }
  | { type: "start"; record: Record; active: number; limit: number; generation: number }
  | { type: "launch-check"; generation: number; active?: number; limit?: number; aborted?: boolean }
  | {
      type: "reap";
      sessionId: string;
      force?: unknown;
      reason?: string;
      reasonBytes: number;
      busy: boolean;
    }
  | { type: "reap-snapshot"; persisted: Record; id: string; sessionId: string }
  | { type: "reap-executor"; observation: "alive" | "unknown" | "dead" }
  | { type: "reap-worktrees"; optedIn: boolean; force: boolean }
  | { type: "progress"; text: string; now: string }
  | { type: "finish"; status: "completed" | "failed" | "cancelled"; now: string }
  | { type: "settle"; aborted: boolean; failed: boolean; now: string }
  | { type: "executor-proof"; pid: number; migrated: boolean }
  | { type: "cancel"; controller: boolean; now: string }
  | { type: "recover"; owned: boolean; now: string }
  | { type: "refresh"; record: Record }
  | { type: "reload" }
  | { type: "activate" }
  | { type: "adopt" }
  | { type: "adoption-timeout"; current: boolean }
  | { type: "close" }
  | {
      type: "child-register";
      record: Record;
      descriptors: BackgroundSubagentChildDescriptor[];
      now: string;
    }
  | { type: "child-reconcile"; record: Record; now: string }
  | { type: "child-prune"; protectedId?: string; maximum: number }
  | { type: "child-remove-session"; sessionId: string }
  | { type: "child-progress"; child: Child }
  | { type: "child-terminal"; record: Record; failedPendingChild?: number; now: string }
  | { type: "prune"; index: number; maximum: number; cutoff: number }
  | { type: "retention"; records: Record[]; maximum: number; cutoff: number }
  | { type: "notify-marker"; reserved: boolean }
  | { type: "notify-reconcile"; id: string; kind: "notification" | "operation"; durable: boolean }
  | {
      type: "notify";
      action: "stage" | "accepted" | "in-flight-accepted" | "consumed" | "begin" | "clear";
      id: string;
    }
  | { type: "claim"; id: string; token: symbol }
  | { type: "release"; id: string; token: symbol };
export type Result =
  | { accepted: true; state: State; changed: boolean }
  | { accepted: false; state: State; reason: string; aborted?: boolean };

export const active = (record: Pick<Record, "status">): boolean =>
  record.status === "running" || record.status === "cancelling";
export const childActive = (child: Pick<Child, "status">): boolean =>
  child.status === "pending" || child.status === "running";

/** All time, executor identity and durable marker observations are supplied by the shell. */
export function step(state: State, event: Event): Result {
  const reject = (reason: string, aborted = false): Result => ({
    accepted: false,
    state,
    reason,
    aborted,
  });
  const accept = (next: State, changed = true): Result => ({
    accepted: true,
    state: next,
    changed,
  });
  const record = state.record;
  const session = state.session;
  switch (event.type) {
    case "session-select":
      return accept({
        ...state,
        selectedLaunches: [...(state.pendingLaunches ?? [])]
          .filter(([, sessionId]) => sessionId === event.sessionId)
          .map(([id]) => id),
        selectedJobs: event.records
          .filter(
            (record) =>
              record.sessionId === event.sessionId &&
              active(record) &&
              (event.includePending || !state.pendingLaunches?.has(record.id)),
          )
          .map((record) => record.id),
      });
    case "storage-write":
      if (state.reaping?.has(event.directory) || state.reaped?.has(event.directory))
        return reject("Reaped or reaping background subagent");
      return accept(state, false);
    case "reap-revalidate":
      if (!event.unchanged || event.busy || !state.reaping?.has(event.directory))
        return reject(
          "Legacy native state or activity changed during reap. Retained storage was not removed",
        );
      return accept(state, false);
    case "pending-admit": {
      const pending = new Map(state.pendingLaunches);
      if (pending.has(event.id)) return reject("launch already pending");
      pending.set(event.id, event.sessionId);
      return accept({ ...state, pendingLaunches: pending });
    }
    case "pending-release": {
      const pending = new Map(state.pendingLaunches);
      if (!pending.delete(event.id)) return reject("launch not pending");
      return accept({ ...state, pendingLaunches: pending });
    }
    case "reap-reserve": {
      if (state.reaping?.has(event.directory)) return reject("reap already in flight");
      if (state.reaped?.has(event.directory)) return reject("storage already reaped");
      const reaping = new Set(state.reaping);
      reaping.add(event.directory);
      return accept({ ...state, reaping });
    }
    case "reap-publish": {
      if (!state.reaping?.has(event.directory)) return reject("reap not reserved");
      if (state.reaped?.has(event.directory)) return reject("storage already reaped");
      const reaped = new Set(state.reaped);
      reaped.add(event.directory);
      return accept({ ...state, reaped });
    }
    case "reap-release": {
      const reaping = new Set(state.reaping);
      if (!reaping.delete(event.directory)) return reject("reap not reserved");
      return accept({ ...state, reaping });
    }
    case "launch-check":
      if (!session || session.phase !== "active" || session.generation !== event.generation)
        return reject("Owning Pi session changed before background subagent launch");
      if (event.aborted) return reject("Background subagent launch cancelled", true);
      if (event.active !== undefined && event.limit !== undefined && event.active >= event.limit)
        return reject(`Background subagent concurrency limit reached (${event.limit})`);
      return accept(state, false);
    case "reap":
      if (!record) return reject("Unknown background subagent");
      if (!event.sessionId || record.sessionId !== event.sessionId)
        return reject("Legacy subagent belongs to another Pi session");
      if (record.backend !== "native")
        return reject(
          "AgentSH groups cannot be reaped here. Use AgentSH's supported lifecycle controls. " +
            "No state was removed.",
        );
      if (event.force === true && (!event.reason?.trim() || event.reasonBytes > 1000))
        return reject(
          "Forced legacy reap requires a non-empty audited reason of at most 1000 bytes",
        );
      if (event.force !== undefined && event.force !== true)
        return reject("Invalid forced legacy reap option");
      if (active(record) || event.busy)
        return reject(
          "Legacy native group is active or its retained storage is busy. " +
            "Wait for terminal completion and retry reap. Reap never cancels work.",
        );
      return accept(state, false);
    case "reap-snapshot": {
      const p = event.persisted;
      if (
        !record ||
        p.id !== event.id ||
        p.sessionId !== event.sessionId ||
        p.backend !== "native" ||
        p.createdAt !== record.createdAt ||
        p.ownerPid !== record.ownerPid ||
        p.ownerStartToken !== record.ownerStartToken ||
        active(p) ||
        p.status !== record.status ||
        p.updatedAt !== record.updatedAt
      )
        return reject(
          "Legacy native state changed or ownership does not match. No state was removed",
        );
      return accept(state, false);
    }
    case "executor-proof":
      if (!record) return reject("unknown job");
      return accept(
        state,
        record.ownerPid !== event.pid || record.status === "lost" || event.migrated,
      );
    case "reap-executor":
      if (event.observation !== "dead")
        return reject(
          "Legacy executor may still be alive. Reap refused. " +
            "Stop/exit that executor separately, then restart Pi and retry. " +
            "No process was signalled or state removed.",
        );
      return accept(state, false);
    case "reap-worktrees":
      if (event.optedIn && !event.force)
        return reject(
          "Legacy coordinator worktree cleanup cannot be proven by this subprocess manager. " +
            "Retain the coordinator or retry with force:true " +
            "and a reason to durably audit known leftovers and inventory uncertainty. " +
            "No worktrees or retained records were removed.",
        );
      if (event.force && !event.optedIn)
        return reject(
          "Forced legacy reap is unsupported unless a retained child opted into " +
            "cleanupWorktreesOnReap. No state was removed.",
        );
      return accept(state, false);
    case "start":
      if (!session || session.phase !== "active" || session.generation !== event.generation)
        return reject("session changed");
      if (event.active >= event.limit) return reject("concurrency limit");
      if (record) return reject("already started");
      return accept({ ...state, record: event.record });
    case "settle":
      return step(state, {
        type: "finish",
        now: event.now,
        status: event.aborted ? "cancelled" : event.failed ? "failed" : "completed",
      });
    case "progress":
    case "finish":
    case "cancel":
    case "recover": {
      if (!record) return reject("unknown job");
      if (!active(record)) return reject("terminal job");
      if (event.type === "recover" && event.owned) return accept(state, false);
      if (event.type === "progress")
        return accept({
          ...state,
          record: {
            ...record,
            latest: event.text || record.latest,
            updatedAt: event.now,
          },
        });
      if (event.type === "finish")
        return accept({
          ...state,
          record: {
            ...record,
            status: event.status,
            updatedAt: event.now,
          },
        });
      const lost = event.type === "recover" || !event.controller;
      return accept({
        ...state,
        record: {
          ...record,
          status: lost ? "lost" : "cancelling",
          updatedAt: event.now,
          ...(lost
            ? {
                error:
                  event.type === "recover"
                    ? "The owning Pi process exited before this subagent " +
                      "reported a terminal result."
                    : "The owning executor is unavailable. Cancellation could not be confirmed.",
              }
            : {}),
        },
      });
    }
    case "refresh": {
      const next = event.record;
      const advance = record && active(record) && !active(next);
      const regression = record?.status === "cancelling" && next.status === "running";
      if (
        !record ||
        advance ||
        (!regression && Date.parse(next.updatedAt) > Date.parse(record.updatedAt))
      )
        return accept({ ...state, record: next });
      return reject("stale snapshot");
    }
    case "reload":
    case "activate":
    case "adopt":
    case "close":
    case "adoption-timeout": {
      if (!session) return reject("unknown session");
      if (event.type === "adopt" && session.phase !== "reloading") return reject("not reloading");
      if (event.type === "adoption-timeout" && !event.current) return reject("stale watchdog");
      const phase =
        event.type === "reload"
          ? "reloading"
          : event.type === "close" || event.type === "adoption-timeout"
            ? "closed"
            : "active";
      if (event.type === "activate" && session.phase === "active") return accept(state, false);
      return accept({ ...state, session: { phase, generation: session.generation + 1 } });
    }
    case "child-register": {
      if (!state.groups) return reject("unknown child groups");
      const groups = new Map(state.groups);
      const old = groups.get(event.record.id);
      const group =
        old && old.sessionId === event.record.sessionId
          ? { ...old, children: new Map(old.children) }
          : {
              sessionId: event.record.sessionId,
              children: new Map<number, Child>(),
              updatedAt: event.record.updatedAt,
            };
      for (const [index, descriptor] of event.descriptors.slice(0, 8).entries()) {
        const child = index + 1;
        const existing = group.children.get(child);
        const childId = descriptor.childId ?? existing?.childId;
        if (existing?.childId && childId && existing.childId !== childId) continue;
        group.children.set(
          child,
          existing
            ? {
                ...existing,
                ...(childId ? { childId } : {}),
                ...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
                label: descriptor.label || existing.label,
                ...(descriptor.task ? { task: descriptor.task } : {}),
              }
            : {
                ...(childId ? { childId } : {}),
                ...(descriptor.taskId ? { taskId: descriptor.taskId } : {}),
                child,
                label: descriptor.label || `child ${child}`,
                ...(descriptor.task ? { task: descriptor.task } : {}),
                status: "pending",
                updatedAt: event.now,
              },
        );
      }
      groups.set(event.record.id, group);
      return accept({ ...state, groups });
    }
    case "child-reconcile": {
      if (!state.groups?.has(event.record.id)) return reject("unknown child group");
      const groups = new Map(state.groups);
      const old = groups.get(event.record.id)!;
      const children = new Map([...old.children].map(([id, c]) => [id, { ...c }]));
      for (const child of children.values()) {
        const descriptor = event.record.children?.[child.child - 1];
        if (descriptor?.taskId && descriptor.childId === child.childId)
          child.taskId = descriptor.taskId;
      }
      let updatedAt = old.updatedAt;
      if (!active(event.record)) {
        const failedPendingChild =
          event.record.status === "failed" &&
          event.record.mode === "chain" &&
          ![...children.values()].some((c) =>
            ["running", "failed", "cancelled", "lost"].includes(c.status),
          )
            ? [...children.values()]
                .filter((c) => c.status === "pending")
                .sort((a, b) => a.child - b.child)[0]?.child
            : undefined;
        for (const [id, child] of children) {
          const next = step(
            { child },
            { type: "child-terminal", record: event.record, failedPendingChild, now: event.now },
          );
          if (next.accepted) children.set(id, next.state.child!);
        }
        updatedAt = event.now;
      }
      groups.set(event.record.id, { ...old, children, updatedAt });
      return accept({ ...state, groups });
    }
    case "child-prune":
    case "child-remove-session": {
      if (!state.groups) return reject("unknown child groups");
      const groups = new Map(state.groups);
      if (event.type === "child-remove-session") {
        for (const [id, group] of groups)
          if (group.sessionId === event.sessionId) groups.delete(id);
      } else {
        const oldest = [...groups].sort((a, b) => a[1].updatedAt.localeCompare(b[1].updatedAt));
        for (const [id, group] of oldest) {
          if (groups.size <= event.maximum) break;
          if (
            id !== event.protectedId &&
            [...group.children.values()].every((c) => !childActive(c))
          )
            groups.delete(id);
        }
        for (const [id] of oldest) {
          if (groups.size <= event.maximum) break;
          if (id !== event.protectedId) groups.delete(id);
        }
      }
      return accept({ ...state, groups });
    }
    case "child-progress": {
      const old = state.child;
      const next = event.child;
      if (!Number.isSafeInteger(next.child) || next.child < 1 || next.child > 8)
        return reject("invalid child number");
      if (
        old &&
        !childActive(old) &&
        (childActive(next) || old.status !== "completed" || next.status === "completed")
      )
        return reject("terminal child");
      if (old?.childId && next.childId && old.childId !== next.childId)
        return reject("child identity mismatch");
      const { childId: _suppliedChild, taskId: _suppliedTask, ...progress } = next;
      return accept({
        ...state,
        child: {
          ...progress,
          ...(old?.childId ? { childId: old.childId } : {}),
          ...(old?.taskId ? { taskId: old.taskId } : {}),
          updatedAt: old?.status === next.status ? old.updatedAt : next.updatedAt,
        },
      });
    }
    case "child-terminal": {
      const child = state.child;
      if (!child) return reject("unknown child");
      if (active(event.record) || !childActive(child)) return accept(state, false);
      let status: BackgroundSubagentChildStatus = "failed";
      if (event.record.status === "completed") status = "completed";
      else if (event.record.status === "cancelled") status = "cancelled";
      else if (event.record.status === "lost") status = "lost";
      else if (
        child.status === "pending" &&
        event.record.mode === "chain" &&
        child.child !== event.failedPendingChild
      )
        status = "skipped";
      return accept({ ...state, child: { ...child, status, updatedAt: event.now } });
    }
    case "notify-marker":
      if (event.reserved)
        return reject("Legacy group reap is reserved. Notification state was not changed");
      return accept(state, false);
    case "notify-reconcile":
      if (!state.notifications) return reject("unknown notifications");
      return accept(
        state,
        event.durable &&
          (event.kind === "operation" || !state.notifications.consumed.has(event.id)),
      );
    case "retention": {
      const terminal = event.records
        .filter((r) => r.backend !== "native" && !active(r))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return accept({
        ...state,
        removals: terminal
          .filter(
            (record, index) =>
              step(
                { record },
                { type: "prune", index, maximum: event.maximum, cutoff: event.cutoff },
              ).accepted,
          )
          .map((r) => r.id),
      });
    }
    case "prune":
      if (!record) return reject("unknown job");
      if (record.backend === "native" || active(record)) return reject("retained job");
      if (event.index < event.maximum && Date.parse(record.updatedAt) >= event.cutoff)
        return reject("within retention");
      return accept({ ...state, record: undefined });
    case "notify":
    case "claim":
    case "release": {
      if (!state.notifications) return reject("unknown notifications");
      const n = state.notifications;
      if (event.type === "claim" && (n.deliveryClaims.has(event.id) || n.consumed.has(event.id)))
        return reject("already claimed or consumed");
      if (event.type === "release" && n.deliveryClaims.get(event.id) !== event.token)
        return reject("claim identity mismatch");
      const next = {
        idlePending: new Set(n.idlePending),
        idleInFlight: new Set(n.idleInFlight),
        consumed: new Set(n.consumed),
        consumptionPending: new Set(n.consumptionPending),
        deliveryClaims: new Map(n.deliveryClaims),
      };
      if (event.type === "claim") next.deliveryClaims.set(event.id, event.token);
      else if (event.type === "release") next.deliveryClaims.delete(event.id);
      else
        switch (event.action) {
          case "stage":
            next.consumed.add(event.id);
            next.consumptionPending.add(event.id);
            next.idlePending.delete(event.id);
            next.idleInFlight.delete(event.id);
            break;
          case "accepted":
            next.idlePending.delete(event.id);
            next.idleInFlight.delete(event.id);
            break;
          case "in-flight-accepted":
            next.idleInFlight.delete(event.id);
            break;
          case "consumed":
            next.consumptionPending.delete(event.id);
            next.consumed.delete(event.id);
            break;
          case "begin":
            for (const id of next.idlePending) next.idleInFlight.add(id);
            next.idlePending.clear();
            break;
          case "clear":
            next.idlePending.clear();
            next.idleInFlight.clear();
            next.consumed.clear();
            next.consumptionPending.clear();
            break;
        }
      return accept({ ...state, notifications: next });
    }
  }
}
