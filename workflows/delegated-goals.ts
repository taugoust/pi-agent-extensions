import { createHash, randomUUID } from "node:crypto";
import { initialState, step, type State, type Event } from "./delegated-goal-machine.ts";
import {
  MAX_GOAL_PRS,
  MAX_PI_AUTO_GOAL_PRS,
  parsePrRef,
  type GoalCheck,
  type GoalPr,
} from "./goal/prs.ts";
import { assertHostPrCoverage } from "./goal/host-publication-gate.ts";
import { humanForgetReceiptDigest, validHumanForgetReceipt } from "./goal-recovery-receipts.ts";
import { validateGoalOriginBindings } from "./delegated-goal-transitions.ts";
import type { GoalStatus } from "../shared/goal-model.ts";
import type { GoalStory, GoalQuestionReply } from "./goal-story.ts";
import type { GoalPlanning, GoalPlanningAction } from "./goal-planning.ts";
import type { GoalDiagnostics } from "./goal-diagnostics.ts";
import type { GoalReviewReference } from "./goal-review.ts";
import type { GoalContinuationLimits } from "../shared/delegated-goal-policy.ts";
export { DEDICATED_GOAL_LIMITS } from "../shared/delegated-goal-policy.ts";
import { isDelegatedGoalNoEffectError } from "../shared/delegated-goal-errors.ts";
import {
  consumeHumanForgetAuthorization,
  type HumanForgetBinding,
  type HumanForgetReport,
} from "./human-goal-forget.ts";

export type DelegatedGoalStatus = GoalStatus;
export type DelegatedGoalStopProof = {
  sessionId: string;
  entryId: string;
  taskId: string;
  childId: string;
  jobId: string;
  attempt: number;
  workerEpoch: string;
  paneId: string;
  stoppedAt: string;
};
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
    priorResourceRecordPath: string;
    priorManifestPath: string;
  };
};
export type RequiredGoalPr = { forgeRepository: string; branch: string; headSha: string };
export type DelegatedGoalCompletionVerification = {
  requiresPrs?: boolean;
  requiredPrs?: RequiredGoalPr[];
  hostChecks?: GoalCheck[];
  hostPrs?: GoalPr[];
};
/** Read-only host/Go diagnostics. Never persisted or used as lifecycle evidence. */
export type PiAutoGoalView = {
  draftId: string | null;
  checkedAt: number | null;
  vm: Array<{
    kind: "vm_launch" | "vm_identity" | "vm_boot";
    key: string;
    status: "present" | "gone" | "unknown";
  }>;
  summary: string;
};
export type DelegatedGoalEntry = {
  id: string;
  revision: number;
  policyRevision?: number;
  text: string;
  repos?: string[];
  /** Original lifetime pins, independent of each subsequent Draft's baseline. */
  originBindings?: GoalOriginBinding[];
  /** Host-owned denial budget carried across Pi Auto Drafts. */
  denialBudget?: { total: number; consecutive: number; stopped: boolean };
  brief?: string;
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
  /** Transient display projection from the exact retained host attempt, never the child RPC. */
  piAuto?: PiAutoGoalView;
  /** Authenticated process-stop provenance used to pause a Goal without its dead child RPC. */
  stopProof?: DelegatedGoalStopProof;
};
export type ClearRecoveryReceipt = {
  clearRequestId: string;
  clearRequestFingerprint: string;
  clearRequest: DelegatedGoalRequest;
  intent: DelegatedGoalIntent;
  entryId: string;
  entryRevision: number;
  clearedRevision: number;
  child: DelegatedGoalChild | null;
};
export type HumanForgetCommitReceipt = {
  owner: string;
  entryId: string;
  expectedRevision: number;
  child: DelegatedGoalChild | null;
  pendingIntent: DelegatedGoalIntent | null;
  entryDigest: string;
  removedRegistryRevision: number;
  receiptDigest: string;
};
export type DelegatedGoals = {
  version: 1;
  revision: number;
  entries: DelegatedGoalEntry[];
  /** Internal crash-recovery receipts. Omitted from public snapshots. */
  clearRecoveryReceipts?: ClearRecoveryReceipt[];
  humanForgetReceipts?: HumanForgetCommitReceipt[];
};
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
  brief?: string;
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
export type DelegatedGoalClearVerification = Readonly<{
  entry: ReadonlyEntry;
  child: Readonly<DelegatedGoalChild>;
  intent: Readonly<DelegatedGoalIntent>;
  entryRevision: number;
}>;
function savedGoalContractUpdate(previous: DelegatedGoalEntry, next: DelegatedGoalEntry) {
  const oldTasks = new Map(previous.tasks.map((task) => [task.id, task]));
  const newTasks = new Map(next.tasks.map((task) => [task.id, task]));
  const added = next.tasks.filter((task) => !oldTasks.has(task.id));
  const changed = next.tasks.filter(
    (task) => oldTasks.has(task.id) && oldTasks.get(task.id)!.text !== task.text,
  );
  const removed = previous.tasks.filter((task) => !newTasks.has(task.id));
  const sections: string[] = [];
  if (added.length)
    sections.push(
      "Heads up, the following tasks have been added to your goal:\n" +
        added.map((task) => `- ${task.text}`).join("\n"),
    );
  if (changed.length)
    sections.push(
      "Heads up, the following tasks have changed in your goal:\n" +
        changed.map((task) => `- ${oldTasks.get(task.id)!.text} → ${task.text}`).join("\n"),
    );
  if (removed.length)
    sections.push(
      "Heads up, the following tasks have been removed from your goal:\n" +
        removed.map((task) => `- ${task.text}`).join("\n"),
    );
  if (previous.text !== next.text) sections.push(`The goal objective changed to: ${next.text}`);
  if (previous.brief !== next.brief)
    sections.push(`The goal brief changed to: ${next.brief ?? "(cleared)"}`);
  return sections.join("\n\n");
}

