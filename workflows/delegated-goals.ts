import { randomUUID } from "node:crypto";
import { initialState, step, type State, type Event } from "./delegated-goal-machine.ts";
import {
  MAX_GOAL_PRS,
  MAX_PI_AUTO_GOAL_PRS,
  parsePrRef,
  type GoalCheck,
  type GoalPr,
} from "./goal/prs.ts";
import { assertHostPrCoverage } from "./goal/host-publication-gate.ts";
import { validateGoalOriginBindings } from "./delegated-goal-transitions.ts";
import type { GoalStatus } from "../shared/goal-model.ts";
import type { GoalStory, GoalQuestionReply } from "./goal-story.ts";
import type { GoalPlanning, GoalPlanningAction } from "./goal-planning.ts";
import type { GoalDiagnostics } from "./goal-diagnostics.ts";
import type { GoalReviewReference } from "./goal-review.ts";
import type { GoalContinuationLimits } from "../shared/delegated-goal-policy.ts";
export { DEDICATED_GOAL_LIMITS } from "../shared/delegated-goal-policy.ts";
import {
  isDelegatedGoalLaunchFailure,
  isDelegatedGoalNoEffectError,
} from "../shared/delegated-goal-errors.ts";

export type DelegatedGoalStatus = GoalStatus;
export type DelegatedGoalChild = {
  backend?: "native" | "pi-auto";
  piAutoWorkerBin?: string;
  repos?: string[];
  taskId: string;
  childId: string;
  jobId: string;
  attempt: number;
  model?: string;
};
export type GoalOriginBinding = {
  name: string;
  repository: string;
  assigned_branch: string;
  baseline_commit: string;
  forgeRepository?: string;
};
export type DelegatedGoalStartPreparation = {
  backend: "native" | "pi-auto";
  originBindings?: GoalOriginBinding[];
};
export type DelegatedGoalResumePreparation = {
  piAutoContinuity?: {
    stateDirectory: string;
    resumeDraftId: string;
    repositoryBindings: GoalOriginBinding[];
  };
};
export type RequiredGoalPr = { forgeRepository: string; branch: string; headSha: string };
export type DelegatedGoalCompletionVerification = {
  requiresPrs?: boolean;
  requiredPrs?: RequiredGoalPr[];
  hostChecks?: GoalCheck[];
  hostPrs?: GoalPr[];
};
export type DelegatedGoalEntry = {
  id: string;
  revision: number;
  policyRevision?: number;
  text: string;
  repos?: string[];
  /** Original lifetime pins, independent of each subsequent Draft's baseline. */
  originBindings?: GoalOriginBinding[];
  status: DelegatedGoalStatus;
  tasks: Array<{
    id: string;
    text: string;
    status: "pending" | "in_progress" | "completed" | "blocked";
  }>;
  child: DelegatedGoalChild | null;
  tokenBudget: number | null;
  tokensUsed: number;
  continuationLimits?: Partial<GoalContinuationLimits>;
  automaticTurns: number;
  noProgressTurns: number;
  summary: string | null;
  waiting: string | null;
  story?: GoalStory;
  review?: GoalReviewReference[];
  reviewTruncated?: boolean;
  diagnostics?: GoalDiagnostics;
  planning?: GoalPlanning;
  /** Pull or merge requests the goal produced, as its coordinator last saw them. */
  prs?: GoalPr[];
  /** The goal's last merge-gate run for each PR, run by the coordinator's harness. */
  checks?: GoalCheck[];
  /** Main-host metadata; worker observations never overwrite it. */
  hostPrs?: GoalPr[];
  hostChecks?: GoalCheck[];
  /** Canonical refs captured only from trusted initialPrs at saved create. */
  initialHostPrRefs?: string[];
  hostPrFailures?: Array<{
    ref: string;
    event: string;
    eventId: string;
    at: number;
    attempts: number;
    reason: string;
  }>;
  /** Projection only: not a lifecycle transition or authority to execute. */
  observation?: { state: "current" | "unavailable"; at?: number; reason?: string };
};
export type DelegatedGoals = { version: 1; revision: number; entries: DelegatedGoalEntry[] };
export type DelegatedGoalAction =
  | "goals.create"
  | "goals.start"
  | "goals.pause"
  | "goals.resume"
  | "goals.edit"
  | "goals.limits"
  | "goals.clear"
  | "goals.complete"
  | "goals.add_task"
  | "goals.tasks"
  | "goals.answer"
  | "goals.reference"
  | "goals.pr"
  | GoalPlanningAction;
