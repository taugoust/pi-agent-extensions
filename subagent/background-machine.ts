import type {
  BackgroundSubagentRecord as Record,
  BackgroundSubagentChild as Child,
  BackgroundSubagentChildStatus,
  BackgroundSubagentChildDescriptor,
  BackgroundSubagentNotificationState,
  RuntimeRegistry,
  BackgroundSubagentChildProgress,
  LegacyWorktreeReapInventory,
  LegacyWorktreeReapAudit,
} from "./background.js";

export type ChildGroup = { sessionId: string; children: Map<number, Child>; updatedAt: string };
export type State = {
  discovery?: { candidate: boolean; adopt: boolean };
  migrated?: Set<string>;
  activeCount?: number;
  survivesShutdown?: boolean;
  optedIn?: BackgroundSubagentChildDescriptor[];
  audit?: LegacyWorktreeReapAudit;
  registry?: Partial<RuntimeRegistry>;
  handles?: Map<string, unknown>;
  removedHandle?: unknown;
  controllers?: Set<string>;
  flushTimers?: Set<string>;
  writes?: Set<string>;
  idle?: boolean;
  storageReaders?: Map<string, number>;
  projected?: Record[];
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
  abi?: {
    kind: "manager" | "manager-registry" | "legacy-adopter" | "child-tracker" | "notifications";
    selection: "keep" | "replace" | "adopt" | "migrate" | "create";
    candidate?: unknown;
    fallback?: unknown;
    value?: unknown;
  };
  resultPage?: {
    artifact?: NonNullable<Record["artifacts"]>[number];
    child?: number;
    offset: number;
    limit: number;
    migrationText?: string;
  };
  waitPlan?: WaitPlan;
};
export type WaitPlan = {
  deadline?: number;
  candidates?: Array<{ jobId: string; child: number }>;
  activeRecordIds?: string[];
  delay?: number;
  result?: {
    record?: Record;
    child?: Child;
    records?: Record[];
    timedOut: boolean;
    remainingChildren?: number;
  };
};
export type StorageIdentity = { dev: number; ino: number; size?: number; mtimeMs?: number };
export type Event =
  | {
      type: "result-page-select";
      record: Record;
      childOrId?: number | string;
    }
  | {
      type: "result-page";
      record: Record;
      childOrId?: number | string;
      offset: number;
      limit: number;
      maximum: number;
    }
  | {
      type: "storage-entry";
      observation: {
        symlink: boolean;
        directory: boolean;
        file: boolean;
        uid: number;
        mode: number;
      };
      directory: boolean;
      uid?: number;
    }
  | { type: "storage-size"; bytes: number }
  | {
      type: "storage-identity";
      actual: StorageIdentity;
      expected: StorageIdentity;
      phase: "open" | "reopen" | "entry" | "file" | "state";
    }
  | { type: "storage-inventory"; files: string[]; previous?: string[] }
  | { type: "storage-text"; actual: string; expected: string }
  | {
      type: "reap-inventory";
      sessionId: string;
      now: string;
      reason: string;
      inventory: LegacyWorktreeReapInventory;
      observer: "absent" | "returned" | "failed";
      error?: string;
    }
  | {
      type: "discovery-directory";
      path: string;
      directory: boolean;
      symlink: boolean;
      ownerUid: number;
      uid?: number;
      mode: number;
    }
  | { type: "discovery-candidate"; name: string; directory: boolean }
  | { type: "discovery-state"; file: boolean; symlink: boolean; bytes: number }
  | { type: "discovery-record"; name: string; adoptLegacy: unknown }
  | { type: "migration-refresh"; id: string; persisted: Record }
  | { type: "capacity-project"; records: Record[] }
  | { type: "shutdown-policy"; reason: unknown }
  | { type: "abi-manager-registry"; managers: unknown; legacyManagers: unknown; root: string }
  | {
      type: "abi-manager";
      candidate: unknown;
      version: unknown;
      expectedVersion: unknown;
      root: unknown;
      expectedRoot: unknown;
      methods: string[];
      legacy?: unknown;
      legacyRoot?: unknown;
      legacyMarker?: unknown;
      legacyRootExpected?: unknown;
      legacyAdoptMethod?: boolean;
    }
  | {
      type: "abi-child-tracker";
      candidate: unknown;
      identityVersion: unknown;
      expectedVersion: unknown;
      methods: string[];
    }
  | { type: "abi-notifications"; candidate: unknown }
  | { type: "registry-initialize" }
  | { type: "handle"; action: "replace" | "remove" | "coalesce"; id: string; token?: unknown }
  | { type: "session-idle"; records: Record[]; sessionId: string }
  | { type: "session-initialize" }
  | { type: "reader"; directory: string; action: "acquire" | "release" }
  | { type: "get"; directory: string }
  | {
      type: "list";
      entries: { record: Record; directory: string }[];
      sessionId?: string;
      limit: number;
    }
  | { type: "session-select"; sessionId: string; records: Record[]; includePending: boolean }
  | { type: "storage-write"; directory: string }
  | { type: "reap-revalidate"; id: string; directory: string; unchanged: boolean }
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
      id: string;
      directory: string;
    }
  | { type: "reap-snapshot"; persisted: Record; id: string; sessionId: string }
  | { type: "reap-executor"; observation: "alive" | "unknown" | "dead" }
  | { type: "reap-worktrees"; force: boolean }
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
      descriptors?: BackgroundSubagentChildDescriptor[];
      now: string;
    }
  | {
      type: "child-update";
      jobId: string;
      progress: BackgroundSubagentChildProgress[];
      now: string;
    }
  | { type: "child-reconcile"; record: Record; now: string }
  | { type: "child-prune"; protectedId?: string; maximum: number }
  | { type: "child-remove-session"; sessionId: string }
  | { type: "child-progress"; child: Child }
  | { type: "child-terminal"; record: Record; failedPendingChild?: number; now: string }
  | { type: "prune"; index: number; maximum: number; cutoff: number }
  | { type: "retention"; records: Record[]; maximum: number; cutoff: number }
  | { type: "wait-start" }
  | { type: "wait-deadline"; now: number; timeoutMs: number }
  | { type: "wait-delay"; now: number }
  | { type: "wait-any-start"; records: Record[] }
  | { type: "wait-any-candidates"; records: Array<{ record: Record; children: Child[] }> }
  | { type: "wait-all-start"; records: Record[] }
  | { type: "wait-record"; record: Record; now: number }
  | {
      type: "wait-any-observe";
      observations: Array<{ record: Record; children: Child[] }>;
      now: number;
    }
  | { type: "wait-all-result"; records: Array<{ record: Record; timedOut: boolean }> }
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

