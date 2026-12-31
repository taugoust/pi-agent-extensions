import type { GoalRecord, GoalStatus } from "../shared/goal-state.ts";
import type { GoalContinuationLimits } from "../shared/delegated-goal-policy.ts";
import type { GoalStory, GoalQuestionReply } from "./goal-story-contract.ts";
import type { GoalPlanning, GoalPlanningAction } from "./goal-planning.ts";
import type { GoalDiagnostics } from "./goal-diagnostics.ts";
import type { GoalReviewReference } from "./goal-review-contract.ts";
import type { GoalCheck, GoalPr, PrEvent } from "../shared/goal-state.ts";
import type { HumanForgetReport } from "./human-goal-forget.ts";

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
/** A native child recorded before #1195 has no repos; its scope only enforces Pi Auto. */
export function sameGoalScope(
  previous: Pick<DelegatedGoalChild, "backend" | "piAutoWorkerBin" | "repos">,
  next: Pick<DelegatedGoalChild, "backend" | "piAutoWorkerBin" | "repos">,
): boolean {
  const backend = previous.backend ?? "native";
  return (
    backend === (next.backend ?? "native") &&
    previous.piAutoWorkerBin === next.piAutoWorkerBin &&
    ((backend === "native" && previous.repos === undefined) ||
      JSON.stringify(previous.repos ?? []) === JSON.stringify(next.repos ?? []))
  );
}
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
  /** The stopped attempt's Draft was applied with changes. Resume follows its PRs instead. */
  landed?: true;
};
export type RequiredGoalPr = { forgeRepository: string; branch: string; headSha: string };
export type DelegatedGoalCompletionVerification = {
  requiresPrs?: boolean;
  requiredPrs?: RequiredGoalPr[];
  hostChecks?: GoalCheck[];
  hostPrs?: GoalPr[];
};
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
  text: string;
  repos?: string[];
  originBindings?: GoalOriginBinding[];
  denialBudget?: { total: number; consecutive: number; stopped: boolean };
  brief?: string;
  /** Optional selector for new coordinator attempts. Live retained workers keep their model. */
  model?: string;
  status: GoalStatus;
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
  prs?: GoalPr[];
  checks?: GoalCheck[];
  hostPrs?: GoalPr[];
  hostChecks?: GoalCheck[];
  initialHostPrRefs?: string[];
  hostPrFailures?: Array<{
    ref: string;
    event: string;
    eventId: string;
    at: number;
    reason: string;
  }>;
  observation?: { state: "current" | "unavailable"; at?: number; reason?: string };
  piAuto?: PiAutoGoalView;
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
  expectedRegistryRevision?: number;
  objective?: string;
  repos?: string[];
  pr?: string;
  remove?: boolean;
  brief?: string;
  model?: string;
  text?: string;
  tokenBudget?: number | null;
  initialTasks?: Array<
    string | { text: string; status: "pending" | "in_progress" | "completed" | "blocked" }
  >;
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
  source?: "host-merge";
  summary?: string;
  userOverride?: boolean;
  ownerOverrideReason?: string;
  checkedPrs?: { prs: GoalPr[]; checks: GoalCheck[] };
  taskEvidence?: Array<{ taskId: string; evidence: string }>;
  taskEdits?: Array<{ id?: string; text?: string; before_task_id?: string | null }>;
  removeTaskIds?: string[];
};
export type DelegatedGoalObservation = Partial<
  Pick<
    DelegatedGoalEntry,
    | "status"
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
  > &
    Pick<GoalRecord, "tasks"> & { executionStopped?: boolean }
>;
export type DelegatedGoalClearVerification = Readonly<{
  entry: Readonly<DelegatedGoalEntry>;
  child: Readonly<DelegatedGoalChild>;
  intent: Readonly<DelegatedGoalIntent>;
  entryRevision: number;
}>;
export interface DelegatedGoalExecutor {
  hasLocalAuthenticatedFullBridge?(): boolean;
  executionAvailable?(entry?: Readonly<DelegatedGoalEntry>): boolean;
  executionUnavailableReason?(entry?: Readonly<DelegatedGoalEntry>): string | null;
  preflight?(
    entry: Readonly<DelegatedGoalEntry>,
    action: "goals.start" | "goals.resume",
    cwd?: string,
  ): Promise<void>;
  prepareStart?(entry: Readonly<DelegatedGoalEntry>): Promise<DelegatedGoalStartPreparation>;
  start(
    entry: Readonly<DelegatedGoalEntry>,
    preparation?: DelegatedGoalStartPreparation,
    cwd?: string,
  ): Promise<DelegatedGoalChild>;
  prepareResume?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<DelegatedGoalResumePreparation | undefined>;
  resume(
    entry: Readonly<DelegatedGoalEntry>,
    preparation?: DelegatedGoalResumePreparation,
    cwd?: string,
  ): Promise<DelegatedGoalChild>;
  /** Runs one whole Resume, from preparation until its launch is committed or fails. */
  holdResume?<T>(entry: Readonly<DelegatedGoalEntry>, resume: () => Promise<T>): Promise<T>;
  activate?(entry: Readonly<DelegatedGoalEntry>, how: "start" | "resume" | "restore"): void;
  pause(entry: Readonly<DelegatedGoalEntry>): Promise<void | DelegatedGoalObservation>;
  updateLimits?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  steer?(entry: Readonly<DelegatedGoalEntry>, message: string): Promise<void>;
  observe?(entry: Readonly<DelegatedGoalEntry>): Promise<DelegatedGoalObservation | null>;
  piAutoGoalView?(entry: Readonly<DelegatedGoalEntry>): Promise<PiAutoGoalView>;
  answer?(
    entry: Readonly<DelegatedGoalEntry>,
    reply: GoalQuestionReply,
    requestId: string,
  ): Promise<DelegatedGoalObservation>;
  verifyStopped?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  findLaunch?(entry: Readonly<DelegatedGoalEntry>): Promise<DelegatedGoalChild | null>;
  verifyClearable?(context: DelegatedGoalClearVerification): Promise<void>;
  verifyLegacyForget?(
    entry: Readonly<DelegatedGoalEntry>,
    pendingIntent: Readonly<DelegatedGoalIntent> | null,
  ): Promise<void>;
  humanForgetReport?(entry: Readonly<DelegatedGoalEntry>): Promise<HumanForgetReport>;
  verifyCleanup?(entry: Readonly<DelegatedGoalEntry>): Promise<void>;
  verifyCompletion?(
    entry: Readonly<DelegatedGoalEntry>,
  ): Promise<void | false | DelegatedGoalCompletionVerification>;
  registerPr?(
    entry: Readonly<DelegatedGoalEntry>,
    ref: string,
  ): Promise<{ pr: GoalPr; check: GoalCheck }>;
  requiredPrs?(entry: Readonly<DelegatedGoalEntry>): Promise<RequiredGoalPr[]>;
  verifyPublishedPr?(entry: Readonly<DelegatedGoalEntry>, pr: GoalPr): Promise<void>;
  prEvent?(entry: Readonly<DelegatedGoalEntry>, ref: string, event: PrEvent): Promise<unknown>;
  reviewRoot?(entry: Readonly<DelegatedGoalEntry>): Promise<string>;
  registerReview?(
    entry: Readonly<DelegatedGoalEntry>,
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