export type DelegatedGoalRequest = {
  action: DelegatedGoalAction;
  requestId: string;
  expectedGoalId: string | null;
  expectedEntryRevision?: number;
  expectedPolicyRevision?: number;
  expectedRegistryRevision?: number;
  objective?: string;
  repos?: string[];
  pr?: string;
  remove?: boolean;
  text?: string;
  tokenBudget?: number | null;
  /** Atomic checklist creation; IDs are allocated by the canonical registry. */
  initialTasks?: Array<
    | string
    | {
        text: string;
        status: "pending" | "in_progress" | "completed" | "blocked";
      }
  >;
  /** Freshly checked PR metadata prepared by the authenticated saved-goal service. */
  initialPrs?: { prs: GoalPr[]; checks: GoalCheck[] };
  reviewTitle?: string;
  reviewTarget?: string;
  reviewRole?: "source" | "deliverable";
  taskId?: string;
  waitsFor?: string[];
  blockerReason?: string;
  blockerEvidence?: string;
  blockerTaskId?: string;
  blockerId?: string;
  questionId?: string;
  questionRevision?: number;
  workerEpoch?: string;
  answer?: GoalQuestionReply["answer"];
  continuationLimits?: Partial<GoalContinuationLimits>;
  user_authorized?: boolean;
  summary?: string;
  /** Set only by the Work tab service: the user marks the goal complete as an
   * override, regardless of open tasks, blockers, questions or PRs. */
  userOverride?: boolean;
  /** Fresh merge-gate results for every recorded PR, run by the saved-goal service. */
  checkedPrs?: { prs: GoalPr[]; checks: GoalCheck[] };
  /** Explicit parent verification for existing tasks; never an implicit blanket completion. */
  taskEvidence?: Array<{ taskId: string; evidence: string }>;
  taskEdits?: Array<{ id?: string; text?: string; before_task_id?: string | null }>;
  removeTaskIds?: string[];
};
/** Child execution is deliberately injected: this registry never runs a parent goal. */
export type DelegatedGoalObservation = Partial<
  Pick<
    DelegatedGoalEntry,
    | "status"
    | "tasks"
    | "tokensUsed"
    | "automaticTurns"
    | "noProgressTurns"
    | "summary"
    | "waiting"
    | "story"
    | "diagnostics"
    | "review"
    | "prs"
    | "checks"
  > & { executionStopped?: boolean }
>;
type ReadonlyEntry = Readonly<DelegatedGoalEntry>;
export interface DelegatedGoalExecutor {
  /** Live preflight; object presence alone does not authorize executable tools. */
  executionAvailable?(entry?: ReadonlyEntry): boolean;
  executionUnavailableReason?(entry?: ReadonlyEntry): string | null;
  prepareStart?(entry: ReadonlyEntry): Promise<DelegatedGoalStartPreparation>;
  start(
    entry: ReadonlyEntry,
    preparation?: DelegatedGoalStartPreparation,
  ): Promise<DelegatedGoalChild>;
  prepareResume?(entry: ReadonlyEntry): Promise<DelegatedGoalResumePreparation | undefined>;
  resume(
    entry: ReadonlyEntry,
    preparation?: DelegatedGoalResumePreparation,
  ): Promise<DelegatedGoalChild>;
  pause(entry: ReadonlyEntry): Promise<void | DelegatedGoalObservation>;
  updateLimits?(entry: ReadonlyEntry): Promise<void>;
  observe?(entry: ReadonlyEntry): Promise<DelegatedGoalObservation | null>;
  answer?(
    entry: ReadonlyEntry,
    reply: GoalQuestionReply,
    requestId: string,
  ): Promise<DelegatedGoalObservation>;
  verifyStopped?(entry: ReadonlyEntry): Promise<void>;
  verifyLaunchAbsent?(entry: ReadonlyEntry): Promise<void>;
  verifyCleanup?(entry: ReadonlyEntry): Promise<void>;
  verifyCompletion?(entry: ReadonlyEntry): Promise<void | DelegatedGoalCompletionVerification>;
  registerPr?(entry: ReadonlyEntry, ref: string): Promise<{ pr: GoalPr; check: GoalCheck }>;
  requiredPrs?(entry: ReadonlyEntry): Promise<RequiredGoalPr[]>;
  reviewRoot?(entry: ReadonlyEntry): Promise<string>;
  registerReview?(
    entry: ReadonlyEntry,
    title: string,
    target: string,
    role: "source" | "deliverable",
  ): Promise<GoalReviewReference>;
}
export type DelegatedGoalIntent = {
  requestId: string;
  action: string;
  entryId: string;
  expectedEntryRevision: number;
  previousChild?: DelegatedGoalChild | null;
  writerEpoch?: string;
};

/** Runs a child effect behind the write-ahead journal. */
type EffectFence = <T>(call: () => Promise<T>) => Promise<T>;

const copy = <T>(value: T): T => structuredClone(value);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** Joins two failure reasons, leaving out the second when the first already says it. */
const joinReasons = (first: string, second: string) =>
  first.includes(second) ? first : `${first}\n${second}`;
const fingerprint = (r: DelegatedGoalRequest) => {
  const fields = Object.keys(r)
    .sort()
    .map((k) => [k, r[k as keyof typeof r]]);
  return JSON.stringify(fields);
};
export function validateDelegatedGoals(state: DelegatedGoals): void {
  const result = step(initialState(), { type: "validate-registry", registry: state });
  if (!result.ok) throw new Error(result.reason);
}

