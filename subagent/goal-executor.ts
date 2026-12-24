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
} from "../workflows/delegated-goals.ts";
import {
  validHumanForgetResourceViews,
  type HumanForgetReport,
} from "../workflows/human-goal-forget.ts";
import { sameGoalWorker, type GoalWorkerIdentity } from "./goal-rpc.ts";
import type { GoalQuestionReply } from "../workflows/goal-story.ts";
import {
  DelegatedGoalLaunchFailure,
  DelegatedGoalNoEffectError,
  isDelegatedGoalLaunchFailure,
} from "../shared/delegated-goal-errors.ts";
import type { GoalPr, PrEvent } from "../workflows/goal/prs.ts";
import type { FinalRepositoryResult } from "./pi-auto-goal-receipt.ts";

export type ChildGoalSnapshot = {
  goalId: string;
  activationId?: string;
  revision?: number;
  status: DelegatedGoalEntry["status"];
  executionStopped: boolean;
  waiting: string | null;
  tasks?: DelegatedGoalEntry["tasks"];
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
  policyRevision?: number;
  tokenBudget?: number | null;
  limits?: DelegatedGoalEntry["continuationLimits"];
};
export async function resumeRestoredGoal(
  observe: () => Promise<ChildGoalSnapshot>,
  resume: () => Promise<ChildGoalSnapshot>,
): Promise<ChildGoalSnapshot> {
  const restored = await observe();
  if (
    !["paused", "blocked", "usage_limited", "budget_limited"].includes(restored.status) ||
    !restored.executionStopped
  )
    throw new Error("Dedicated goal restore must be resumable and idle before explicit Resume");
  return await resume();
}

/** An active Pi Auto Goal has no running coordinator. The owner may relaunch it for a PR event. */
export class NoLiveGoalChildError extends Error {
  readonly code = "no_live_goal_child";
  constructor() {
    super("This Pi Auto Goal has no running child to receive PR events");
  }
}

