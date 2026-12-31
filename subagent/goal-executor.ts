import type {
  DelegatedGoalCompletionVerification,
  DelegatedGoalEntry,
  DelegatedGoalChild,
  DelegatedGoalClearVerification,
  DelegatedGoalIntent,
  DelegatedGoalStartPreparation,
  DelegatedGoalResumePreparation,
  GoalOriginBinding,
  PiAutoGoalView,
} from "../workflows/delegated-goal-contract.ts";
import {
  validHumanForgetResourceViews,
  type HumanForgetReport,
} from "../workflows/human-goal-forget.ts";
import type { GoalWorkerIdentity } from "./goal-rpc.ts";
import type { GoalQuestionReply } from "../workflows/goal-story-contract.ts";
import { DelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import type { GoalRecord, GoalPr, PrEvent } from "../shared/goal-state.ts";
import type { FinalRepositoryResult } from "./pi-auto-goal-receipt.ts";

/** The PRs a finished Pi Auto Draft needs. A changed, applied repository on a forge needs a PR
 * for its branch and result. A repository whose pinned origin has no forge gets no PR, so its
 * harness receipt must show that Pi Auto pushed it instead. */
export function requiredPiAutoPrs(
  repositories: readonly FinalRepositoryResult[],
  origins: readonly GoalOriginBinding[],
): Array<{ forgeRepository: string; branch: string; headSha: string }> {
  return repositories.flatMap((repo) => {
    const origin = origins.find((binding) => binding.repository === repo.repository);
    if (
      !origin ||
      origin.name !== repo.name ||
      origin.assigned_branch !== repo.assigned_branch ||
      origin.forgeRepository !== repo.forgeRepository
    )
      throw new Error("Applied repository changed its pinned Goal origin");
    const changed = repo.result_commit !== origin.baseline_commit;
    if (!changed || (repo.intent !== "applied" && repo.intent !== "unchanged")) return [];
    if (origin.forgeRepository)
      return [
        {
          forgeRepository: origin.forgeRepository,
          branch: origin.assigned_branch,
          headSha: repo.result_commit,
        },
      ];
    if (repo.intent !== "applied" || repo.published !== true)
      throw new Error(
        `${repo.name} has no forge, so it has no PR. Publish its Draft from a host terminal ` +
          "with pi-auto publish before completing the Goal.",
      );
    return [];
  });
}

export type ChildGoalSnapshot = {
  goalId: string;
  activationId?: string;
  revision?: number;
  status: DelegatedGoalEntry["status"];
  executionStopped: boolean;
  waiting: string | null;
  tasks?: GoalRecord["tasks"];
  tokensUsed?: number;
  automaticTurns?: number;
  noProgressTurns?: number;
  summary?: string | null;
  story?: DelegatedGoalEntry["story"];
  review?: DelegatedGoalEntry["review"];
  prs?: DelegatedGoalEntry["prs"];
  checks?: DelegatedGoalEntry["checks"];
  diagnostics?: DelegatedGoalEntry["diagnostics"];
  limitsEditable?: boolean;
  tokenBudget?: number | null;
  limits?: DelegatedGoalEntry["continuationLimits"];
};
export type GoalChildHandle = {
  /** Identity is verified by the ordinary manager, not a separate parent RPC run. */
  managed?: true;
  backend?: "native" | "pi-auto";
  piAutoWorkerBin?: string;
  repos?: string[];
  identity: GoalWorkerIdentity;
  start(entry: Readonly<DelegatedGoalEntry>): Promise<ChildGoalSnapshot>;
  resume(expectedGoalId?: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
  pause(expectedGoalId?: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
  observe(): Promise<ChildGoalSnapshot>;
  prompt?(message: string): Promise<void>;
  /** Idle stop receipt cancels actual pending waiters before process teardown. */
  settle(expectedGoalId: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
  prEvent?(
    ref: string,
    event: PrEvent,
    expectedGoalId: string,
    expectedActivationId: string,
  ): Promise<ChildGoalSnapshot>;
  answer?(reply: GoalQuestionReply, requestId: string): Promise<ChildGoalSnapshot>;
  updateLimits?(
    entry: Readonly<DelegatedGoalEntry>,
    expectedGoalId: string,
    expectedActivationId: string,
  ): Promise<ChildGoalSnapshot>;
  /** Resolves only after exact owned execution stop proof; a normal worker may remain idle. */
  stop(completion?: ChildGoalSnapshot): Promise<void>;
};
const errorText = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(/^Error: /, "");
export function createDelegatedGoalExecutor(options: {
  sessionId: string;
  runtimeId: string;
  /** Commit the resolved coordinator attempt. Resolves with its IDs before its worker runs. */
  launch(
    entry: Readonly<DelegatedGoalEntry>,
    previous?: DelegatedGoalChild,
    backend?: "native" | "pi-auto",
    resumePreparation?: DelegatedGoalResumePreparation,
    preflightPreparation?: unknown,
    cwd?: string,
  ): Promise<DelegatedGoalChild>;
  /** Return the launched attempt's handle. A native attempt and a Pi Auto attempt without
   * awaitReady wait until the worker is ready first. */
  attach(entry: Readonly<DelegatedGoalEntry>, child: DelegatedGoalChild): Promise<GoalChildHandle>;
  /** Wait until a launched Pi Auto attempt's worker is ready. It runs outside the operation
   * lane, because a Pi Auto MicroVM takes minutes to boot. Native attempts don't use it. */
  awaitReady?(entry: Readonly<DelegatedGoalEntry>, child: DelegatedGoalChild): Promise<void>;
  /** Selects only new attempts; Resume is pinned to the retained child discriminator. */
  selectBackend?(): "native" | "pi-auto";
  hasLocalAuthenticatedFullBridge?(): boolean;
  preparePiAutoStart?(entry: Readonly<DelegatedGoalEntry>): Promise<GoalOriginBinding[]>;
  preparePiAutoResume?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<DelegatedGoalResumePreparation>;
  /** Runs one whole Resume, from preparation until its launch is committed or fails. */
  holdResume?<T>(entry: Readonly<DelegatedGoalEntry>, resume: () => Promise<T>): Promise<T>;
  preflight?(
    entry: Readonly<DelegatedGoalEntry>,
    previous: DelegatedGoalChild | undefined,
    backend: "native" | "pi-auto",
    action: "goals.start" | "goals.resume",
    cwd?: string,
  ): Promise<unknown>;
  recover?(entry: Readonly<DelegatedGoalEntry>): Promise<GoalChildHandle | null>;
  /** Whether the linked attempt's worker is pending or live, and the Goal status it last
   * reported, from the durable native record. */
  attemptStatus?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<{ live: boolean; goal: string | null }>;
  /** Why the linked attempt's worker never started, from its durable launch record. */
  launchFailure?(entry: Readonly<DelegatedGoalEntry>): Promise<string | null>;
  verifyStopped?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  findLaunch?(entry: Readonly<DelegatedGoalEntry>): Promise<DelegatedGoalChild | null>;
  verifyClearable?(context: DelegatedGoalClearVerification): Promise<void>;
  verifyLegacyForget?(
    entry: Readonly<DelegatedGoalEntry>,
    pendingIntent: Readonly<DelegatedGoalIntent> | null,
  ): Promise<void>;
  /** Read-only resource report for the human UI. Never authorizes cleanup or Forget. */
  humanForgetReport?(entry: Readonly<DelegatedGoalEntry>): Promise<HumanForgetReport>;
  piAutoGoalView?(entry: Readonly<DelegatedGoalEntry>): Promise<PiAutoGoalView>;
  verifyCleanup?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  verifyCompletion?(entry: Readonly<DelegatedGoalEntry>): Promise<{
    requiresPrs: boolean;
    repositories: FinalRepositoryResult[];
  }>;
  requiredPrs?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<Array<{ forgeRepository: string; branch: string; headSha: string }>>;
  verifyPublishedPr?(entry: Readonly<DelegatedGoalEntry>, pr: GoalPr): Promise<void>;
  retainedCompletion?(entry: Readonly<DelegatedGoalEntry>): Promise<ChildGoalSnapshot | null>;
  executionAvailable?(entry?: Readonly<DelegatedGoalEntry>): boolean;
  executionUnavailableReason?(entry?: Readonly<DelegatedGoalEntry>): string | null;
  reviewRoot?(entry: Readonly<DelegatedGoalEntry>): Promise<string>;
  steer?(entry: Readonly<DelegatedGoalEntry>, message: string): Promise<void>;
}) {
  const bindings = new Map<
    string,
    {
      handle: GoalChildHandle;
      identity: GoalWorkerIdentity;
      goalId: string;
      stopped: boolean;
      last: ChildGoalSnapshot;
    }
  >();
  const restorationFailures = new Map<string, string>();
  /** Activations waiting for their worker outside the lane. Pause cancels one, and then its
   * worker is stopped instead of bound. */
  const pendingActivations = new Map<string, { cancelled: boolean }>();
  const cancelActivation = (entry: Readonly<DelegatedGoalEntry>) => {
    const pending = pendingActivations.get(entry.id);
    if (pending) pending.cancelled = true;
  };
  /** Why a ready worker of this runtime refused to run its Goal. */
  const startFailures = new Map<string, string>();
  const freeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    }
    return value;
  };
  const completedPreflights = new Map<
    string,
    {
      backend: "native" | "pi-auto";
      result: unknown;
      startPreparation?: DelegatedGoalStartPreparation;
      resumePreparation?: DelegatedGoalResumePreparation;
    }
  >();
  const preflightKey = (
    entry: Readonly<DelegatedGoalEntry>,
    action: "goals.start" | "goals.resume",
    backend: "native" | "pi-auto",
  ) =>
    `${entry.id}:${entry.revision}:${action}:${backend}:${entry.child?.taskId ?? "new"}:` +
    `${entry.child?.childId ?? ""}:${entry.child?.jobId ?? ""}:${entry.child?.attempt ?? 0}:` +
    `${entry.child?.piAutoWorkerBin ?? ""}:${JSON.stringify(entry.child?.repos ?? [])}:` +
    `${JSON.stringify(entry.repos ?? [])}`;
  let lane: Promise<unknown> = Promise.resolve();
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = lane.then(fn);
    lane = result.catch(() => {});
    return result;
  };
  const binding = (entry: Readonly<DelegatedGoalEntry>) => {
    const b = bindings.get(entry.id),
      child = entry.child;
    if (
      !b ||
      !child ||
      child.taskId !== b.identity.taskId ||
      child.childId !== b.identity.childId ||
      child.jobId !== b.identity.jobId ||
      child.attempt !== b.identity.attempt ||
      (child.backend ?? "native") !== (b.handle.backend ?? "native") ||
      child.piAutoWorkerBin !== b.handle.piAutoWorkerBin ||
      JSON.stringify(child.repos ?? []) !== JSON.stringify(b.handle.repos ?? [])
    )
      throw new Error("Stale dedicated goal child binding");
    return b;
  };
  const validate = (snapshot: ChildGoalSnapshot, goalId?: string, activationId?: string) => {
    if (
      !snapshot ||
      typeof snapshot.goalId !== "string" ||
      !snapshot.goalId ||
      (goalId && snapshot.goalId !== goalId) ||
      (activationId && snapshot.activationId !== activationId) ||
      !["active", "paused", "blocked", "usage_limited", "budget_limited", "complete"].includes(
        snapshot.status,
      ) ||
      typeof snapshot.executionStopped !== "boolean" ||
      !(snapshot.waiting === null || typeof snapshot.waiting === "string")
    )
      throw new Error("Invalid dedicated child goal observation");
    return snapshot;
  };
  async function recover(entry: Readonly<DelegatedGoalEntry>) {
    // A worker that is still starting has nothing to recover yet.
    if (!entry.child || bindings.has(entry.id) || pendingActivations.has(entry.id)) return;
    if (!options.recover) return;
    const handle = await options.recover(entry);
    if (!handle) return;
    const id = handle.identity,
      child = entry.child;
    if (
      !handle.managed ||
      id.sessionId !== options.sessionId ||
      id.taskId !== child.taskId ||
      id.childId !== child.childId ||
      id.jobId !== child.jobId ||
      id.attempt !== child.attempt ||
      (child.backend ?? "native") !== (handle.backend ?? "native") ||
      child.piAutoWorkerBin !== handle.piAutoWorkerBin ||
      JSON.stringify(child.repos ?? []) !== JSON.stringify(handle.repos ?? []) ||
      !id.workerEpoch ||
      !id.runtimeId
    )
      throw new Error("Managed Goal recovery identity changed");
    const snapshot = validate(await handle.observe());
    bindings.set(entry.id, {
      handle,
      identity: structuredClone(id),
      goalId: snapshot.goalId!,
      stopped: snapshot.status !== "active" && snapshot.executionStopped,
      last: structuredClone(snapshot),
    });
  }
  async function settle(
    handle: GoalChildHandle,
    snapshot: ChildGoalSnapshot,
  ): Promise<ChildGoalSnapshot> {
    const settled = validate(
      await handle.settle(snapshot.goalId, snapshot.activationId),
      snapshot.goalId,
      snapshot.activationId,
    );
    if (settled.status !== snapshot.status || !settled.executionStopped)
      throw new Error("Goal stop settlement changed lifecycle or is not idle");
    return settled;
  }
  async function runPreflight(
    entry: Readonly<DelegatedGoalEntry>,
    action: "goals.start" | "goals.resume",
    backend: "native" | "pi-auto",
    previous?: DelegatedGoalChild,
    cwd?: string,
  ) {
    const key = preflightKey(entry, action, backend);
    if (completedPreflights.has(key)) return;
    if (action === "goals.resume") {
      await recover(entry);
      const bound = bindings.has(entry.id) ? binding(entry) : undefined;
      if (!previous || (bound && !bound.stopped))
        throw new Error("Previous dedicated goal execution is not stopped");
      if (!bound) await verifyStopped(entry);
    }
    const result = await options.preflight?.(
      structuredClone(entry),
      previous ? structuredClone(previous) : undefined,
      backend,
      action,
      cwd,
    );
    completedPreflights.set(key, { backend, result });
  }
  async function launch(
    entry: Readonly<DelegatedGoalEntry>,
    resume: boolean,
    preparedBackend?: "native" | "pi-auto",
    resumePreparation?: DelegatedGoalResumePreparation,
    cwd?: string,
  ): Promise<DelegatedGoalChild> {
    const exactEntry = structuredClone(entry);
    const unavailable =
      restorationFailures.get(entry.id) ?? options.executionUnavailableReason?.(exactEntry);
    if (options.executionAvailable?.(exactEntry) === false)
      throw new Error(unavailable ?? "Dedicated goal execution is unavailable");
    if (unavailable) throw new Error(unavailable);
    if (resume) await recover(entry);
    const previous = resume && bindings.has(entry.id) ? binding(entry) : undefined;
    if (resume && (!entry.child || (previous && !previous.stopped)))
      throw new Error("Previous dedicated goal execution is not stopped");
    if (resume && !previous) await verifyStopped(entry);
    if (!resume && (entry.child || bindings.has(entry.id)))
      throw new Error("Goal already has a child");
    const action = resume ? "goals.resume" : "goals.start";
    const selectedBackend = options.selectBackend?.() ?? "native";
    if (!resume && preparedBackend && selectedBackend !== preparedBackend)
      throw new DelegatedGoalNoEffectError("Goal launch backend changed after preparation");
    const backend = resume
      ? (entry.child!.backend ?? "native")
      : (preparedBackend ?? selectedBackend);
    const launchKey = preflightKey(entry, action, backend);
    const preflight = completedPreflights.get(launchKey);
    if (options.preflight && !preflight)
      throw new DelegatedGoalNoEffectError("Goal launch preflight is missing or stale");
    if (preflight && preflight.backend !== backend)
      throw new DelegatedGoalNoEffectError("Goal launch backend changed after preflight");
    completedPreflights.delete(launchKey);
    const child = await options.launch(
      structuredClone(entry),
      resume ? structuredClone(entry.child!) : undefined,
      backend,
      resumePreparation,
      preflight?.result,
      cwd,
    );
    if (
      !child.taskId ||
      !child.childId ||
      !child.jobId ||
      !Number.isSafeInteger(child.attempt) ||
      child.attempt < 1 ||
      (child.backend ?? "native") !== backend ||
      (backend === "pi-auto" &&
        (!child.piAutoWorkerBin ||
          JSON.stringify(child.repos ?? []) !== JSON.stringify(entry.repos ?? []))) ||
      (resume &&
        (child.taskId !== entry.child!.taskId ||
          !(
            (child.attempt === entry.child!.attempt &&
              child.childId === entry.child!.childId &&
              child.jobId === entry.child!.jobId) ||
            // Later than the recorded attempt. Failed resumes can leave stopped
            // attempts in between, so the number may skip.
            (child.attempt > entry.child!.attempt && child.childId !== entry.child!.childId)
          )))
    )
      throw new Error("Invalid dedicated goal launch identity");
    return structuredClone(child);
  }
  async function attach(
    entry: DelegatedGoalEntry,
    child: DelegatedGoalChild,
    resume: boolean,
    previous: ReturnType<typeof binding> | undefined,
    restore = false,
  ): Promise<void> {
    let handle: GoalChildHandle | undefined;
    try {
      handle = await options.attach(structuredClone(entry), structuredClone(child));
      const id = structuredClone(handle.identity);
      if (
        id.sessionId !== options.sessionId ||
        (!handle.managed && id.runtimeId !== options.runtimeId) ||
        id.taskId !== child.taskId ||
        id.childId !== child.childId ||
        id.jobId !== child.jobId ||
        id.attempt !== child.attempt ||
        !id.workerEpoch ||
        (handle.backend ?? "native") !== (child.backend ?? "native") ||
        handle.piAutoWorkerBin !== child.piAutoWorkerBin ||
        JSON.stringify(handle.repos ?? []) !== JSON.stringify(child.repos ?? []) ||
        (previous &&
          id.attempt !== previous.identity.attempt &&
          id.workerEpoch === previous.identity.workerEpoch)
      )
        throw new Error("Invalid dedicated goal launch identity");
      for (const [entryId, owned] of bindings) {
        if (
          entryId !== entry.id &&
          (owned.identity.taskId === id.taskId || owned.identity.childId === id.childId)
        )
          throw new Error("Dedicated child execution is already bound to another goal");
      }
      // A restore repeats the saved intent. The worker acknowledges it if this attempt already
      // started or resumed the Goal, so its observed state is not paused or resumed here.
      if (restore) {
        const current = resume ? validate(await handle.observe()) : undefined;
        const snapshot = validate(
          await (current
            ? handle.resume(current.goalId, current.activationId)
            : handle.start(structuredClone(entry))),
        );
        await bind(entry, handle, id, snapshot);
        return;
      }
      let restored = resume
        ? validate(await handle.observe(), previous?.goalId, previous?.last.activationId)
        : undefined;
      // A Pi Auto worker exits once its Goal settles, so one whose Goal is already stopped never
      // ran this activation. Pausing it would end the worker Resume just launched.
      const freshPiAuto =
        handle.backend === "pi-auto" &&
        restored?.status !== "active" &&
        restored?.executionStopped === true;
      if (restored && restored.status !== "complete" && !freshPiAuto) {
        // The previous execution is verified stopped above. The fresh worker can
        // still be busy: a cancelled or lost coordinator never paused its goal,
        // or startup messages are running. Pausing stops that run in this fresh
        // worker, and is a no-op on an already paused goal. A reused worker that
        // already ran this attempt acknowledges Resume until an explicit pause, so
        // this explicit Resume pauses it first even when it is idle.
        restored = validate(
          await handle.pause(restored.goalId, restored.activationId),
          restored.goalId,
        );
      }
      if (restored && (!restored.executionStopped || restored.status === "active"))
        throw new Error("Goal Resume requires verified stopped execution");
      // Goal identity is stable. Bind the new activation separately; the native
      // worker epoch still fences this exact process/attempt.
      const snapshot = validate(
        await (resume
          ? handle.resume(restored!.goalId, restored!.activationId)
          : handle.start(structuredClone(entry))),
      );
      if (
        restored &&
        (snapshot.goalId !== restored.goalId ||
          !snapshot.activationId ||
          snapshot.activationId === restored.activationId)
      )
        throw new Error("Dedicated goal activation did not change on Resume");
      if (snapshot.status === "paused")
        throw new Error("Dedicated child goal did not become active");
      await bind(entry, handle, id, snapshot);
    } catch (error) {
      bindings.delete(entry.id);
      let reason = errorText(error);
      try {
        await handle?.stop();
      } catch (cleanupError) {
        reason += `. Its worker cleanup is uncertain. ${errorText(cleanupError)}`;
      }
      startFailures.set(entry.id, reason);
    }
  }
  /** Binds the handle. A Goal that already stopped is settled and its worker stopped. */
  async function bind(
    entry: Readonly<DelegatedGoalEntry>,
    handle: GoalChildHandle,
    id: GoalWorkerIdentity,
    snapshot: ChildGoalSnapshot,
  ) {
    const bound = {
      handle,
      identity: id,
      goalId: snapshot.goalId,
      stopped: false,
      last: structuredClone(snapshot),
    };
    bindings.set(entry.id, bound);
    startFailures.delete(entry.id);
    if (snapshot.status !== "active") {
      snapshot = await settle(handle, snapshot);
      bound.last = structuredClone(snapshot);
      await handle.stop(snapshot);
      bound.stopped = true;
      bound.last.executionStopped = true;
    }
  }
  async function verifyStopped(entry: Readonly<DelegatedGoalEntry>): Promise<void> {
    if (!entry.child) return;
    // Its worker can't be stopped before it is ready. A cancelled activation stops it then.
    if (pendingActivations.has(entry.id))
      throw new Error(
        "The Goal worker is still starting. Its Goal won't start once it is paused, and the " +
          "worker stops when it is ready. Pause again after that.",
      );
    await recover(entry);
    if (bindings.has(entry.id)) {
      if (!binding(entry).stopped) throw new Error("Dedicated goal execution is not stopped");
      restorationFailures.delete(entry.id);
    } else {
      if (!options.verifyStopped)
        throw new Error("Dedicated goal stop verification is unavailable");
      try {
        await options.verifyStopped(entry);
        restorationFailures.delete(entry.id);
      } catch (error) {
        restorationFailures.set(
          entry.id,
          `Dedicated child stop verification unavailable: ` +
            `${error instanceof Error ? error.message : String(error)}`,
        );
        throw error;
      }
    }
  }
  return {
    sessionId: options.sessionId,
    hasLocalAuthenticatedFullBridge: options.hasLocalAuthenticatedFullBridge,
    executionAvailable: (entry?: Readonly<DelegatedGoalEntry>) => {
      if (entry && restorationFailures.has(entry.id)) return false;
      return (
        options.executionAvailable?.(entry) !== false &&
        (options.executionUnavailableReason?.(entry) ?? null) === null
      );
    },
    executionUnavailableReason: (entry?: Readonly<DelegatedGoalEntry>) =>
      (entry ? restorationFailures.get(entry.id) : undefined) ??
      (options.executionAvailable?.(entry) === false
        ? (options.executionUnavailableReason?.(entry) ?? "Dedicated goal execution is unavailable")
        : undefined) ??
      options.executionUnavailableReason?.(entry) ??
      null,
    piAutoGoalView: async (entry: Readonly<DelegatedGoalEntry>) => {
      if (entry.child?.backend !== "pi-auto" || !options.piAutoGoalView)
        throw new Error("Pi Auto Goal diagnostics are unavailable");
      if (bindings.has(entry.id)) binding(entry);
      // A read must not recover/control workers or occupy the lifecycle effect lane.
      const view = await options.piAutoGoalView(freeze(structuredClone(entry)));
      if (bindings.has(entry.id)) binding(entry);
      return freeze(structuredClone(view));
    },
    verifyStopped: (entry: Readonly<DelegatedGoalEntry>) => {
      cancelActivation(entry);
      return serialize(() => verifyStopped(entry));
    },
    findLaunch: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (!options.findLaunch) throw new Error("The Goal coordinator inventory is unavailable");
        return await options.findLaunch(entry);
      }),
    verifyLegacyForget: (
      goal: Readonly<DelegatedGoalEntry>,
      pendingIntent: Readonly<DelegatedGoalIntent> | null,
    ) =>
      serialize(async () => {
        if (!options.verifyLegacyForget)
          throw new Error("Legacy Goal forget eligibility is unavailable");
        const exactGoal = freeze(structuredClone(goal));
        const exactIntent = pendingIntent === null ? null : freeze(structuredClone(pendingIntent));
        await options.verifyLegacyForget(exactGoal, exactIntent);
      }),
    humanForgetReport: (goal: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (!options.humanForgetReport) throw new Error("Goal resource report is unavailable");
        if (!goal.id || !Number.isSafeInteger(goal.revision) || goal.revision < 1)
          throw new Error("Goal resource report identity is invalid");
        if (goal.status === "active") throw new Error("Cannot report a current active Goal");
        if (goal.child && bindings.has(goal.id)) binding(goal);
        const report = await options.humanForgetReport(freeze(structuredClone(goal)));
        if (
          !report ||
          !["legacy", "readable", "missing", "corrupt", "unreadable", "unverified"].includes(
            report.state,
          ) ||
          !Array.isArray(report.entries) ||
          (report.unverifiedRows !== undefined &&
            (!Array.isArray(report.unverifiedRows) || report.state !== "unverified")) ||
          !Array.isArray(report.cleanupCommands) ||
          report.cleanupCommands.some((command) => typeof command !== "string") ||
          (report.recordPath !== undefined && typeof report.recordPath !== "string") ||
          (report.recordSha256 !== undefined && !/^[0-9a-f]{64}$/.test(report.recordSha256)) ||
          (report.note !== undefined && typeof report.note !== "string") ||
          !validHumanForgetResourceViews(report.entries) ||
          (report.state === "unverified" &&
            (report.entries.length !== 0 || report.cleanupCommands.length !== 0))
        )
          throw new Error("Invalid Goal resource report");
        return freeze(structuredClone(report));
      }),
    verifyClearable: (context: DelegatedGoalClearVerification) =>
      serialize(async () => {
        const exact = structuredClone(context);
        if (
          !options.verifyClearable ||
          exact.intent.action !== "goals.start" ||
          exact.intent.entryId !== exact.entry.id ||
          !exact.intent.requestId ||
          !Number.isSafeInteger(exact.intent.expectedEntryRevision) ||
          exact.intent.expectedEntryRevision < 1 ||
          exact.intent.expectedEntryRevision > exact.entryRevision ||
          exact.intent.previousChild !== null ||
          !exact.intent.writerEpoch ||
          !exact.child ||
          exact.child.backend !== "pi-auto" ||
          !exact.child.taskId ||
          !exact.child.childId ||
          !exact.child.jobId ||
          !Number.isSafeInteger(exact.child.attempt) ||
          exact.child.attempt < 1 ||
          exact.entry.child?.backend !== "pi-auto" ||
          JSON.stringify(exact.child) !== JSON.stringify(exact.entry.child) ||
          exact.entry.revision !== exact.entryRevision
        )
          throw new Error("Pi cannot check this failed Pi Auto Start for Clear");
        await options.verifyClearable(freeze(exact));
      }),
    verifyCleanup: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (entry.child?.backend !== "pi-auto") return;
        if (!options.verifyCleanup)
          throw new Error(
            "Pi Auto volume, artifact and helper teardown verification is unavailable",
          );
        await options.verifyCleanup(entry);
      }),
    verifyCompletion: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (entry.child?.backend !== "pi-auto") return false;
        if (!options.verifyCompletion)
          throw new Error("Pi cannot check the Draft's Apply and cleanup receipt");
        const result = await options.verifyCompletion(entry);
        const origins = entry.originBindings;
        if (!origins?.length || origins.length !== result.repositories.length)
          throw new Error("Original Pi Auto Goal repository origins are unavailable");
        const requiredPrs = requiredPiAutoPrs(result.repositories, origins);
        return { requiresPrs: requiredPrs.length > 0, requiredPrs };
      }),
    requiredPrs: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (entry.child?.backend !== "pi-auto" || !options.requiredPrs)
          throw new Error("Pi Auto applied repository coverage is unavailable");
        return await options.requiredPrs(entry);
      }),
    verifyPublishedPr: (entry: Readonly<DelegatedGoalEntry>, pr: GoalPr) =>
      serialize(async () => {
        if (entry.child?.backend !== "pi-auto" || !options.verifyPublishedPr)
          throw new Error("Pi Auto host PR registration is unavailable");
        await options.verifyPublishedPr(entry, pr);
      }),
    prEvent: (entry: Readonly<DelegatedGoalEntry>, ref: string, event: PrEvent) =>
      serialize(async () => {
        await recover(entry);
        const b = binding(entry);
        if (b.stopped || !b.handle.prEvent)
          throw new Error("This Pi Auto Goal has no running child to receive PR events");
        const observed = validate(
          await b.handle.prEvent(ref, structuredClone(event), b.goalId, b.last.activationId!),
          b.goalId,
          b.last.activationId,
        );
        binding(entry);
        b.last = structuredClone(observed);
        return structuredClone(observed);
      }),
    reviewRoot: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (!entry.child || !options.reviewRoot) throw new Error("Goal review access unavailable");
        if (bindings.has(entry.id)) binding(entry);
        return options.reviewRoot(entry);
      }),
    // Edits are parent metadata only. The next explicit Resume synchronizes
    // that durable entry into the restored, paused engine before activation.
    update: (entry: Readonly<DelegatedGoalEntry>) => {
      cancelActivation(entry);
      return serialize(() => verifyStopped(entry));
    },
    steer: (entry: Readonly<DelegatedGoalEntry>, message: string) =>
      serialize(async () => {
        if (entry.status !== "active" || !entry.child) return;
        await recover(entry);
        if (!bindings.has(entry.id)) return;
        const b = binding(entry);
        if (b.stopped) return;
        if (!b.handle.prompt)
          throw new Error("Worker does not support live Goal updates. Reload required");
        await b.handle.prompt(message);
        binding(entry);
      }),
    updateLimits: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        await recover(entry);
        // Stopped workers consume the durable parent policy only on explicit Resume.
        if (!bindings.has(entry.id)) {
          await verifyStopped(entry);
          return;
        }
        const b = binding(entry);
        if (b.stopped) return;
        const before = validate(await b.handle.observe(), b.goalId, b.last.activationId);
        if (!before.limitsEditable || !before.activationId || !b.handle.updateLimits)
          throw new Error("Worker does not support live limit editing. Reload required");
        binding(entry);
        const observed = validate(
          await b.handle.updateLimits(entry, b.goalId, before.activationId!),
          b.goalId,
        );
        binding(entry);
        if (observed.activationId !== before.activationId)
          throw new Error("Child goal activation changed during limit edit");
        if (
          observed.tokenBudget !== entry.tokenBudget ||
          JSON.stringify(observed.limits) !== JSON.stringify(entry.continuationLimits)
        )
          throw new Error("Child limit policy receipt differs from requested policy");
        // Do not stop a process here: it may be finishing a tool at the safe boundary.
        b.last = structuredClone(observed);
      }),
    answer: (entry: Readonly<DelegatedGoalEntry>, reply: GoalQuestionReply, requestId: string) =>
      serialize(async () => {
        await recover(entry);
        const b = binding(entry);
        if (b.stopped || !b.handle.answer || reply.workerEpoch !== b.identity.workerEpoch)
          throw new Error("Goal question worker is unavailable or changed");
        const observed = validate(
          await b.handle.answer(reply, requestId),
          b.goalId,
          b.last.activationId,
        );
        binding(entry);
        b.last = structuredClone(observed);
        return structuredClone(observed);
      }),
    prepareStart: async (entry: Readonly<DelegatedGoalEntry>) => {
      const backend = options.selectBackend?.() ?? "native";
      const key = preflightKey(entry, "goals.start", backend);
      let prepared = completedPreflights.get(key);
      if (!prepared && !options.preflight) {
        prepared = { backend, result: undefined };
        completedPreflights.set(key, prepared);
      }
      if (!prepared) throw new DelegatedGoalNoEffectError("Goal Start preflight is unavailable");
      if (prepared.startPreparation) return structuredClone(prepared.startPreparation);
      if (backend !== "pi-auto") {
        prepared.startPreparation = { backend };
        return { backend };
      }
      if (!options.preparePiAutoStart)
        throw new Error("Trusted Pi Auto repository-origin preparation is unavailable");
      const originBindings = await options.preparePiAutoStart(entry);
      prepared.startPreparation = { backend, originBindings };
      return { backend, originBindings: structuredClone(originBindings) };
    },
    // The registry calls this once it durably names the launched attempt, and again for an
    // active Goal it restored. The Goal then starts or resumes in that worker when it is ready.
    // A worker that never gets there is blocked.
    activate: (entry: Readonly<DelegatedGoalEntry>, how: "start" | "resume" | "restore") => {
      const exact = structuredClone(entry);
      const child = structuredClone(exact.child!);
      // Only a Pi Auto MicroVM waits outside the lane. A native worker waits in the lane, so a
      // Pause queued behind it pauses the started Goal.
      const awaitReady = child.backend === "pi-auto" ? options.awaitReady : undefined;
      if (!awaitReady) {
        void serialize(async () => {
          if (how !== "restore")
            return attach(
              exact,
              child,
              how === "resume",
              how === "resume" ? bindings.get(exact.id) : undefined,
            );
          if (bindings.has(exact.id) || !options.attemptStatus) return;
          const status = await options.attemptStatus(exact);
          // A first attempt that never reported a Goal still has to start it.
          if (status.live)
            await attach(exact, child, status.goal !== null || child.attempt > 1, undefined, true);
        }).catch((error) => restorationFailures.set(exact.id, errorText(error)));
        return;
      }
      // A restore leaves an activation that is still waiting for its worker alone.
      if (how === "restore" && pendingActivations.has(exact.id)) return;
      const pending = { cancelled: false };
      if (how !== "restore") pendingActivations.set(exact.id, pending);
      const current = () => pendingActivations.get(exact.id) === pending && !pending.cancelled;
      void (async () => {
        let resume = how === "resume";
        if (how === "restore") {
          const status = await serialize(async () => {
            if (bindings.has(exact.id) || pendingActivations.has(exact.id)) return null;
            if (!options.attemptStatus) return null;
            const status = await options.attemptStatus(exact);
            if (status.live) pendingActivations.set(exact.id, pending);
            return status;
          });
          if (!status?.live) return;
          resume = status.goal !== null || child.attempt > 1;
        }
        // The wait runs outside the lane, so a booting Pi Auto MicroVM doesn't hold up other
        // operations and Goals. The Goal is bound in the lane once its worker is ready.
        try {
          await awaitReady(exact, child);
        } catch (error) {
          await serialize(async () => {
            if (current()) startFailures.set(exact.id, errorText(error));
          });
          return;
        }
        await serialize(async () => {
          if (current())
            return attach(
              exact,
              child,
              resume,
              how === "resume" ? bindings.get(exact.id) : undefined,
              how === "restore",
            );
          if (pendingActivations.get(exact.id) !== pending) return;
          // Paused while it waited. Its worker must not run the Goal, so it is stopped.
          const handle = await options.attach(structuredClone(exact), structuredClone(child));
          await handle.stop();
          // The binding of the attempt it replaced must not stand in for this one. Its stop is
          // now proven from the durable record, as after a reload.
          if (bindings.get(exact.id)?.identity.attempt !== child.attempt) bindings.delete(exact.id);
        });
      })()
        .catch((error) => restorationFailures.set(exact.id, errorText(error)))
        .finally(() => {
          if (pendingActivations.get(exact.id) === pending) pendingActivations.delete(exact.id);
        });
    },
    start: (
      entry: Readonly<DelegatedGoalEntry>,
      preparation?: DelegatedGoalStartPreparation,
      cwd?: string,
    ) => serialize(() => launch(entry, false, preparation?.backend, undefined, cwd)),
    prepareResume: async (entry: Readonly<DelegatedGoalEntry>) => {
      const backend = entry.child?.backend ?? "native";
      const key = preflightKey(entry, "goals.resume", backend);
      let prepared = completedPreflights.get(key);
      if (!prepared && !options.preflight) {
        prepared = { backend, result: undefined };
        completedPreflights.set(key, prepared);
      }
      if (!prepared) throw new DelegatedGoalNoEffectError("Goal Resume preflight is unavailable");
      if (backend !== "pi-auto") return undefined;
      if (prepared.resumePreparation) return structuredClone(prepared.resumePreparation);
      if (!options.preparePiAutoResume)
        throw new Error("Trusted Pi Auto continuation preparation is unavailable");
      const resumePreparation = await options.preparePiAutoResume(entry);
      prepared.resumePreparation = structuredClone(resumePreparation);
      return resumePreparation;
    },
    resume: (
      entry: Readonly<DelegatedGoalEntry>,
      preparation?: DelegatedGoalResumePreparation,
      cwd?: string,
    ) => serialize(() => launch(entry, true, undefined, preparation, cwd)),
    holdResume: <T>(entry: Readonly<DelegatedGoalEntry>, resume: () => Promise<T>) =>
      options.holdResume ? options.holdResume(structuredClone(entry), resume) : resume(),
    preflight: (
      entry: Readonly<DelegatedGoalEntry>,
      action: "goals.start" | "goals.resume",
      cwd?: string,
    ) =>
      serialize(async () => {
        const preflightEntry = structuredClone(entry);
        const unavailable =
          restorationFailures.get(entry.id) ?? options.executionUnavailableReason?.(preflightEntry);
        if (options.executionAvailable?.(preflightEntry) === false)
          throw new Error(unavailable ?? "Dedicated goal execution is unavailable");
        if (unavailable) throw new Error(unavailable);
        const previous = action === "goals.resume" ? structuredClone(entry.child!) : undefined;
        const backend =
          action === "goals.resume"
            ? (previous!.backend ?? "native")
            : (options.selectBackend?.() ?? "native");
        await runPreflight(preflightEntry, action, backend, previous, cwd);
      }),
    pause: (entry: Readonly<DelegatedGoalEntry>) => {
      cancelActivation(entry);
      return serialize(async () => {
        await recover(entry);
        // A starting attempt has no binding of its own yet. The one still held belongs to the
        // attempt it replaces, so ask for the stop proof: it says to pause again once ready.
        if (!bindings.has(entry.id) || pendingActivations.has(entry.id)) {
          await verifyStopped(entry);
          return;
        }
        const b = binding(entry);
        if (b.stopped) return structuredClone(b.last);
        const snapshot = validate(
          await b.handle.pause(b.goalId, b.last.activationId),
          b.goalId,
          b.last.activationId,
        );
        binding(entry);
        if (
          snapshot.status !== "complete" &&
          (!["paused", "blocked", "usage_limited", "budget_limited"].includes(snapshot.status) ||
            !snapshot.executionStopped)
        )
          throw new Error("Dedicated child goal pause did not verify stopped execution");
        await b.handle.stop(snapshot);
        if (snapshot.status === "complete") snapshot.executionStopped = true;
        binding(entry);
        b.stopped = true;
        restorationFailures.delete(entry.id);
        b.last = structuredClone(snapshot);
        return structuredClone(b.last);
      });
    },
    observe: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        // A worker that is still booting has not started its Goal yet.
        if (pendingActivations.get(entry.id)?.cancelled === false)
          return { status: "active" as const, executionStopped: false };
        // An attempt whose Goal never started is blocked. Its stop counts only when proven.
        const failure =
          entry.child && !bindings.has(entry.id)
            ? (startFailures.get(entry.id) ?? (await options.launchFailure?.(entry)))
            : undefined;
        if (failure) {
          let stopped = true;
          try {
            await verifyStopped(entry);
            startFailures.delete(entry.id);
          } catch {
            stopped = false;
          }
          return {
            status: "blocked" as const,
            executionStopped: stopped,
            waiting: null,
            summary: failure,
            goalId: undefined,
          };
        }
        await recover(entry);
        // A missing in-memory binding is not stop evidence. Reconcile only from
        // the exact durable task/attempt process proof, never by relaunching.
        if (!bindings.has(entry.id)) {
          if (!entry.child) return null;
          try {
            await verifyStopped(entry);
          } catch {
            return null;
          }
          const completed = await options.retainedCompletion?.(entry);
          if (completed) {
            validate(completed);
            if (completed.status !== "complete" || !completed.executionStopped)
              throw new Error("Invalid retained completion");
            return completed;
          }
          return {
            status: "paused" as const,
            executionStopped: true,
            waiting: null,
            summary:
              "Dedicated child execution stopped during parent reload. " +
              "Explicit Resume is required.",
            goalId: undefined,
          };
        }
        const b = binding(entry);
        if (b.stopped) return structuredClone(b.last);
        let observed: ChildGoalSnapshot;
        try {
          observed = await b.handle.observe();
        } catch (error) {
          try {
            if (!options.verifyStopped)
              throw new Error("Exact retained execution stop proof is unavailable");
            await options.verifyStopped(entry);
            binding(entry);
            const completed = await options.retainedCompletion?.(entry);
            if (completed) {
              const receipt = validate(completed, b.goalId);
              if (receipt.status !== "complete" || !receipt.executionStopped)
                throw new Error("Invalid retained completion");
              binding(entry);
              await b.handle.stop(receipt);
              binding(entry);
              b.stopped = true;
              b.last = structuredClone(receipt);
              restorationFailures.delete(entry.id);
              return structuredClone(b.last);
            }
            await b.handle.stop();
            binding(entry);
            b.stopped = true;
            b.last = {
              ...b.last,
              status: "paused",
              executionStopped: true,
              waiting: null,
              summary: "Owned dedicated child execution exited. Explicit Resume is required.",
            };
            restorationFailures.delete(entry.id);
            return structuredClone(b.last);
          } catch (proofError) {
            restorationFailures.set(
              entry.id,
              `Dedicated child observation unavailable: ` +
                `${error instanceof Error ? error.message : String(error)}. ` +
                `Stop proof: ` +
                `${proofError instanceof Error ? proofError.message : String(proofError)}`,
            );
            return null;
          }
        }
        let snapshot = validate(observed, b.goalId, b.last.activationId);
        restorationFailures.delete(entry.id);
        binding(entry);
        if (snapshot.status !== "active") {
          snapshot = await settle(b.handle, snapshot);
          binding(entry);
          await b.handle.stop(snapshot);
          binding(entry);
          b.stopped = true;
          snapshot.executionStopped = true;
        }
        b.last = structuredClone(snapshot);
        return structuredClone(snapshot);
      }),
  };
}