type IntentJournal = {
  initial?: DelegatedGoalIntent | DelegatedGoalIntent[] | null;
  save: (intents: DelegatedGoalIntent[] | null) => void;
};

/** Session-bound durable metadata. One serialized mutation lane, including child RPC.
 * Persistence must be atomic and must not write goal-state or parent message history.
 * Child failures leave metadata unchanged; callers must inspect uncertain child RPC
 * outcomes before retrying with a new request ID.
 */
export class DelegatedGoalRegistry {
  private state: DelegatedGoals;
  private machine: State = initialState();
  private decide(event: Event): void {
    const result = step(this.machine, event);
    if (!result.ok) throw new Error(result.reason);
    this.machine = result.state;
  }
  private transition(event: Event) {
    const result = step(this.machine, event);
    if (!result.ok) throw new Error(result.reason);
    this.machine = result.state;
    return result;
  }
  private lane: Promise<unknown> = Promise.resolve();
  private requests = new Map<string, { fingerprint: string; promise: Promise<DelegatedGoals> }>();
  private readonly runtimeEpoch = randomUUID();
  constructor(
    readonly sessionId: string,
    private executor: DelegatedGoalExecutor,
    private persist: (state: DelegatedGoals) => void,
    initial: DelegatedGoals = { version: 1, revision: 0, entries: [] },
    private journal: IntentJournal = { save() {} },
  ) {
    validateDelegatedGoals(initial);
    const now = Date.now();
    const normalization = Object.fromEntries(
      initial.entries.map((entry) => [entry.id, { id: randomUUID(), now }]),
    );
    this.state = this.transition({ type: "initialize", goals: initial, normalization }).goals!;
    const initialIntents = journal.initial;
    const intents = Array.isArray(initialIntents)
      ? initialIntents
      : initialIntents
        ? [initialIntents]
        : [];
    this.decide({ type: "restore", intents });
  }

  blockedReason(entryId?: string): string | null {
    const result = step(this.machine, { type: "pending-intent", entryId });
    const intent = result.ok ? result.intent : undefined;
    if (!intent) return null;
    const { action, entryId: affectedGoalId } = intent;
    const lines = [
      "The previous coordinator action needs recovery (reconciliation).",
      "Pi could not verify whether it finished, so this Goal is blocked to prevent duplicate work.",
    ];
    // Say why the coordinator's stop isn't proven, and how to get there.
    const reason = this.machine.observations[affectedGoalId]?.reason;
    if (reason) lines.push(`Its coordinator's stop isn't proven: ${reason}`);
    const entry = this.state.entries.find((candidate) => candidate.id === affectedGoalId);
    if ((action === "goals.start" || action === "goals.resume") && !entry?.child) {
      lines.push(
        "No coordinator attempt was recorded, so automatic repair is not safe.",
        "Keep this Goal's recovery records. Ask an operator to verify that no owned execution " +
          "remains before creating a new saved Goal from the same objective.",
        "Other Goals remain usable while this recovery entry stays blocked.",
      );
    }
    if (entry?.child?.backend === "pi-auto" && reason) {
      lines.push(
        "A pi-auto bootstrap can own resources before its session becomes ready; " +
          "the host worker exiting is not VM cleanup proof.",
        "Use the exact guarded backend cleanup action, then retry normal Pause. " +
          "Do not rewrite session headers, ownership or recovery records.",
        "If older code left an unrecoverable session identity, " +
          "keep this entry blocked as evidence. " +
          "Only after an operator verifies no owned helper, relay, volume, VM " +
          "or worktree remains is it safe to create a fresh Goal from the objective.",
        "Other Goals remain usable while this recovery entry stays blocked.",
      );
    }
    if (action === "goals.pause" && entry?.child && entry.child.backend !== "pi-auto") {
      lines.push(
        `Cancel the coordinator with subagent operation=cancel job_id=${entry.child.jobId},` +
          " then pause the goal again.",
      );
    }
    return lines.join("\n");
  }

  snapshot(): DelegatedGoals {
    return this.transition({ type: "snapshot", goals: this.state }).goals!;
  }

  refresh(): Promise<void> {
    const result = this.lane.then(() => this.observeActiveChildren());
    this.lane = result.catch(() => {});
    return result;
  }

  mutate(sessionId: string, request: DelegatedGoalRequest): Promise<DelegatedGoals> {
    const r = copy(request);
    const key = fingerprint(r);
    try {
      this.decide({
        type: "request",
        session: sessionId,
        expectedSession: this.sessionId,
        requestId: r.requestId,
        fingerprint: key,
      });
    } catch (error) {
      return Promise.reject(error);
    }
    const previous = this.requests.get(r.requestId);
    if (previous) {
      // A retried request ID replays the first result.
      return previous.promise.then(copy);
    }
    const promise = this.lane.then(() => this.apply(r));
    this.requests.set(r.requestId, { fingerprint: key, promise });
    this.lane = promise.catch(() => {});
    return promise.then(copy);
  }