export function boundedText(value: unknown, maximum = 50 * 1024): string {
  const text = typeof value === "string" ? value : value === undefined ? "" : String(value);
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maximum) return text;
  const suffix = Buffer.from(`\n\n… truncated at ${maximum} bytes`, "utf8");
  let prefix = bytes.subarray(0, Math.max(0, maximum - suffix.length));
  while (prefix.length > 0) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(prefix);
      break;
    } catch {
      prefix = prefix.subarray(0, -1);
    }
  }
  return Buffer.concat([prefix, suffix]).subarray(0, maximum).toString("utf8");
}

function inferredChildDescriptors(record: Record): BackgroundSubagentChildDescriptor[] {
  if (record.children?.length) return record.children.map((child) => ({ ...child }));
  const countMatch = record.summary.match(/^(?:parallel|chain) ([1-8]):/);
  const count =
    record.mode === "single"
      ? 1
      : Math.max(1, record.artifacts?.length ?? 0, Number(countMatch?.[1] ?? 1));
  return Array.from({ length: Math.min(8, count) }, (_, index) => ({
    label:
      record.artifacts?.[index]?.label ||
      (record.mode === "chain"
        ? `step ${index + 1}`
        : record.mode === "parallel"
          ? `task ${index + 1}`
          : "subagent"),
  }));
}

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
  const busy = (id: string, directory: string) =>
    Number(state.controllers?.has(id) ?? false) +
    Number(state.pendingLaunches?.has(id) ?? false) +
    Number(state.flushTimers?.has(id) ?? false) +
    Number(state.writes?.has(id) ?? false) +
    (state.storageReaders?.get(directory) ?? 0);
  switch (event.type) {
    case "abi-manager-registry": {
      const managers = event.managers instanceof Map ? event.managers : new Map();
      const legacy =
        event.legacyManagers instanceof Map ? event.legacyManagers.get(event.root) : undefined;
      return accept({
        ...state,
        abi: {
          kind: "manager-registry",
          selection: event.managers instanceof Map ? "keep" : "create",
          candidate: managers,
          fallback: legacy,
        },
      });
    }
    case "abi-manager": {
      const methods = [
        "initialize",
        "start",
        "get",
        "list",
        "wait",
        "cancel",
        "readResult",
        "beginReloadAdoption",
        "activateSession",
        "adoptReload",
        "requestCancelSession",
        "isNotified",
        "markNotified",
      ];
      const compatible =
        event.version === event.expectedVersion &&
        event.root === event.expectedRoot &&
        methods.every((method) => event.methods.includes(method));
      const legacyCompatible =
        !compatible &&
        event.legacyRoot === event.legacyRootExpected &&
        event.legacyMarker === undefined &&
        event.legacyAdoptMethod === true;
      return accept({
        ...state,
        abi: {
          kind: "manager",
          selection: compatible ? "keep" : "replace",
          candidate: compatible ? event.candidate : undefined,
          fallback: legacyCompatible ? event.legacy : undefined,
        },
      });
    }
    case "abi-child-tracker": {
      const methods = ["register", "update", "reconcile", "removeSession"];
      const compatible =
        event.identityVersion === event.expectedVersion &&
        methods.every((method) => event.methods.includes(method));
      return accept({
        ...state,
        abi: {
          kind: "child-tracker",
          selection: compatible ? "keep" : "replace",
          candidate: compatible ? event.candidate : undefined,
        },
      });
    }
    case "abi-notifications": {
      const existing = event.candidate as Partial<BackgroundSubagentNotificationState> | undefined;
      const fullShape =
        existing?.idlePending instanceof Set &&
        existing.idleInFlight instanceof Set &&
        existing.deliveryClaims instanceof Map &&
        existing.consumed instanceof Set &&
        existing.consumptionPending instanceof Set;
      const legacyShape =
        existing?.idlePending instanceof Set && existing.idleInFlight instanceof Set;
      if (fullShape)
        return accept({
          ...state,
          abi: {
            kind: "notifications",
            selection: "keep",
            candidate: event.candidate,
            value: event.candidate,
          },
        });
      if (legacyShape) {
        const value: BackgroundSubagentNotificationState = {
          idlePending: existing.idlePending,
          idleInFlight: existing.idleInFlight,
          deliveryClaims:
            existing.deliveryClaims instanceof Map
              ? existing.deliveryClaims
              : new Map<string, symbol>(),
          consumed:
            existing.consumptionPending instanceof Set && existing.consumed instanceof Set
              ? existing.consumed
              : new Set<string>(),
          consumptionPending:
            existing.consumptionPending instanceof Set
              ? existing.consumptionPending
              : new Set<string>(),
        };
        return accept({
          ...state,
          abi: { kind: "notifications", selection: "migrate", candidate: event.candidate, value },
        });
      }
      const value: BackgroundSubagentNotificationState = {
        idlePending: new Set<string>(),
        idleInFlight: new Set<string>(),
        deliveryClaims: new Map<string, symbol>(),
        consumed: new Set<string>(),
        consumptionPending: new Set<string>(),
      };
      return accept({
        ...state,
        abi: { kind: "notifications", selection: "create", value },
      });
    }
    case "result-page-select": {
      if (!state.resultPage) return reject("Result page was not admitted");
      const artifacts = event.record.artifacts ?? [];
      if (artifacts.length === 0)
        return reject("No retained result artifact is available for this background subagent");
      if (artifacts.length > 1 && event.childOrId === undefined)
        return reject("Parallel and chain results require a child number or child_id");
      let artifact: NonNullable<Record["artifacts"]>[number] | undefined;
      if (typeof event.childOrId === "string") {
        const descriptorIndex =
          event.record.children?.findIndex((child) => child.childId === event.childOrId) ?? -1;
        if (descriptorIndex >= 0)
          artifact = artifacts.find((candidate) => candidate.child === descriptorIndex + 1);
        if (!artifact)
          return reject(`Background subagent result child_id ${event.childOrId} is unavailable`);
      } else {
        const child = event.childOrId ?? artifacts[0].child;
        artifact = artifacts.find((candidate) => candidate.child === child);
        if (!artifact) return reject(`Background subagent result child ${child} is unavailable`);
      }
      return accept({
        ...state,
        resultPage: {
          ...state.resultPage,
          artifact,
          child: artifact.child,
        },
      });
    }
    case "result-page": {
      const { record: resultRecord } = event;
      if (active(resultRecord)) return reject("Background subagent result is not ready");
      if (!Number.isSafeInteger(event.offset) || event.offset < 0)
        return reject("Result offset must be a non-negative integer");
      if (!Number.isSafeInteger(event.limit) || event.limit < 4 || event.limit > event.maximum)
        return reject(`Result limit must be between 4 and ${event.maximum} bytes`);
      if (
        typeof event.childOrId === "number" &&
        (!Number.isSafeInteger(event.childOrId) || event.childOrId < 1 || event.childOrId > 8)
      )
        return reject("Result child must be an integer between 1 and 8");
      if (
        typeof event.childOrId === "string" &&
        !/^subagent-child-[0-9a-f]{24}$/.test(event.childOrId)
      )
        return reject("Result child_id is invalid");
      const artifacts = resultRecord.artifacts ?? [];
      const legacyResult = resultRecord.result || resultRecord.latest;
      const migrationText = artifacts.length === 0 && legacyResult ? legacyResult : undefined;
      const planned = {
        ...state,
        resultPage: {
          offset: event.offset,
          limit: event.limit,
          ...(migrationText ? { migrationText, child: 1 } : {}),
        },
      };
      if (migrationText) return accept(planned);
      const selection = step(planned, {
        type: "result-page-select",
        record: resultRecord,
        childOrId: event.childOrId,
      });
      return selection.accepted ? selection : reject(selection.reason);
    }
    case "discovery-directory":
      if (!event.directory || event.symlink) return reject(`${event.path} is not a directory`);
      if (event.uid !== undefined && event.ownerUid !== event.uid)
        return reject(`${event.path} is owned by another user`);
      if ((event.mode & 0o077) !== 0)
        return reject(`${event.path} must not be accessible by group or other users`);
      return accept(state, false);
    case "discovery-candidate":
      return accept({
        ...state,
        discovery: {
          candidate: event.directory && /^subagent-job-[0-9a-f]{24}$/.test(event.name),
          adopt: false,
        },
      });
    case "discovery-state":
      return accept({
        ...state,
        discovery: {
          candidate: event.file && !event.symlink && event.bytes <= 128 * 1024,
          adopt: false,
        },
      });
    case "discovery-record": {
      if (!record || record.id !== event.name) return reject("Discovery record identity mismatch");
      return accept({
        ...state,
        discovery: { candidate: true, adopt: Boolean(event.adoptLegacy) && active(record) },
      });
    }
    case "migration-refresh": {
      const migrated = new Set(state.migrated);
      if (!active(event.persisted)) migrated.delete(event.id);
      return accept({ ...state, migrated });
    }
    case "shutdown-policy":
      return accept({ ...state, survivesShutdown: event.reason === "reload" });
    case "capacity-project":
      return accept({ ...state, activeCount: event.records.filter(active).length });
    case "storage-entry": {
      const info = event.observation;
      if (
        info.symlink ||
        (event.directory ? !info.directory : !info.file) ||
        (event.uid !== undefined && info.uid !== event.uid) ||
        (info.mode & 0o077) !== 0
      )
        return reject("Legacy native storage identity is invalid or not private");
      return accept(state, false);
    }
    case "storage-size":
      return event.bytes > 128 * 1024
        ? reject("Legacy native state is too large")
        : accept(state, false);
    case "storage-identity": {
      const { actual, expected, phase } = event;
      const identityChanged = actual.dev !== expected.dev || actual.ino !== expected.ino;
      if (
        identityChanged ||
        (phase === "file" &&
          (actual.size !== expected.size || actual.mtimeMs !== expected.mtimeMs)) ||
        (phase === "state" && actual.size! > 128 * 1024)
      ) {
        if (phase === "open") return reject("Legacy native state identity changed");
        if (phase === "state" || phase === "reopen")
          return reject(
            "Legacy native state identity changed during reap. Retained storage was not removed",
          );
        const detail = phase === "file" ? "file" : "identity";
        return reject(
          `Legacy native storage ${detail} changed during reap. Retained storage was not removed`,
        );
      }
      return accept(state, false);
    }
    case "storage-inventory":
      if (event.previous) {
        const previous = new Set(event.previous);
        if (
          event.files.length !== event.previous.length ||
          event.files.some((file) => !previous.has(file))
        )
          return reject(
            "Legacy native storage contents changed during reap. Retained storage was not removed",
          );
      } else if (
        event.files.some((file) => !/^(?:state\.json|notified|result-[1-8]\.md)$/.test(file))
      )
        return reject("Unexpected legacy storage entry. No state was removed");
      return accept(state, false);
    case "storage-text":
      if (event.actual !== event.expected)
        return reject(
          "Legacy native owner/backend/status/contents changed during reap. " +
            "Retained storage was not removed",
        );
      return accept(state, false);
    case "reap-inventory": {
      if (!record) return reject("unknown record");
      const optedIn = (record.children ?? []).filter(
        (child) => child.cleanupWorktreesOnReap === true,
      );
      const uncertainty = [
        "Legacy subprocess records do not retain authenticated recursive " +
          "child-session ancestry. No complete worktree inventory " +
          "or cleanup proof is available.",
      ];
      const inventory = event.inventory;
      if (event.observer === "failed")
        uncertainty.push(
          `Known worktree inventory query failed: ${(event.error ?? "").slice(0, 1000)}`,
        );
      else if (event.observer === "absent")
        uncertainty.push("No trusted worktree registry observer was available.");
      for (const item of inventory.uncertainty ?? []) {
        if (typeof item === "string" && item.trim()) uncertainty.push(item.trim().slice(0, 1000));
        else
          uncertainty.push("Worktree registry observer returned malformed uncertainty metadata.");
      }
      const optedKeys = new Set(
        optedIn.filter((c) => c.childId && c.taskId).map((c) => `${c.taskId}\\0${c.childId}`),
      );
      const provenChildSessions: LegacyWorktreeReapAudit["provenChildSessions"] = [];
      for (const value of inventory.provenChildSessions ?? []) {
        const row = value as any;
        if (
          !row ||
          typeof row.taskId !== "string" ||
          typeof row.childId !== "string" ||
          typeof row.sessionId !== "string" ||
          !optedKeys.has(`${row.taskId}\\0${row.childId}`) ||
          !/^[a-f0-9-]{36}$/.test(row.sessionId) ||
          row.provenance !== "native-task-store" ||
          provenChildSessions.some(
            (proven) => proven.taskId === row.taskId && proven.childId === row.childId,
          )
        ) {
          uncertainty.push(
            "Task store returned a child session that could not be tied " +
              "to one opted-in child identity.",
          );
          continue;
        }
        provenChildSessions.push({
          taskId: row.taskId,
          childId: row.childId,
          sessionId: row.sessionId,
          provenance: row.provenance,
        });
      }
      const provenSessionIds = new Set(provenChildSessions.map((proven) => proven.sessionId));
      const knownWorktrees: LegacyWorktreeReapAudit["knownWorktrees"] = [];
      const seenWorktrees = new Set<string>();
      for (const value of inventory.knownWorktrees ?? []) {
        const row = value as any;
        const physical = row?.physicalIdentity;
        const parentProvisioned =
          row?.ownerSessionId === event.sessionId &&
          typeof row?.taskId === "string" &&
          typeof row?.childId === "string" &&
          optedKeys.has(`${row.taskId}\\0${row.childId}`);
        const directlyProvenChild =
          typeof row?.ownerSessionId === "string" && provenSessionIds.has(row.ownerSessionId);
        if (
          !row ||
          (!parentProvisioned && !directlyProvenChild) ||
          typeof row.taskId !== "string" ||
          typeof row.childId !== "string" ||
          ![row.path, row.repo, row.commonDir].every(
            (v: unknown) =>
              typeof v === "string" && v.startsWith("/") && Buffer.byteLength(v) <= 4096,
          ) ||
          typeof row.branch !== "string" ||
          !row.branch ||
          Buffer.byteLength(row.branch) > 256 ||
          (physical !== undefined &&
            (!physical ||
              ![physical.dev, physical.ino, physical.birthtimeMs].every(
                (v: unknown) => typeof v === "string" && v.length <= 128,
              )))
        ) {
          uncertainty.push(
            "Registry observer returned a worktree that could not be tied " +
              "to an opted-in child identity. Omitted from known leftovers.",
          );
          continue;
        }
        const key = `${row.taskId}\\0${row.childId}`;
        if (seenWorktrees.has(key)) continue;
        seenWorktrees.add(key);
        knownWorktrees.push({
          ownerSessionId: row.ownerSessionId,
          taskId: row.taskId,
          childId: row.childId,
          path: row.path,
          repo: row.repo,
          commonDir: row.commonDir,
          branch: row.branch,
          ...(physical
            ? {
                physicalIdentity: {
                  dev: physical.dev,
                  ino: physical.ino,
                  birthtimeMs: physical.birthtimeMs,
                },
              }
            : {}),
        });
      }
      const audit: LegacyWorktreeReapAudit = {
        schemaVersion: 1,
        jobId: record.id,
        sessionId: event.sessionId,
        attemptedAt: event.now,
        reason: event.reason.trim(),
        optedInChildren: optedIn.map((child) => ({
          ...(child.childId ? { childId: child.childId } : {}),
          ...(child.taskId ? { taskId: child.taskId } : {}),
          label: child.label.slice(0, 256),
        })),
        provenChildSessions,
        knownWorktrees,
        uncertainty: [...new Set(uncertainty)].slice(0, 16),
        cleanupAttempted: false,
      };
      if (Buffer.byteLength(`${JSON.stringify(audit)}\n`) > 128 * 1024)
        return reject(
          "Legacy worktree reap audit exceeds its durable size bound. " +
            "No retained storage was removed",
        );
      return accept({ ...state, audit });
    }
    case "registry-initialize": {
      const existing = state.registry ?? {};
      return accept({
        ...state,
        registry: {
          controllers: existing.controllers ?? new Map(),
          flushTimers: existing.flushTimers ?? new Map(),
          pendingLaunches: existing.pendingLaunches ?? new Map(),
          sessions: existing.sessions ?? new Map(),
          storageReaders: existing.storageReaders ?? new Map(),
          reaped: existing.reaped ?? new Set(),
          reaping: existing.reaping ?? new Set(),
        },
      });
    }
    case "handle": {
      const handles = new Map(state.handles);
      if (event.action === "coalesce" && handles.has(event.id)) return accept(state, false);
      if (event.action === "remove") {
        if (event.token !== undefined && handles.get(event.id) !== event.token)
          return reject("handle replaced");
        const removedHandle = handles.get(event.id);
        handles.delete(event.id);
        return accept({ ...state, handles, removedHandle });
      }
      handles.set(event.id, event.token);
      return accept({ ...state, handles });
    }
    case "session-idle":
      return accept({
        ...state,
        idle: !event.records.some(
          (candidate) => candidate.sessionId === event.sessionId && active(candidate),
        ),
      });
    case "session-initialize":
      return session
        ? accept(state, false)
        : accept({ ...state, session: { phase: "active", generation: 1 } });
    case "reader": {
      const storageReaders = new Map(state.storageReaders);
      const count = storageReaders.get(event.directory) ?? 0;
      if (event.action === "acquire") storageReaders.set(event.directory, count + 1);
      else if (count > 1) storageReaders.set(event.directory, count - 1);
      else storageReaders.delete(event.directory);
      return accept({ ...state, storageReaders });
    }
    case "get":
      if (!record || state.reaped?.has(event.directory))
        return reject("Unknown background subagent");
      return accept(state, false);
    case "list":
      return accept({
        ...state,
        projected: event.entries
          .filter(
            ({ record, directory }) =>
              !state.pendingLaunches?.has(record.id) &&
              !state.reaped?.has(directory) &&
              (!event.sessionId || record.sessionId === event.sessionId),
          )
          .map(({ record }) => record)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, Math.max(1, Math.min(event.limit, 1000))),
      });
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
      if (
        !event.unchanged ||
        (record && active(record)) ||
        busy(event.id, event.directory) > 0 ||
        !state.reaping?.has(event.directory)
      )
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
      if (
        active(record) ||
        busy(event.id, event.directory) > 0 ||
        state.reaping?.has(event.directory)
      )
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
    case "reap-worktrees": {
      const optedIn = (record?.children ?? []).filter(
        (child) => child.cleanupWorktreesOnReap === true,
      );
      if (optedIn.length > 0 && !event.force)
        return reject(
          "Legacy coordinator worktree cleanup cannot be proven by this subprocess manager. " +
            "Retain the coordinator or retry with force:true " +
            "and a reason to durably audit known leftovers and inventory uncertainty. " +
            "No worktrees or retained records were removed.",
        );
      if (event.force && optedIn.length === 0)
        return reject(
          "Forced legacy reap is unsupported unless a retained child opted into " +
            "cleanupWorktreesOnReap. No state was removed.",
        );
      return accept({ ...state, optedIn });
    }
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
      const selected = (event.descriptors ?? inferredChildDescriptors(event.record)).slice(0, 8);
      if (selected.length === 0)
        selected.push({ label: event.record.mode === "single" ? "subagent" : "child 1" });
      for (const [index, raw] of selected.entries()) {
        const descriptor = {
          ...raw,
          childId: /^subagent-child-[0-9a-f]{24}$/.test(raw.childId ?? "")
            ? raw.childId
            : undefined,
          label: boundedText(raw.label, 256),
          task: raw.task?.trim() ? boundedText(raw.task, 2048) : undefined,
        };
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
    case "child-update": {
      const old = state.groups?.get(event.jobId);
      if (!old) return reject("unknown child group");
      const group = { ...old, children: new Map(old.children) };
      for (const candidate of event.progress.slice(0, 8)) {
        const existing = group.children.get(candidate.child);
        const updated = step(
          { child: existing },
          {
            type: "child-progress",
            child: {
              child: candidate.child,
              childId: /^subagent-child-[0-9a-f]{24}$/.test(candidate.childId ?? "")
                ? candidate.childId
                : undefined,
              label:
                boundedText(candidate.label, 256) || existing?.label || `child ${candidate.child}`,
              ...(candidate.task?.trim()
                ? { task: boundedText(candidate.task, 2048) }
                : existing?.task
                  ? { task: existing.task }
                  : {}),
              status: candidate.status,
              updatedAt: event.now,
            },
          },
        );
        if (!updated.accepted) continue;
        group.children.set(candidate.child, updated.state.child!);
        group.updatedAt = event.now;
      }
      const groups = new Map(state.groups);
      groups.set(event.jobId, group);
      return accept({ ...state, groups });
    }
    case "child-reconcile": {
      if (!state.groups) return reject("unknown child groups");
      if (!state.groups.has(event.record.id)) {
        const registered = step(state, {
          type: "child-register",
          record: event.record,
          now: event.now,
        });
        if (!registered.accepted) return registered;
        const reconciled = step(registered.state, event);
        if (!reconciled.accepted) return reconciled;
        return step(reconciled.state, {
          type: "child-prune",
          protectedId: event.record.id,
          maximum: 256,
        });
      }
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
    case "wait-start":
      return accept({ ...state, waitPlan: {} });
    case "wait-deadline": {
      if (!state.waitPlan) return reject("unknown wait plan");
      return accept({
        ...state,
        waitPlan: { ...state.waitPlan, deadline: event.now + event.timeoutMs },
      });
    }
    case "wait-delay": {
      const plan = state.waitPlan;
      if (!plan || plan.deadline === undefined) return reject("unknown wait deadline");
      return accept({
        ...state,
        waitPlan: { ...plan, delay: Math.min(100, Math.max(1, plan.deadline - event.now)) },
      });
    }
    case "wait-any-start": {
      const projected = event.records.filter(active);
      const activeRecordIds = projected.map(({ id }) => id);
      return accept({ ...state, projected, waitPlan: { activeRecordIds } });
    }
    case "wait-any-candidates": {
      const plan = state.waitPlan;
      if (!plan?.activeRecordIds) return reject("unknown child wait plan");
      const activeIds = new Set(plan.activeRecordIds);
      const candidates = event.records
        .filter(({ record }) => activeIds.has(record.id))
        .flatMap(({ record, children }) =>
          children.filter(childActive).map((child) => ({ jobId: record.id, child: child.child })),
        );
      return accept({
        ...state,
        waitPlan: {
          ...plan,
          candidates,
          ...(candidates.length === 0 ? { result: { timedOut: false, remainingChildren: 0 } } : {}),
        },
      });
    }
    case "wait-all-start": {
      const activeRecordIds = event.records.filter(active).map(({ id }) => id);
      return accept({
        ...state,
        waitPlan: {
          activeRecordIds,
          ...(activeRecordIds.length === 0 ? { result: { records: [], timedOut: false } } : {}),
        },
      });
    }
    case "wait-record": {
      const plan = state.waitPlan;
      if (!plan || plan.deadline === undefined) return reject("unknown wait deadline");
      const timedOut = active(event.record) && event.now >= plan.deadline;
      if (active(event.record) && !timedOut) return accept(state, false);
      return accept({
        ...state,
        waitPlan: { ...plan, result: { record: event.record, timedOut } },
      });
    }
    case "wait-any-observe": {
      const plan = state.waitPlan;
      if (!plan?.candidates || plan.deadline === undefined)
        return reject("unknown child wait deadline");
      let remainingChildren = 0;
      let terminal: { record: Record; child: Child } | undefined;
      const observations = new Map(
        event.observations.map((observation) => [observation.record.id, observation]),
      );
      for (const candidate of plan.candidates) {
        const observation = observations.get(candidate.jobId);
        if (!observation) continue;
        const child = observation.children.find((item) => item.child === candidate.child);
        if (child && !childActive(child)) terminal ??= { record: observation.record, child };
        else if (child) remainingChildren += 1;
      }
      if (terminal)
        return accept({
          ...state,
          waitPlan: {
            ...plan,
            result: { ...terminal, timedOut: false, remainingChildren },
          },
        });
      return accept({
        ...state,
        waitPlan: {
          ...plan,
          result: { timedOut: event.now >= plan.deadline, remainingChildren },
        },
      });
    }
    case "wait-all-result": {
      const plan = state.waitPlan;
      if (!plan) return reject("unknown wait plan");
      return accept({
        ...state,
        waitPlan: {
          ...plan,
          result: {
            records: event.records.map(({ record }) => record),
            timedOut: event.records.some(({ timedOut }) => timedOut),
          },
        },
      });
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