export type GoalChildHandle = {
  /** Identity is verified by the ordinary manager, not a separate parent RPC run. */
  managed?: true;
  backend?: "native" | "pi-auto";
  piAutoWorkerBin?: string;
  repos?: string[];
  identity: GoalWorkerIdentity;
  model: string;
  start(entry: Readonly<DelegatedGoalEntry>): Promise<ChildGoalSnapshot>;
  resume(expectedGoalId?: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
  pause(expectedGoalId?: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
  observe(): Promise<ChildGoalSnapshot>;
  prompt?(message: string): Promise<void>;
  /** Idle stop receipt cancels actual pending waiters before process teardown. */
  settle?(expectedGoalId: string, expectedActivationId?: string): Promise<ChildGoalSnapshot>;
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
    expectedPolicyRevision: number,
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
  /** Launch the resolved coordinator role without prompting before structured start/resume. */
  launch(
    entry: Readonly<DelegatedGoalEntry>,
    previous?: DelegatedGoalChild,
    backend?: "native" | "pi-auto",
    resumePreparation?: DelegatedGoalResumePreparation,
    preflightPreparation?: unknown,
  ): Promise<GoalChildHandle>;
  /** Selects only new attempts; Resume is pinned to the retained child discriminator. */
  selectBackend?(): "native" | "pi-auto";
  preparePiAutoStart?(entry: Readonly<DelegatedGoalEntry>): Promise<GoalOriginBinding[]>;
  preparePiAutoResume?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<DelegatedGoalResumePreparation>;
  preflight?(
    entry: Readonly<DelegatedGoalEntry>,
    previous: DelegatedGoalChild | undefined,
    backend: "native" | "pi-auto",
    action: "goals.start" | "goals.resume",
  ): Promise<unknown>;
  recover?(entry: Readonly<DelegatedGoalEntry>): Promise<GoalChildHandle | null>;
  verifyStopped?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  verifyLaunchAbsent?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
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
  const freeze = <T>(value: T): T => {
    if (value && typeof value === "object" && !Object.isFrozen(value)) {
      Object.freeze(value);
      for (const child of Object.values(value)) freeze(child);
    }
    return value;
  };
  // Retain a spawned exact attempt when launch RPC/receipt fails before the saved
  // registry can link it. A durable registry intent still blocks retry/replay.
  const uncertainLaunches = new Map<
    string,
    { handle: GoalChildHandle; identity: GoalWorkerIdentity }
  >();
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
      !sameGoalWorker(b.identity, b.handle.identity) ||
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
    if (!entry.child || bindings.has(entry.id) || !options.recover) return;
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
    if (!handle.settle) return snapshot; // Older executors have no cancellation receipt.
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
    );
    completedPreflights.set(key, { backend, result });
  }
  async function launch(
    entry: Readonly<DelegatedGoalEntry>,
    resume: boolean,
    preparedBackend?: "native" | "pi-auto",
    resumePreparation?: DelegatedGoalResumePreparation,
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
    let handle: GoalChildHandle;
    try {
      handle = await options.launch(
        structuredClone(entry),
        resume ? structuredClone(entry.child!) : undefined,
        backend,
        resumePreparation,
        preflight?.result,
      );
    } catch (error) {
      if (isDelegatedGoalLaunchFailure(error)) {
        const child = error.child;
        if (
          !child.taskId ||
          !child.childId ||
          !child.jobId ||
          !Number.isSafeInteger(child.attempt) ||
          child.attempt < 1
        )
          throw new Error("Dedicated Goal launch failure has no valid attempt identity");
        throw new DelegatedGoalLaunchFailure(error.message, child);
      }
      throw error;
    }
    const id = structuredClone(handle.identity);
    // Set once the goal itself is started or resumed in the new worker.
    let goalActivated = false;
    if (!resume) uncertainLaunches.set(entry.id, { handle, identity: id });
    try {
      if (
        typeof handle.model !== "string" ||
        !handle.model.trim() ||
        (handle.backend !== undefined && handle.backend !== backend) ||
        (backend === "pi-auto" &&
          (handle.backend !== "pi-auto" || !handle.piAutoWorkerBin || !handle.repos?.length)) ||
        ((backend === "pi-auto" || handle.repos !== undefined) &&
          JSON.stringify(handle.repos ?? []) !== JSON.stringify(entry.repos ?? [])) ||
        handle.model.length > 512 ||
        id.sessionId !== options.sessionId ||
        (!handle.managed && id.runtimeId !== options.runtimeId) ||
        !Number.isSafeInteger(id.attempt) ||
        id.attempt < 1 ||
        !id.taskId ||
        !id.childId ||
        !id.jobId ||
        !id.workerEpoch ||
        (resume &&
          (id.taskId !== entry.child!.taskId ||
            !(
              (handle.managed &&
                id.attempt === entry.child!.attempt &&
                id.childId === entry.child!.childId &&
                id.jobId === entry.child!.jobId) ||
              // Later than the recorded attempt. Failed resumes can leave stopped
              // attempts in between, so the number may skip.
              (id.attempt > entry.child!.attempt &&
                id.childId !== entry.child!.childId &&
                (!previous || id.workerEpoch !== previous.identity.workerEpoch))
            )))
      )
        throw new Error("Invalid dedicated goal launch identity");
      for (const [entryId, owned] of bindings) {
        if (
          entryId !== entry.id &&
          (owned.identity.taskId === id.taskId || owned.identity.childId === id.childId)
        )
          throw new Error("Dedicated child execution is already bound to another goal");
      }
      let restored = resume
        ? validate(await handle.observe(), previous?.goalId, previous?.last.activationId)
        : undefined;
      if (restored && restored.status !== "complete" && !restored.executionStopped) {
        // The previous execution is verified stopped above. The fresh worker can
        // still be busy: a cancelled or lost coordinator never paused its goal,
        // or startup messages are running. Pausing stops that run in this fresh
        // worker, and is a no-op on an already paused goal.
        restored = validate(
          await handle.pause(restored.goalId, restored.activationId),
          restored.goalId,
        );
      }
      if (restored && (!restored.executionStopped || restored.status === "active"))
        throw new Error("Goal Resume requires verified stopped execution");
      // Goal identity is stable. Bind the new activation separately; the native
      // worker epoch still fences this exact process/attempt.
      goalActivated = true;
      let snapshot = validate(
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
      if (!sameGoalWorker(id, handle.identity))
        throw new Error("Dedicated goal attempt changed during launch");
      if (snapshot.status === "paused")
        throw new Error("Dedicated child goal did not become active");
      const bound = {
        handle,
        identity: id,
        goalId: snapshot.goalId,
        stopped: false,
        last: structuredClone(snapshot),
      };
      bindings.set(entry.id, bound);
      uncertainLaunches.delete(entry.id);
      if (snapshot.status !== "active") {
        snapshot = await settle(handle, snapshot);
        if (!sameGoalWorker(id, handle.identity))
          throw new Error("Dedicated goal attempt changed during settlement");
        bound.last = structuredClone(snapshot);
        await handle.stop(snapshot);
        bound.stopped = true;
        bound.last.executionStopped = true;
      }
      return {
        taskId: id.taskId,
        childId: id.childId,
        jobId: id.jobId,
        attempt: id.attempt,
        model: handle.model,
        backend,
        piAutoWorkerBin: handle.piAutoWorkerBin,
        repos: handle.repos,
      };
    } catch (error) {
      const failedChild = {
        taskId: id.taskId,
        childId: id.childId,
        jobId: id.jobId,
        attempt: id.attempt,
        ...(typeof handle.model === "string" && handle.model.trim() ? { model: handle.model } : {}),
        backend,
        piAutoWorkerBin: handle.piAutoWorkerBin,
        repos: handle.repos,
      };
      try {
        await handle.stop();
        uncertainLaunches.delete(entry.id);
      } catch (cleanupError) {
        const reason =
          `Pi Auto launch/receipt failed and exact worker cleanup is uncertain: ` +
          `${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`;
        restorationFailures.set(entry.id, reason);
        const message = `${errorText(error)}; ${reason}`;
        if (backend === "pi-auto")
          throw new DelegatedGoalLaunchFailure(message, failedChild, { cause: cleanupError });
        throw new Error(message, { cause: cleanupError });
      }
      // A pi-auto handle may already own bootstrap resources before the Goal
      // activates. Even successful teardown is not proof that nothing was allocated.
      // Preserve its exact attempt so normal guarded reconciliation can stop/resume it.
      if (backend === "pi-auto")
        throw new DelegatedGoalLaunchFailure(errorText(error), failedChild);
      if (!goalActivated) throw new DelegatedGoalNoEffectError(errorText(error));
      throw error;
    }
  }
  async function verifyStopped(entry: Readonly<DelegatedGoalEntry>): Promise<void> {
    if (!entry.child) return;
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
    protocol: 1 as const,
    sessionId: options.sessionId,
    executionAvailable: (entry?: Readonly<DelegatedGoalEntry>) => {
      if (entry && (restorationFailures.has(entry.id) || uncertainLaunches.has(entry.id)))
        return false;
      return (
        options.executionAvailable?.(entry) !== false &&
        (options.executionUnavailableReason?.(entry) ?? null) === null
      );
    },
    executionUnavailableReason: (entry?: Readonly<DelegatedGoalEntry>) =>
      (entry ? restorationFailures.get(entry.id) : undefined) ??
      (entry && uncertainLaunches.has(entry.id)
        ? "The last launch is kept for cleanup. Clear or reconcile this Goal before you start it " +
          "again"
        : undefined) ??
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
    verifyStopped: (entry: Readonly<DelegatedGoalEntry>) => serialize(() => verifyStopped(entry)),
    verifyLaunchAbsent: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        if (!options.verifyLaunchAbsent)
          throw new Error("Dedicated Goal launch absence verification is unavailable");
        await options.verifyLaunchAbsent(entry);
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
        const requiredPrs = result.repositories.flatMap((repo) => {
          const origin = origins.find((binding) => binding.repository === repo.repository);
          if (
            !origin ||
            origin.name !== repo.name ||
            origin.assigned_branch !== repo.assigned_branch ||
            origin.forgeRepository !== repo.forgeRepository
          )
            throw new Error("Applied repository changed its pinned Goal origin");
          return ["applied", "unchanged"].includes(repo.intent) &&
            repo.result_commit !== origin.baseline_commit
            ? [
                {
                  forgeRepository: repo.forgeRepository ?? "",
                  branch: origin.assigned_branch,
                  headSha: repo.result_commit,
                },
              ]
            : [];
        });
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
        if (!bindings.has(entry.id) || bindings.get(entry.id)!.stopped)
          throw new NoLiveGoalChildError();
        const b = binding(entry);
        if (!b.handle.prEvent)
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
    update: (entry: Readonly<DelegatedGoalEntry>) => serialize(() => verifyStopped(entry)),
    steer: (entry: Readonly<DelegatedGoalEntry>, message: string) =>
      serialize(async () => {
        if (entry.status !== "active" || !entry.child) return;
        await recover(entry);
        const b = bindings.has(entry.id) ? binding(entry) : undefined;
        if (!b || b.stopped) {
          if (entry.child.backend !== "pi-auto") return;
          // An active Pi Auto Goal whose coordinator is not reachable here must not look updated.
          throw new Error(
            "The Goal change was saved, but its coordinator was not told. " +
              "It is not running in this session. It sees the change when the Goal resumes",
          );
        }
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
        if (
          !before.limitsEditable ||
          !Number.isSafeInteger(before.policyRevision) ||
          !before.activationId ||
          !b.handle.updateLimits
        )
          throw new Error("Worker does not support live limit editing. Reload required");
        binding(entry);
        const observed = validate(
          await b.handle.updateLimits(
            entry,
            b.goalId,
            before.policyRevision!,
            before.activationId!,
          ),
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
    start: (entry: Readonly<DelegatedGoalEntry>, preparation?: DelegatedGoalStartPreparation) =>
      serialize(() => launch(entry, false, preparation?.backend)),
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
    resume: (entry: Readonly<DelegatedGoalEntry>, preparation?: DelegatedGoalResumePreparation) =>
      serialize(() => launch(entry, true, undefined, preparation)),
    preflight: (entry: Readonly<DelegatedGoalEntry>, action: "goals.start" | "goals.resume") =>
      serialize(async () => {
        const preflightEntry = structuredClone(entry);
        const unavailable =
          restorationFailures.get(entry.id) ?? options.executionUnavailableReason?.(preflightEntry);
        if (
          uncertainLaunches.has(entry.id) ||
          options.executionAvailable?.(preflightEntry) === false
        )
          throw new Error(unavailable ?? "Dedicated goal execution is unavailable");
        if (unavailable) throw new Error(unavailable);
        const previous = action === "goals.resume" ? structuredClone(entry.child!) : undefined;
        const backend =
          action === "goals.resume"
            ? (previous!.backend ?? "native")
            : (options.selectBackend?.() ?? "native");
        await runPreflight(preflightEntry, action, backend, previous);
      }),
    pause: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
        await recover(entry);
        if (!bindings.has(entry.id)) {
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
      }),
    observe: (entry: Readonly<DelegatedGoalEntry>) =>
      serialize(async () => {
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