  private commit(next: DelegatedGoals): void {
    this.decide({ type: "validate-registry", registry: next });
    this.persist(copy(next));
    this.state = next;
  }

  private async observeActiveChildren(): Promise<void> {
    if (!this.executor.observe) return;
    const candidates = this.transition({
      type: "observe-candidates",
      goals: this.state,
    }).candidates!;
    const next = copy(this.state);
    let changed = false;
    const reconciled: string[] = [];
    const retryable: string[] = [];
    for (const { entry: observedEntry, pause } of candidates) {
      const entry = next.entries.find((candidate) => candidate.id === observedEntry.id)!;
      let observed: DelegatedGoalObservation | null;
      try {
        observed = await this.executor.observe(copy(entry));
        if (!observed) throw new Error(this.unobservedReason(entry));
        if (pause) this.decide({ type: "pause-observation-admission", entry, observed });
      } catch (error) {
        if (pause) {
          if (await this.stopProven(entry, error)) {
            const settled = this.transition({
              type: "stopped-pause",
              entry,
              at: Date.now(),
            }).entry!;
            Object.assign(entry, settled);
            reconciled.push(entry.id);
            changed = true;
          }
        } else {
          this.markObservationUnavailable(entry.id, error);
        }
        continue;
      }
      const result = this.transition({
        type: "observed",
        entry,
        observed,
        registryRevision: next.revision,
        at: Date.now(),
        normalization: { id: randomUUID(), now: Date.now() },
        pause,
      });
      Object.assign(entry, result.entry!);
      changed ||= result.changed === true;
      if (result.reconcilePause) reconciled.push(entry.id);
      if (result.retryablePause) retryable.push(entry.id);
    }
    if (changed) {
      Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
      this.commit(next);
    }
    if (reconciled.length) this.releaseIntents(reconciled);
    this.decide({ type: "retryable-pauses", entryIds: retryable });
  }

  /** Why an observation returned nothing, as the executor last recorded it. */
  private unobservedReason(entry: DelegatedGoalEntry): string {
    const reason = this.executor.executionUnavailableReason?.(copy(entry));
    return reason || "Child observation unavailable";
  }

  /** Whether the exact owned child is proven stopped although it could not be observed.
   * Otherwise records both failures as the reason its stop isn't proven. */
  private async stopProven(entry: DelegatedGoalEntry, observeError: unknown): Promise<boolean> {
    if (!this.executor.verifyStopped) {
      this.markObservationUnavailable(entry.id, observeError);
      return false;
    }
    try {
      await this.executor.verifyStopped(copy(entry));
      return true;
    } catch (stopError) {
      const reason = joinReasons(errorText(observeError), errorText(stopError));
      this.markObservationUnavailable(entry.id, reason);
      return false;
    }
  }

  /** A pending pause whose child is proven stopped ends paused. */
  private markObservationUnavailable(entryId: string, error: unknown): void {
    const message = String(error instanceof Error ? error.message : error);
    this.decide({ type: "observation-unavailable", entryId, reason: message });
  }

  private releaseIntents(entryIds: string[]): void {
    let next = this.machine;
    for (const entryId of entryIds) {
      const result = step(next, { type: "release", entryId });
      if (!result.ok) throw new Error(result.reason);
      next = result.state;
    }
    this.journal.save(next.intents.length ? copy(next.intents.map((item) => item.intent)) : null);
    this.machine = next;
  }

  /** Executes the reconciliation action chosen by the reducer. */
  private async reconcileLaunchIntent(entryId: string): Promise<void> {
    const entry = this.state.entries.find((candidate) => candidate.id === entryId);
    const plan = this.transition({
      type: "launch-reconcile-plan",
      entry,
      runtimeEpoch: this.runtimeEpoch,
      canVerifyAbsent: !!this.executor.verifyLaunchAbsent,
      canObserve: !!this.executor.observe,
    }).launchPlan!;
    if (plan.type === "none") return;
    if (plan.type === "verify-absent") {
      try {
        await this.executor.verifyLaunchAbsent!(copy(entry!));
      } catch (error) {
        this.markObservationUnavailable(entryId, error);
        return;
      }
      this.clearLaunchIntent(entryId);
      return;
    }

    let observed: DelegatedGoalObservation | null;
    let unavailableReason: string | undefined;
    try {
      observed = await this.executor.observe!(copy(entry!));
      if (!observed) unavailableReason = this.unobservedReason(entry!);
    } catch (error) {
      observed = null;
      unavailableReason = String(error instanceof Error ? error.message : error);
    }
    const reduced = step(this.machine, {
      type: "launch-observed",
      entry: entry!,
      observed,
      unavailableReason,
    });
    if (!reduced.ok) throw new Error(reduced.reason);
    if (reduced.entry) {
      const next = copy(this.state);
      const current = next.entries.find((candidate) => candidate.id === entryId)!;
      Object.assign(current, reduced.entry);
      this.commit(next);
    }
    if (reduced.journalChanged) {
      this.journal.save(
        reduced.state.intents.length
          ? copy(reduced.state.intents.map((item) => item.intent))
          : null,
      );
    }
    this.machine = reduced.state;
  }