export interface DelegatedGoalExecutor {
  /** Live preflight; object presence alone does not authorize executable tools. */
  executionAvailable?(entry?: ReadonlyEntry): boolean;
  executionUnavailableReason?(entry?: ReadonlyEntry): string | null;
  preflight?(entry: ReadonlyEntry, action: "goals.start" | "goals.resume"): Promise<void>;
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
  /** Runs the Goal in the attempt Start or Resume returned, once the registry saved it. A restore
   * repeats that for a saved active Goal whose attempt may not have started or resumed it yet. */
  activate?(entry: ReadonlyEntry, how: "start" | "resume" | "restore"): void;
  pause(entry: ReadonlyEntry): Promise<void | DelegatedGoalObservation>;
  updateLimits?(entry: ReadonlyEntry): Promise<void>;
  steer?(entry: ReadonlyEntry, message: string): Promise<void>;
  observe?(entry: ReadonlyEntry): Promise<DelegatedGoalObservation | null>;
  /** Read-only diagnostics, including inactive attempts. No stop or recovery effects. */
  piAutoGoalView?(entry: ReadonlyEntry): Promise<PiAutoGoalView>;
  answer?(
    entry: ReadonlyEntry,
    reply: GoalQuestionReply,
    requestId: string,
  ): Promise<DelegatedGoalObservation>;
  verifyStopped?(entry: ReadonlyEntry): Promise<void>;
  /** The newest coordinator attempt assigned to this Goal, linked or not. Null when none. */
  findLaunch?(entry: ReadonlyEntry): Promise<DelegatedGoalChild | null>;
  /** Clear-only proof for an exact unresolved initial pi-auto Start. */
  verifyClearable?(context: DelegatedGoalClearVerification): Promise<void>;
  /** Read-only eligibility after automatic recovery refuses. This is not cleanup proof. */
  verifyLegacyForget?(
    entry: ReadonlyEntry,
    pendingIntent: Readonly<DelegatedGoalIntent> | null,
  ): Promise<void>;
  /** Read-only resource report for the human UI. Never authorizes cleanup or Forget. */
  humanForgetReport?(entry: ReadonlyEntry): Promise<HumanForgetReport>;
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
const freezeDeep = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freezeDeep(child);
  }
  return value;
};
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
  save: (intents: DelegatedGoalIntent[] | null) => unknown;
};