  private clearLaunchIntent(entryId: string): void {
    const result = step(this.machine, { type: "launch-absent", entryId });
    if (!result.ok) throw new Error(result.reason);
    if (result.journalChanged) {
      this.journal.save(
        result.state.intents.length ? copy(result.state.intents.map((item) => item.intent)) : null,
      );
    }
    this.machine = result.state;
  }

  private async apply(r: DelegatedGoalRequest): Promise<DelegatedGoals> {
    const plan = this.transition({ type: "request-reconcile-plan", request: r }).requestPlan!;
    if (plan.type === "reconcile-launch") await this.reconcileLaunchIntent(plan.entryId!);
    if (plan.type === "observe-pause") {
      await this.observeActiveChildren();
      const reconciled = this.transition({
        type: "pause-reconciled",
        request: r,
        entryId: plan.entryId!,
      });
      if (reconciled.noop) return this.snapshot();
    }
    const next = copy(this.state);
    const admission = step(this.machine, { type: "admit", request: r });
    if (!admission.ok)
      throw new Error(this.blockedReason(admission.intent?.entryId) ?? admission.reason);
    this.decide({ type: "validate-request", request: r });

    let performedEffect = false;
    let changed: DelegatedGoalEntry | null;
    if (r.action === "goals.create") {
      const taskCount = Array.isArray(r.initialTasks) ? r.initialTasks.length : 0;
      const ids = Array.from({ length: 2 + taskCount }, () => randomUUID());
      const created = this.transition({
        type: "create-entry",
        registry: next,
        request: r,
        facts: { ids, now: Date.now() },
      });
      Object.assign(next, created.registry!);
      changed = created.entry!;
    } else {
      changed = await this.changeEntry(next, r, () => {
        performedEffect = true;
      });
      if (!changed) return this.snapshot();
    }

    const event = this.transition({
      type: "record-entry-event",
      entry: changed,
      request: r,
      id: randomUUID(),
      now: Date.now(),
    });
    Object.assign(changed, event.entry!);
    Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
    const now = Date.now();
    Object.assign(
      next,
      this.transition({
        type: "normalize-registry",
        registry: next,
        normalization: Object.fromEntries(
          next.entries.map((entry) => [entry.id, { id: randomUUID(), now }]),
        ),
      }).registry!,
    );
    this.commit(next);
    if (performedEffect) {
      const committed = step(this.machine, {
        type: "effect",
        entryId: changed.id,
        phase: "committed",
      });
      if (!committed.ok) throw new Error(committed.reason);
      const released = step(committed.state, { type: "release", entryId: changed.id });
      if (!released.ok) throw new Error(released.reason);
      this.journal.save(
        released.state.intents.length
          ? copy(released.state.intents.map((item) => item.intent))
          : null,
      );
      this.machine = released.state;
    }
    return this.snapshot();
  }

  /** Applies `r` to its existing entry.
   * Returns null when the request was settled without a change to record. */
  private async changeEntry(
    next: DelegatedGoals,
    r: DelegatedGoalRequest,
    onEffect: () => void,
  ): Promise<DelegatedGoalEntry | null> {
    const entry = next.entries.find((e) => e.id === r.expectedGoalId)!;
    this.decide({ type: "revision", request: r, entry });
    let gate = this.transition({ type: "entry-gate", entry, request: r });
    if (gate.directive === "observe") {
      const observed = await this.executor.observe?.(copy(entry));
      gate = this.transition({
        type: "entry-gate",
        entry,
        request: r,
        observed,
        afterObservation: true,
      });
      if (gate.directive === "complete") {
        this.recordChildCompletion(next, entry, observed!);
        return null;
      }
    }
    if (gate.directive === "noop") return null;
    try {
      await this.applyEntryAction(entry, r, this.effectFence(r, entry, onEffect));
    } catch (error) {
      const failure = this.transition({
        type: "launch-failure-check",
        action: r.action,
        registry: next,
        entryId: entry.id,
        child: isDelegatedGoalLaunchFailure(error) ? error.child : undefined,
      });
      if (failure.persist) {
        Object.assign(next, failure.registry!);
        this.commit(next);
      }
      throw error;
    }
    Object.assign(entry, this.transition({ type: "entry-revised", entry, action: r.action }).entry);
    return entry;
  }

  private recordChildCompletion(
    next: DelegatedGoals,
    entry: DelegatedGoalEntry,
    observed: DelegatedGoalObservation,
  ): void {
    Object.assign(entry, this.transition({ type: "child-completed", entry, observed }).entry);
    Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
    this.commit(next);
  }

  /** Write-ahead fence: lost RPC receipts and persistence failures are uncertain.
   * The intent is journaled before the child call.
   * It is cleared only after the result is persisted. */
  private effectFence(
    r: DelegatedGoalRequest,
    entry: DelegatedGoalEntry,
    onEffect: () => void,
  ): EffectFence {
    return async <T>(call: () => Promise<T>): Promise<T> => {
      const launches = ["goals.start", "goals.resume"].includes(r.action);
      const available = launches ? this.executor.executionAvailable?.(copy(entry)) : undefined;
      const reason =
        available === false ? this.executor.executionUnavailableReason?.(copy(entry)) : undefined;
      const intent = this.transition({
        type: "effect-prepare",
        entry,
        request: r,
        runtimeEpoch: this.runtimeEpoch,
        available,
        reason,
      }).intent!;
      const prepared = step(this.machine, { type: "prepare", intent });
      if (!prepared.ok) throw new Error(prepared.reason);
      this.journal.save(copy(prepared.state.intents.map((item) => item.intent)));
      this.machine = prepared.state;
      this.decide({ type: "effect", entryId: intent.entryId, phase: "in_flight" });
      onEffect();
      try {
        return await call();
      } catch (error) {
        const outcome = step(this.machine, {
          type: "effect-outcome",
          entryId: intent.entryId,
          noEffect: isDelegatedGoalNoEffectError(error),
        });
        if (!outcome.ok) throw new Error(outcome.reason);
        if (outcome.journalChanged) {
          this.journal.save(
            outcome.state.intents.length
              ? copy(outcome.state.intents.map((item) => item.intent))
              : null,
          );
        }
        this.machine = outcome.state;
        throw error;
      }
    };
  }

  private applyEntryAction(
    entry: DelegatedGoalEntry,
    r: DelegatedGoalRequest,
    effect: EffectFence,
  ): Promise<void> | void {
    switch (r.action) {
      case "goals.start":
        return this.start(entry, effect, r.repos);
      case "goals.resume":
        return this.resume(entry, effect, r.repos);
      case "goals.pause":
        return this.pause(entry, effect);
      case "goals.answer":
        return this.answer(entry, r);
      case "goals.complete":
        return this.complete(entry, r);
      case "goals.clear":
        return this.clear(entry);
      case "goals.limits":
        return this.updateLimits(entry, r, effect);
      case "goals.edit":
      case "goals.dependencies":
      case "goals.blocker.add":
      case "goals.blocker.clear":
      case "goals.add_task":
      case "goals.tasks": {
        const generated =
          r.action === "goals.blocker.add" || r.action === "goals.add_task"
            ? 1
            : r.action === "goals.tasks" && Array.isArray(r.taskEdits)
              ? r.taskEdits.filter(
                  (edit) => edit && typeof edit === "object" && !Object.hasOwn(edit, "id"),
                ).length
              : 0;
        const result = this.transition({
          type: "apply-entry-action",
          entry,
          request: r,
          facts: { ids: Array.from({ length: generated }, () => randomUUID()), now: Date.now() },
        });
        Object.assign(entry, result.entry!);
        return;
      }
      case "goals.reference":
        return this.registerReference(entry, r);
      case "goals.pr":
        return this.registerHostPr(entry, r);
      default:
        throw new Error("Unknown delegated goal action");
    }
  }

  private persistPreparedOrigins(entry: DelegatedGoalEntry): void {
    const next = copy(this.state);
    const target = next.entries.find((item) => item.id === entry.id)!;
    target.repos = copy(entry.repos);
    if (entry.originBindings) target.originBindings = copy(entry.originBindings);
    else delete target.originBindings;
    this.commit(next);
  }

  private async start(
    entry: DelegatedGoalEntry,
    effect: EffectFence,
    repos?: string[],
  ): Promise<void> {
    this.decide({ type: "launch", action: "goals.start", entry });
    if (repos !== undefined) entry.repos = copy(repos);
    const hadOrigins = entry.originBindings !== undefined;
    const preparation = (await this.executor.prepareStart?.(copy(entry))) ?? { backend: "native" };
    if (preparation.backend === "pi-auto") {
      if ((entry.prs?.length ?? 0) > MAX_PI_AUTO_GOAL_PRS)
        throw new Error("Pi Auto Goal PR limit reached");
      validateGoalOriginBindings(preparation.originBindings ?? [], entry.repos);
      if (entry.originBindings) {
        if (
          preparation.originBindings!.some((binding, index) => {
            const origin = entry.originBindings![index];
            return (
              !origin ||
              binding.name !== origin.name ||
              binding.repository !== origin.repository ||
              binding.assigned_branch !== origin.assigned_branch ||
              binding.forgeRepository !== origin.forgeRepository
            );
          })
        )
          throw new Error("Pi Auto Goal repository branch or identity moved from its origin pin");
      } else {
        entry.originBindings = copy(preparation.originBindings!);
        this.persistPreparedOrigins(entry);
      }
    } else {
      if (entry.originBindings)
        throw new Error("Pinned Pi Auto Goal cannot switch to native execution");
      if ((entry.prs?.length ?? 0) > MAX_GOAL_PRS) throw new Error("Native Goal PR limit reached");
    }
    try {
      const child = await effect(() => this.executor.start(copy(entry), preparation));
      this.acceptLaunch(entry, child, "goals.start");
    } catch (error) {
      if (preparation.backend === "pi-auto" && !hadOrigins && isDelegatedGoalNoEffectError(error)) {
        delete entry.originBindings;
        this.persistPreparedOrigins(entry);
      }
      throw error;
    }
  }