/** A host PR registration was checked against an older Goal revision. Nothing was changed. */
export class DelegatedGoalRevisionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DelegatedGoalRevisionError";
  }
}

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
    if (!result.ok) {
      if (event.type === "revision") throw new DelegatedGoalRevisionError(result.reason);
      throw new Error(result.reason);
    }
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
  /** Presentation only. Pending intents and the serialized lane still govern admission. */
  private activeRequestId: string | undefined;
  private readonly activeIntents = new Set<string>();
  private readonly runtimeEpoch = randomUUID();
  private readonly piAutoViews = new Map<string, { child: string; view: PiAutoGoalView }>();
  private readonly legacyForgetPreviews = new Map<string, string>();
  constructor(
    readonly sessionId: string,
    private executor: DelegatedGoalExecutor,
    private persist: (state: DelegatedGoals, request?: DelegatedGoalRequest) => unknown,
    initial: DelegatedGoals = { version: 1, revision: 0, entries: [] },
    private journal: IntentJournal = { save() {} },
    private reload?: () => DelegatedGoals | Promise<DelegatedGoals>,
    private admit: () => void = () => {},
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
    const liveIntent = this.machine.intents.find((item) => item.intent === intent);
    if (
      liveIntent?.phase === "in_flight" &&
      this.activeIntents.has(intent.entryId) &&
      intent.writerEpoch === this.runtimeEpoch &&
      intent.requestId === this.activeRequestId &&
      ["goals.start", "goals.resume"].includes(intent.action)
    )
      return null;
    if (intent.writerEpoch === this.runtimeEpoch && intent.requestId === this.activeRequestId)
      return (
        "A coordinator action is in progress. " + "Wait for it to finish before changing this Goal."
      );
    const { action, entryId: affectedGoalId } = intent;
    const reason = this.machine.observations[affectedGoalId]?.reason?.replace(/\.$/, "");
    const child = this.state.entries.find((candidate) => candidate.id === affectedGoalId)?.child;
    // Every notice names what Pi waits for and what settles it.
    if (!child) {
      if (["goals.start", "goals.resume"].includes(action))
        return (
          "This Goal is blocked so its last start does not run twice. " +
          (reason ? `${reason}.` : "Pi checks for a leftover coordinator when it restarts.")
        );
      return "Pi is settling the last change to this Goal. It finishes on the next refresh.";
    }
    const lines = [
      child.backend === "pi-auto"
        ? "Pi could not tell whether this Goal's Pi Auto coordinator stopped."
        : `Pi could not tell whether coordinator job ${child.jobId} stopped.`,
    ];
    if (reason) lines.push(`${reason}.`);
    if (child.backend === "pi-auto") {
      lines.push(
        "A Pi Auto Goal can keep VM resources after its host worker exits.",
        "Repair or discard the Goal's Draft, then Pause it again.",
        "If cleanup cannot find the session, leave this Goal blocked and report it.",
        "Create a new Goal from the objective only after an operator checked that no VM, " +
          "volume or worktree from it is left.",
        "Other Goals still work.",
      );
    } else {
      lines.push(
        `Cancel it with subagent operation=cancel job_id=${child.jobId}.`,
        "Pi settles this Goal once the coordinator stops.",
      );
    }
    return lines.join("\n");
  }

  snapshot(): DelegatedGoals {
    const snapshot = this.transition({ type: "snapshot", goals: this.state }).goals!;
    for (const entry of snapshot.entries) {
      delete entry.piAuto;
      if (entry.child?.backend !== "pi-auto") continue;
      const cached = this.piAutoViews.get(entry.id);
      entry.piAuto = copy(
        cached?.child === JSON.stringify(entry.child)
          ? cached.view
          : { draftId: null, checkedAt: null, vm: [], summary: "VM resource state is unknown." },
      );
    }
    return snapshot;
  }

  reconcileVerifiedStoppedChild(
    sessionId: string,
    identity: Pick<DelegatedGoalChild, "taskId" | "childId" | "jobId" | "attempt"> & {
      entryId: string;
    },
    proof: DelegatedGoalStopProof,
  ): Promise<DelegatedGoals> {
    if (sessionId !== this.sessionId)
      return Promise.reject(new Error("Stale delegated goal session"));
    return this.enqueue(async () => {
      const entry = this.state.entries.find((candidate) => candidate.id === identity.entryId);
      if (
        !entry ||
        entry.id !== proof.entryId ||
        entry.child?.taskId !== identity.taskId ||
        entry.child?.childId !== identity.childId ||
        entry.child?.jobId !== identity.jobId ||
        entry.child?.attempt !== identity.attempt ||
        proof.sessionId !== this.sessionId ||
        proof.entryId !== identity.entryId ||
        proof.taskId !== identity.taskId ||
        proof.childId !== identity.childId ||
        proof.jobId !== identity.jobId ||
        proof.attempt !== identity.attempt
      )
        throw new Error("Verified Goal stop identity does not match the saved coordinator");
      const previousProof = entry.stopProof;
      if (
        entry.status === "paused" &&
        previousProof &&
        [
          "sessionId",
          "entryId",
          "taskId",
          "childId",
          "jobId",
          "attempt",
          "workerEpoch",
          "paneId",
        ].every(
          (key) =>
            previousProof[key as keyof DelegatedGoalStopProof] ===
            proof[key as keyof DelegatedGoalStopProof],
        )
      ) {
        await this.releaseIntents([entry.id]);
        return this.snapshot();
      }
      const reduced = step(this.machine, { type: "stopped-pause", entry, proof, at: Date.now() });
      if (!reduced.ok || !reduced.entry) throw new Error(reduced.reason ?? "Goal stop refused");
      const next = copy(this.state);
      Object.assign(next.entries.find((candidate) => candidate.id === entry.id)!, reduced.entry);
      Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
      await this.commit(next);
      this.machine = reduced.state;
      await this.releaseIntents([entry.id]);
      return this.snapshot();
    });
  }

  private async reloadCatalog(): Promise<void> {
    if (!this.reload) return;
    const state = await this.reload();
    this.admit();
    validateDelegatedGoals(state);
    for (const entry of state.entries) delete entry.piAuto;
    this.state = state;
  }

  validateLaunch(request: DelegatedGoalRequest): Promise<void> {
    return this.enqueue(async () => {
      await this.reloadCatalog();
      await this.reconcileLaunchIntent(request.expectedGoalId!);
      const entry = this.state.entries.find((candidate) => candidate.id === request.expectedGoalId);
      if (!entry) throw new Error("Saved Goal not found");
      this.decide({ type: "validate-request", request });
      this.decide({
        type: "launch",
        action: request.action as "goals.start" | "goals.resume",
        entry,
      });
    });
  }

  refresh(): Promise<void> {
    return this.enqueue(async () => {
      await this.reloadCatalog();
      await this.finishCommittedHumanForgetReceipts();
      return this.settleUncertainIntents().then(() => this.observeActiveChildren());
    });
  }

  /** Inspect only the requested Goal. Never scan history or occupy the mutation lane. */
  async refreshPiAutoGoalView(entryId: string): Promise<void> {
    this.piAutoViews.delete(entryId);
    const entry = this.state.entries.find((candidate) => candidate.id === entryId);
    if (entry?.child?.backend !== "pi-auto") return;
    const child = JSON.stringify(entry.child);
    try {
      const view = await this.executor.piAutoGoalView?.(copy(entry));
      const current = this.state.entries.find((candidate) => candidate.id === entryId);
      if (view && current && JSON.stringify(current.child) === child)
        this.piAutoViews.set(entryId, { child, view: copy(view) });
    } catch {
      // Refused or unavailable exact bindings remain explicitly unknown.
    }
  }

  private enqueue<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.lane.then(() => {
      this.admit();
      return operation();
    });
    this.lane = result.catch(() => {});
    return result;
  }

  private forgetIntentMatchesSnapshot(
    entry: DelegatedGoalEntry,
    intent: DelegatedGoalIntent | null,
  ): boolean {
    return !intent || intent.entryId === entry.id;
  }

  /** Read-only preview for the owning human UI. No model request or resource action uses it. */
  previewLegacyForget(owner: string, entryId: string): Promise<HumanForgetBinding> {
    if (owner !== this.sessionId) return Promise.reject(new Error("Stale legacy Forget owner"));
    return this.enqueue(async () => {
      const entry = this.state.entries.find((candidate) => candidate.id === entryId);
      if (!entry) throw new Error("Legacy Goal is unavailable");
      if (entry.status === "active") throw new Error("Cannot forget a current active Goal");
      if (!this.executor.verifyLegacyForget)
        throw new Error("Legacy Goal forget eligibility is unavailable");
      const pendingIntent = this.transition({ type: "pending-intent", entryId }).intent ?? null;
      if (!this.forgetIntentMatchesSnapshot(entry, pendingIntent))
        throw new Error("Goal intent does not match the Forget snapshot");
      const exactEntry = copy(entry);
      await this.executor.verifyLegacyForget(
        freezeDeep(exactEntry),
        freezeDeep(copy(pendingIntent)),
      );
      const currentEntry = this.state.entries.find((candidate) => candidate.id === entryId);
      const currentIntent = this.transition({ type: "pending-intent", entryId }).intent ?? null;
      if (
        !currentEntry ||
        JSON.stringify(currentEntry) !== JSON.stringify(exactEntry) ||
        JSON.stringify(currentIntent) !== JSON.stringify(pendingIntent)
      )
        throw new Error("Legacy Goal changed during forget preview");
      const binding: HumanForgetBinding = {
        owner,
        entryId,
        expectedRevision: entry.revision,
        child: copy(entry.child),
        pendingIntent: copy(pendingIntent),
      };
      this.legacyForgetPreviews.set(
        this.legacyForgetKey(entryId),
        JSON.stringify({ entry: exactEntry, pendingIntent }),
      );
      return freezeDeep(binding);
    });
  }

  /** Consumes only a grant minted by the owning human UI. Never stops or cleans resources. */
  forgetLegacyHuman(
    owner: string,
    entryId: string,
    expectedRevision: number,
    authorization: unknown,
  ): Promise<DelegatedGoals> {
    if (owner !== this.sessionId) return Promise.reject(new Error("Stale legacy Forget owner"));
    return this.enqueue(async () => {
      const prior = (this.state.humanForgetReceipts ?? []).find(
        (receipt) =>
          receipt.owner === owner &&
          receipt.entryId === entryId &&
          receipt.expectedRevision === expectedRevision,
      );
      if (prior && !this.state.entries.some((entry) => entry.id === entryId))
        throw new Error("Legacy Goal forget authorization was already used");

      const entry = this.state.entries.find((candidate) => candidate.id === entryId);
      if (!entry || entry.revision !== expectedRevision)
        throw new Error("Legacy Goal identity or revision changed");
      if (entry.status === "active") throw new Error("Cannot forget a current active Goal");
      if (!this.executor.verifyLegacyForget)
        throw new Error("Legacy Goal forget eligibility is unavailable");
      const pendingIntent = this.transition({ type: "pending-intent", entryId }).intent ?? null;
      if (!this.forgetIntentMatchesSnapshot(entry, pendingIntent))
        throw new Error("Goal intent does not match the Forget snapshot");
      const exactEntry = copy(entry);
      const previewKey = this.legacyForgetKey(entryId);
      const preview = this.legacyForgetPreviews.get(previewKey);
      if (preview !== JSON.stringify({ entry: exactEntry, pendingIntent }))
        throw new Error("Legacy Goal forget preview is stale");
      await this.executor.verifyLegacyForget(
        freezeDeep(exactEntry),
        freezeDeep(copy(pendingIntent)),
      );
      const currentEntry = this.state.entries.find((candidate) => candidate.id === entryId);
      const currentIntent = this.transition({ type: "pending-intent", entryId }).intent ?? null;
      if (
        !currentEntry ||
        JSON.stringify(currentEntry) !== JSON.stringify(exactEntry) ||
        JSON.stringify(currentIntent) !== JSON.stringify(pendingIntent)
      )
        throw new Error("Legacy Goal changed before forget commit");
      const binding: HumanForgetBinding = {
        owner,
        entryId,
        expectedRevision,
        child: copy(entry.child),
        pendingIntent: copy(pendingIntent),
      };
      consumeHumanForgetAuthorization(authorization, binding);
      this.legacyForgetPreviews.delete(previewKey);

      const next = copy(this.state);
      next.entries = next.entries.filter((candidate) => candidate.id !== entryId);
      next.revision++;
      const receiptBase = {
        owner,
        entryId,
        expectedRevision,
        child: copy(entry.child),
        pendingIntent: copy(pendingIntent),
        entryDigest: createHash("sha256").update(JSON.stringify(exactEntry)).digest("hex"),
        removedRegistryRevision: next.revision,
      };
      const receipt: HumanForgetCommitReceipt = {
        ...receiptBase,
        receiptDigest: humanForgetReceiptDigest(receiptBase),
      };
      next.humanForgetReceipts = [...(next.humanForgetReceipts ?? []), receipt];
      await this.commit(next);
      await this.retireHumanForgetIntent(receipt);
      return this.snapshot();
    });
  }

  private legacyForgetKey(entryId: string): string {
    return entryId;
  }

  private async retireHumanForgetIntent(receipt: HumanForgetCommitReceipt): Promise<void> {
    const intent = receipt.pendingIntent;
    if (!intent) return;
    const pending = this.transition({ type: "pending-intent", entryId: receipt.entryId }).intent;
    if (!pending || JSON.stringify(pending) !== JSON.stringify(intent)) return;
    const result = step(this.machine, { type: "release-exact", intent });
    if (!result.ok) throw new Error(result.reason);
    await this.journal.save(
      result.state.intents.length ? copy(result.state.intents.map((item) => item.intent)) : null,
    );
    this.machine = result.state;
  }

  private validHumanForgetReceipt(receipt: HumanForgetCommitReceipt): boolean {
    return validHumanForgetReceipt(receipt, this.sessionId, this.state.revision);
  }

  private async finishCommittedHumanForgetReceipts(): Promise<void> {
    for (const receipt of this.state.humanForgetReceipts ?? []) {
      if (
        !this.validHumanForgetReceipt(receipt) ||
        this.state.entries.some((entry) => entry.id === receipt.entryId)
      )
        continue;
      await this.retireHumanForgetIntent(receipt);
    }
  }

  mutate(sessionId: string, request: DelegatedGoalRequest): Promise<DelegatedGoals> {
    const r = copy(request);
    const key = fingerprint(r);
    const admission = step(
      {
        ...this.machine,
        requests: Object.fromEntries(
          [...this.requests].map(([id, request]) => [id, request.fingerprint]),
        ),
      },
      {
        type: "request",
        session: sessionId,
        expectedSession: this.sessionId,
        requestId: r.requestId,
        fingerprint: key,
      },
    );
    if (!admission.ok) return Promise.reject(new Error(admission.reason));
    const previous = this.requests.get(r.requestId);
    if (previous) {
      // A retried request ID replays the first result.
      return previous.promise.then(copy);
    }
    const promise = this.enqueue(async () => {
      this.activeRequestId = r.requestId;
      try {
        return await this.apply(r);
      } finally {
        this.activeRequestId = undefined;
      }
    });
    this.requests.set(r.requestId, { fingerprint: key, promise });
    return promise.then(copy);
  }

  private async commit(next: DelegatedGoals, request?: DelegatedGoalRequest): Promise<void> {
    this.decide({ type: "validate-registry", registry: next });
    await this.persist(copy(next), request);
    this.state = next;
    this.admit();
  }

  private async observeActiveChildren(only?: string): Promise<void> {
    if (!this.executor.observe) return;
    const candidates = this.transition({
      type: "observe-candidates",
      goals: this.state,
    }).candidates!.filter(({ entry }) => only === undefined || entry.id === only);
    const next = copy(this.state);
    let changed = false;
    const reconciled: string[] = [];
    const retryable: string[] = [];
    for (const { entry: observedEntry, pause } of candidates) {
      const entry = next.entries.find((candidate) => candidate.id === observedEntry.id)!;
      if (entry.status === "active" && !pause) this.executor.activate?.(copy(entry), "restore");
      let observed: DelegatedGoalObservation | null;
      try {
        observed = await this.executor.observe(copy(entry));
        this.admit();
        if (!observed) throw new Error(this.unobservedReason(entry));
        if (pause) this.decide({ type: "pause-observation-admission", entry, observed });
      } catch (error) {
        this.admit();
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
      await this.commit(next);
    }
    if (reconciled.length) await this.releaseIntents(reconciled);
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
      this.admit();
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

  private async releaseIntents(entryIds: string[]): Promise<void> {
    let next = this.machine;
    for (const entryId of entryIds) {
      const result = step(next, { type: "release", entryId });
      if (!result.ok) throw new Error(result.reason);
      next = result.state;
    }
    await this.journal.save(
      next.intents.length ? copy(next.intents.map((item) => item.intent)) : null,
    );
    this.machine = next;
  }

  /** Executes the reconciliation action chosen by the reducer. */
  private async reconcileLaunchIntent(entryId: string): Promise<void> {
    const entry = this.state.entries.find((candidate) => candidate.id === entryId);
    const plan = this.transition({
      type: "launch-reconcile-plan",
      entry,
      runtimeEpoch: this.runtimeEpoch,
      canFind: !!this.executor.findLaunch,
      canObserve: !!this.executor.observe,
    }).launchPlan!;
    if (plan.type === "none") return;
    if (plan.type === "find") return this.linkFoundLaunch(entry!);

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
      await this.commit(next);
    }
    if (reduced.journalChanged) {
      await this.journal.save(
        reduced.state.intents.length
          ? copy(reduced.state.intents.map((item) => item.intent))
          : null,
      );
    }
    this.machine = reduced.state;
  }

  /** A Start or Resume whose outcome is unknown ends with the coordinator it left linked, or
   * released when none is left. The linked Goal is active until its observation says otherwise,
   * so Pause, Resume and Clear act on it as on any other Goal. */
  private async linkFoundLaunch(entry: DelegatedGoalEntry): Promise<void> {
    let found: DelegatedGoalChild | null;
    try {
      found = await this.executor.findLaunch!(copy(entry));
    } catch (error) {
      this.markObservationUnavailable(entry.id, error);
      return;
    }
    // A finished or cleared Goal has no work left to run twice.
    if (!found || ["complete", "cleared"].includes(entry.status))
      return await this.clearLaunchIntent(entry.id);
    const action = this.transition({ type: "pending-intent", entryId: entry.id }).intent!.action;
    const linked = step(this.machine, {
      type: "launched",
      action: action as "goals.start" | "goals.resume",
      entry,
      child: found,
    });
    // Pi Auto keeps VM resources the managed inventory cannot see, so it is not adopted.
    if (!linked.ok || found.backend === "pi-auto" || entry.originBindings !== undefined) {
      const why = linked.ok ? "It is a Pi Auto attempt" : linked.reason;
      this.markObservationUnavailable(
        entry.id,
        `Pi found coordinator job ${found.jobId} but cannot link it. ${why}`,
      );
      return;
    }
    const next = copy(this.state);
    const current = next.entries.find((candidate) => candidate.id === entry.id)!;
    Object.assign(current, linked.entry);
    Object.assign(
      current,
      this.transition({ type: "entry-revised", entry: current, action }).entry,
    );
    Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
    await this.commit(next);
    await this.clearLaunchIntent(entry.id);
    await this.observeActiveChildren(entry.id);
  }

  /** Settles every uncertain intent whose Goal has no coordinator that could still act on it. */
  private async settleUncertainIntents(): Promise<void> {
    for (const { intent } of [...this.machine.intents]) {
      const entry = this.state.entries.find((candidate) => candidate.id === intent.entryId);
      // Pi Auto Drafts and VM resources stay on their own manual recovery path.
      if (!entry || entry.originBindings !== undefined || entry.child?.backend === "pi-auto")
        continue;
      if (["goals.start", "goals.resume"].includes(intent.action)) {
        await this.reconcileLaunchIntent(entry.id);
        continue;
      }
      // A pending Pause settles from its coordinator's observation after this.
      if (intent.action === "goals.pause" && entry.child) continue;
      if (entry.child && !(await this.stopProven(entry, "Its coordinator may still apply it")))
        continue;
      await this.releaseIntents([entry.id]);
    }
  }

  private async clearLaunchIntent(entryId: string): Promise<void> {
    const result = step(this.machine, { type: "launch-absent", entryId });
    if (!result.ok) throw new Error(result.reason);
    if (result.journalChanged) {
      await this.journal.save(
        result.state.intents.length ? copy(result.state.intents.map((item) => item.intent)) : null,
      );
    }
    this.machine = result.state;
  }

  private async apply(r: DelegatedGoalRequest): Promise<DelegatedGoals> {
    await this.reloadCatalog();
    const plan = this.transition({
      type: "request-reconcile-plan",
      request: r,
      entry: this.state.entries.find((candidate) => candidate.id === r.expectedGoalId),
    }).requestPlan!;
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
    if (this.state.clearRecoveryReceipts?.length) await this.finishCommittedClearRecoveries();
    if (this.state.humanForgetReceipts?.length) await this.finishCommittedHumanForgetReceipts();
    const next = copy(this.state);
    const admission = step(this.machine, {
      type: "admit",
      request: r,
      entry: next.entries.find((candidate) => candidate.id === r.expectedGoalId),
    });
    if (!admission.ok)
      throw new Error(this.blockedReason(admission.intent?.entryId) ?? admission.reason);
    this.decide({ type: "validate-request", request: r });

    let performedEffect = false;
    let clearRecovery: ClearRecoveryReceipt | undefined;
    let changed: DelegatedGoalEntry | null;
    const previousEntry =
      r.action === "goals.create"
        ? undefined
        : copy(next.entries.find((entry) => entry.id === r.expectedGoalId)!);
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
      // Every action applies to the Goal as it is now. The revision a caller saw is not checked
      // (#896). A coordinator updates its checklist all the time.
      changed = await this.changeEntry(next, r, () => {
        performedEffect = true;
      });
      if (r.action === "goals.clear") clearRecovery = this.pendingClearRecovery;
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
    if (clearRecovery) {
      next.clearRecoveryReceipts = [
        ...(next.clearRecoveryReceipts ?? []),
        { ...clearRecovery, clearedRevision: changed.revision },
      ];
    }
    await this.commit(next, r);
    if (performedEffect && (r.action === "goals.start" || r.action === "goals.resume"))
      this.executor.activate?.(copy(changed), r.action === "goals.start" ? "start" : "resume");
    if (clearRecovery) await this.retireClearRecovery(clearRecovery);
    if (previousEntry && changed.status === "active") {
      const message = savedGoalContractUpdate(previousEntry, changed);
      if (message) await this.executor.steer?.(copy(changed), message);
    }
    if (performedEffect) {
      const committed = step(this.machine, {
        type: "effect",
        entryId: changed.id,
        phase: "committed",
      });
      if (!committed.ok) throw new Error(committed.reason);
      const released = step(committed.state, { type: "release", entryId: changed.id });
      if (!released.ok) throw new Error(released.reason);
      await this.journal.save(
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
    const entry = next.entries.find((e) => e.id === r.expectedGoalId);
    if (!entry) throw new Error("Saved Goal not found");
    if (r.action === "goals.pr") this.decide({ type: "revision", request: r, entry });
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
        await this.recordChildCompletion(next, entry, observed!);
        return null;
      }
    }
    if (gate.directive === "noop") return null;
    const previousBrief = entry.brief;
    if (r.action === "goals.start" || r.action === "goals.resume") {
      const preflightEntry = copy(entry);
      if (r.action === "goals.start" && r.repos !== undefined) preflightEntry.repos = copy(r.repos);
      await this.executor.preflight?.(preflightEntry, r.action);
    }
    await this.applyEntryAction(entry, r, this.effectFence(r, entry, onEffect));
    Object.assign(
      entry,
      this.transition({
        type: "entry-revised",
        entry,
        action: r.action,
        briefChanged: entry.brief !== previousBrief,
      }).entry,
    );
    return entry;
  }

  private async recordChildCompletion(
    next: DelegatedGoals,
    entry: DelegatedGoalEntry,
    observed: DelegatedGoalObservation,
  ): Promise<void> {
    Object.assign(entry, this.transition({ type: "child-completed", entry, observed }).entry);
    Object.assign(next, this.transition({ type: "registry-revision", registry: next }).registry!);
    await this.commit(next);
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
      await this.journal.save(copy(prepared.state.intents.map((item) => item.intent)));
      this.machine = prepared.state;
      this.admit();
      this.decide({ type: "effect", entryId: intent.entryId, phase: "in_flight" });
      onEffect();
      this.activeIntents.add(intent.entryId);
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
          await this.journal.save(
            outcome.state.intents.length
              ? copy(outcome.state.intents.map((item) => item.intent))
              : null,
          );
        }
        this.machine = outcome.state;
        throw error;
      } finally {
        this.activeIntents.delete(intent.entryId);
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
        return this.clear(entry, r);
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
        if (r.action === "goals.tasks" || r.action === "goals.edit")
          entry.brief = result.entry!.brief;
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

  private async persistPreparedOrigins(entry: DelegatedGoalEntry): Promise<void> {
    const next = copy(this.state);
    const target = next.entries.find((item) => item.id === entry.id)!;
    target.repos = copy(entry.repos);
    if (entry.originBindings) target.originBindings = copy(entry.originBindings);
    else delete target.originBindings;
    await this.commit(next);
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
        await this.persistPreparedOrigins(entry);
      }
      // Pi Auto tracks host-verified PRs separately. It starts with the PRs the Goal was
      // created with, and completion still checks those.
      if (entry.hostPrs === undefined) {
        entry.hostPrs = copy(entry.prs ?? []);
        entry.hostChecks = copy(entry.checks ?? []);
        entry.initialHostPrRefs = (entry.prs ?? []).map((pr) => parsePrRef(pr.ref).ref);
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
        await this.persistPreparedOrigins(entry);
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

  private pendingClearRecovery?: ClearRecoveryReceipt;

  private async clear(entry: DelegatedGoalEntry, request: DelegatedGoalRequest): Promise<void> {
    this.pendingClearRecovery = undefined;
    const pending = this.transition({ type: "pending-intent", entryId: entry.id }).intent;
    const prepared = this.transition({
      type: "clear-prepare",
      entry,
      canVerify: !!this.executor.verifyStopped,
      pendingIntent: pending,
      canVerifyClearable: !!this.executor.verifyClearable,
    });
    if (prepared.clearOnly) {
      const intent = copy(pending!);
      const child = entry.child;
      if (!child || child.backend !== "pi-auto")
        throw new Error("Only a failed Pi Auto Start can be cleared this way");
      const proofContext = {
        entry: copy(entry),
        child: copy(child),
        intent,
        entryRevision: entry.revision,
      };
      await this.executor.verifyClearable!(freezeDeep(proofContext));
      const currentEntry = this.state.entries.find((candidate) => candidate.id === entry.id);
      const currentIntent = this.transition({ type: "pending-intent", entryId: entry.id }).intent;
      if (
        !currentEntry ||
        currentEntry.revision !== proofContext.entryRevision ||
        JSON.stringify(currentEntry) !== JSON.stringify(proofContext.entry) ||
        JSON.stringify(currentEntry.child) !== JSON.stringify(proofContext.child) ||
        JSON.stringify(currentIntent) !== JSON.stringify(intent)
      )
        throw new Error("Goal or pending Start changed during clear verification");
      this.pendingClearRecovery = {
        clearRequestId: request.requestId,
        clearRequestFingerprint: fingerprint(request),
        clearRequest: copy(request),
        intent,
        entryId: entry.id,
        entryRevision: entry.revision,
        clearedRevision: 0,
        child: copy(entry.child),
      };
    } else if (prepared.verify) {
      await this.executor.verifyStopped!(copy(entry));
    }
    Object.assign(entry, this.transition({ type: "clear-commit", entry }).entry);
  }

  private async retireClearRecovery(receipt: ClearRecoveryReceipt): Promise<void> {
    const pending = this.transition({ type: "pending-intent", entryId: receipt.entryId }).intent;
    if (!pending || JSON.stringify(pending) !== JSON.stringify(receipt.intent)) return;
    const result = step(this.machine, { type: "release-exact", intent: receipt.intent });
    if (!result.ok) throw new Error(result.reason);
    await this.journal.save(
      result.state.intents.length ? copy(result.state.intents.map((item) => item.intent)) : null,
    );
    this.machine = result.state;
  }

  private async finishCommittedClearRecoveries(): Promise<void> {
    for (const receipt of this.state.clearRecoveryReceipts ?? []) {
      const entry = this.state.entries.find((candidate) => candidate.id === receipt.entryId);
      if (
        !receipt.clearRequestId ||
        !receipt.clearRequestFingerprint ||
        receipt.clearRequest.requestId !== receipt.clearRequestId ||
        receipt.clearRequest.action !== "goals.clear" ||
        receipt.clearRequest.expectedGoalId !== receipt.entryId ||
        receipt.clearRequest.expectedEntryRevision !== receipt.entryRevision ||
        fingerprint(receipt.clearRequest) !== receipt.clearRequestFingerprint ||
        receipt.intent.action !== "goals.start" ||
        receipt.intent.entryId !== receipt.entryId ||
        receipt.intent.previousChild !== null ||
        !receipt.intent.writerEpoch ||
        entry?.status !== "cleared" ||
        entry.revision !== receipt.clearedRevision ||
        entry.id !== receipt.entryId ||
        !receipt.child ||
        receipt.child.backend !== "pi-auto" ||
        entry.child?.backend !== "pi-auto" ||
        JSON.stringify(entry.child) !== JSON.stringify(receipt.child)
      )
        continue;
      await this.retireClearRecovery(receipt);
    }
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
    if (!["paused", "budget_limited"].includes(entry.status) || entry.child?.backend !== "pi-auto")
      throw new Error("Host PR controls require a stopped Pi Auto Goal");
    if (!this.executor.verifyStopped) throw new Error("Pi cannot check whether this Goal stopped");
    if (typeof r.pr !== "string" || !r.pr.trim() || r.pr.length > 512)
      throw new Error("Saved Pi Auto PR action requires a valid reference");
    if (r.remove !== undefined && typeof r.remove !== "boolean")
      throw new Error("Saved Pi Auto PR remove flag must be boolean");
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
    return this.enqueue(async () => {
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
        await this.commit(next);
      }
      return this.snapshot();
    });
  }

  clearHostPrFailure(ref: string, eventId: string): Promise<DelegatedGoals> {
    return this.enqueue(async () => {
      const next = copy(this.state);
      let changed = false;
      for (const entry of next.entries) {
        const failures = entry.hostPrFailures ?? [];
        const remaining = failures.filter(
          (failure) => failure.ref !== ref || failure.eventId !== eventId,
        );
        if (remaining.length !== failures.length) {
          entry.hostPrFailures = remaining;
          changed = true;
        }
      }
      if (changed) {
        next.revision++;
        await this.commit(next);
      }
      return this.snapshot();
    });
  }

  recordHostPr(ref: string, pr: GoalPr, check: GoalCheck): Promise<DelegatedGoals> {
    return this.enqueue(async () => {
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
        changed = true;
      }
      if (changed) {
        next.revision++;
        await this.commit(next);
      }
      return this.snapshot();
    });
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