  private async resume(
    entry: DelegatedGoalEntry,
    effect: EffectFence,
    repos?: string[],
  ): Promise<void> {
    this.decide({ type: "launch", action: "goals.resume", entry });
    if (repos !== undefined && JSON.stringify(repos) !== JSON.stringify(entry.repos ?? []))
      throw new Error("Repository scope is pinned to the retained child attempt");
    if (entry.child?.backend === "pi-auto" && !this.executor.prepareResume)
      throw new Error("Trusted Pi Auto continuation preparation is unavailable");
    const preparation = await this.executor.prepareResume?.(copy(entry));
    const child = await effect(() => this.executor.resume(copy(entry), preparation));
    this.acceptLaunch(entry, child, "goals.resume");
  }

  private acceptLaunch(
    entry: DelegatedGoalEntry,
    child: DelegatedGoalChild,
    action: "goals.start" | "goals.resume",
  ): void {
    const result = step(this.machine, { type: "launched", action, entry, child });
    if (!result.ok) throw new Error(result.reason);
    Object.assign(entry, result.entry);
  }

  private async pause(entry: DelegatedGoalEntry, effect: EffectFence): Promise<void> {
    this.decide({ type: "pause", entry });
    await effect(async () => {
      const result = await this.executor.pause(copy(entry));
      const observed = result ?? (await this.executor.observe?.(copy(entry)));
      Object.assign(entry, this.transition({ type: "pause-observed", entry, observed }).entry);
      // A child that stopped on its own (complete, blocked, ...) keeps that status.
      const reduced = step(this.machine, {
        type: "paused",
        entry,
        observedStatus: observed?.status,
      });
      if (!reduced.ok) throw new Error(reduced.reason);
      Object.assign(entry, reduced.entry);
    });
  }

  private async answer(entry: DelegatedGoalEntry, r: DelegatedGoalRequest): Promise<void> {
    const prepared = this.transition({
      type: "answer-prepare",
      entry,
      request: r,
      available: !!this.executor.answer,
    });
    // Answers resolve one epoch-bound waiter with an idempotent request ID;
    // they cannot create/resume a child. A cancelled-question race must not
    // poison the lifecycle journal. Lost receipts reconcile via observation.
    const observed = await this.executor.answer!(copy(entry), prepared.reply!, r.requestId);
    Object.assign(entry, this.transition({ type: "answer-receipt", entry, observed }).entry);
  }

  private async complete(entry: DelegatedGoalEntry, r: DelegatedGoalRequest): Promise<void> {
    const prepared = this.transition({
      type: "completion-prepare",
      entry,
      request: r,
      canVerify: !!this.executor.verifyStopped,
    });
    Object.assign(entry, prepared.entry);
    if (prepared.verify) await this.executor.verifyStopped!(copy(entry));
    if (entry.child?.backend === "pi-auto") {
      if (!this.executor.verifyCleanup)
        throw new Error("Pi Auto volume, artifact and helper teardown verification is unavailable");
      await this.executor.verifyCleanup(copy(entry));
      if (r.userOverride !== true) {
        if (!this.executor.verifyCompletion)
          throw new Error("Pi Auto host completion verification is unavailable");
        const verification = await this.executor.verifyCompletion(copy(entry));
        if (verification?.hostChecks) entry.hostChecks = copy(verification.hostChecks);
        if (verification?.hostPrs) entry.hostPrs = copy(verification.hostPrs);
      }
    } else if (r.userOverride !== true) {
      await this.executor.verifyCompletion?.(copy(entry));
    }
    Object.assign(
      entry,
      this.transition({
        type: "completion-commit",
        entry,
        request: r,
        now: Date.now(),
        storyIds: entry.tasks.map(() => randomUUID()),
      }).entry,
    );
  }

  private async clear(entry: DelegatedGoalEntry): Promise<void> {
    const prepared = this.transition({
      type: "clear-prepare",
      entry,
      canVerify: !!this.executor.verifyStopped,
    });
    if (prepared.verify) await this.executor.verifyStopped!(copy(entry));
    Object.assign(entry, this.transition({ type: "clear-commit", entry }).entry);
  }

  private async updateLimits(
    entry: DelegatedGoalEntry,
    r: DelegatedGoalRequest,
    effect: EffectFence,
  ): Promise<void> {
    const prepared = this.transition({
      type: "limits-prepare",
      entry,
      request: r,
      available: !!this.executor.updateLimits,
    });
    Object.assign(entry, prepared.entry);
    if (prepared.verify) await effect(() => this.executor.updateLimits!(copy(entry)));
  }

  private async registerHostPr(entry: DelegatedGoalEntry, r: DelegatedGoalRequest): Promise<void> {
    if (entry.status !== "paused" || entry.child?.backend !== "pi-auto")
      throw new Error("Host PR controls require a stopped pi-auto Goal");
    if (!this.executor.verifyStopped) throw new Error("Exact Goal stop proof is unavailable");
    if (typeof r.pr !== "string" || !r.pr.trim() || r.pr.length > 512)
      throw new Error("Saved pi-auto PR action requires a valid reference");
    if (r.remove !== undefined && typeof r.remove !== "boolean")
      throw new Error("Saved pi-auto PR remove flag must be boolean");
    await this.executor.verifyStopped(copy(entry));
    const ref = parsePrRef(r.pr).ref;
    const prs = entry.hostPrs ?? [];
    if (r.remove === true) {
      if (!prs.some((pr) => pr.ref === ref))
        throw new Error(`${ref} is not registered on this Goal`);
      if (!this.executor.requiredPrs) throw new Error("Applied repository coverage is unavailable");
      const remaining = prs.filter((pr) => pr.ref !== ref);
      assertHostPrCoverage(await this.executor.requiredPrs(copy(entry)), remaining);
      entry.hostPrs = remaining;
      const parsed = parsePrRef(ref);
      const command = `forge-pr -R ${parsed.repo} check ${parsed.number} --ci-green`;
      entry.hostChecks = (entry.hostChecks ?? []).filter((check) => check.command !== command);
      entry.hostPrFailures = (entry.hostPrFailures ?? []).filter((failure) => failure.ref !== ref);
      return;
    }
    if (!this.executor.registerPr) throw new Error("Host PR registration verifier is unavailable");
    const result = await this.executor.registerPr(copy(entry), ref);
    if (prs.length >= MAX_PI_AUTO_GOAL_PRS && !prs.some((pr) => pr.ref === result.pr.ref))
      throw new Error(`A saved Goal can register at most ${MAX_PI_AUTO_GOAL_PRS} host PRs`);
    entry.hostPrs = prs.some((pr) => pr.ref === result.pr.ref)
      ? prs.map((pr) => (pr.ref === result.pr.ref ? copy(result.pr) : pr))
      : [...prs, copy(result.pr)];
    entry.hostChecks = [
      ...(entry.hostChecks ?? []).filter((check) => check.command !== result.check.command),
      copy(result.check),
    ];
  }

  recordHostPrFailure(
    ref: string,
    event: string,
    reason: string,
    attempts: number,
    eventId: string,
  ): Promise<DelegatedGoals> {
    const result = this.lane.then(() => {
      const next = copy(this.state);
      let changed = false;
      for (const entry of next.entries) {
        if (entry.child?.backend !== "pi-auto" || !entry.hostPrs?.some((pr) => pr.ref === ref))
          continue;
        entry.hostPrFailures = [
          ...(entry.hostPrFailures ?? []).filter((failure) => failure.ref !== ref),
          {
            ref,
            event: event.slice(0, 64),
            eventId: eventId.slice(0, 256),
            at: Date.now(),
            attempts: Math.max(1, Math.min(20, attempts)),
            reason: reason.slice(0, 1000),
          },
        ].slice(-MAX_PI_AUTO_GOAL_PRS);
        changed = true;
      }
      if (changed) {
        next.revision++;
        this.commit(next);
      }
      return this.snapshot();
    });
    this.lane = result.catch(() => {});
    return result;
  }

  recordHostPr(ref: string, pr: GoalPr, check: GoalCheck): Promise<DelegatedGoals> {
    const result = this.lane.then(() => {
      const next = copy(this.state);
      let changed = false;
      for (const entry of next.entries) {
        if (entry.child?.backend !== "pi-auto" || !entry.hostPrs?.some((pr) => pr.ref === ref))
          continue;
        entry.hostPrs = entry.hostPrs.map((item) => (item.ref === ref ? copy(pr) : item));
        entry.hostChecks = [
          ...(entry.hostChecks ?? []).filter((item) => item.command !== check.command),
          copy(check),
        ];
        entry.hostPrFailures = (entry.hostPrFailures ?? []).filter((item) => item.ref !== ref);
        changed = true;
      }
      if (changed) {
        next.revision++;
        this.commit(next);
      }
      return this.snapshot();
    });
    this.lane = result.catch(() => {});
    return result;
  }

  private async registerReference(
    entry: DelegatedGoalEntry,
    r: DelegatedGoalRequest,
  ): Promise<void> {
    this.transition({
      type: "reference-prepare",
      entry,
      available: !!this.executor.registerReview,
    });
    const ref = await this.executor.registerReview!(
      copy(entry),
      r.reviewTitle!,
      r.reviewTarget!,
      r.reviewRole!,
    );
    Object.assign(
      entry,
      this.transition({ type: "reference-receipt", entry, reference: ref }).entry,
    );
  }
}
