import type { GoalStatus } from "../shared/goal-state.ts";
import type { GoalContinuationLimits } from "../shared/delegated-goal-policy.ts";
import type { GoalStory, GoalQuestionReply } from "./goal-story-contract.ts";
import type { GoalPlanning, GoalPlanningAction } from "./goal-planning.ts";
import type { GoalDiagnostics } from "./goal-diagnostics.ts";
import type { GoalReviewReference } from "./goal-review-contract.ts";
import type { GoalCheck, GoalPr } from "../shared/goal-state.ts";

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
  originBindings?: GoalOriginBinding[];
  denialBudget?: { total: number; consecutive: number; stopped: boolean };
  brief?: string;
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
  hostPrFailures?: Array<{ ref: string; event: string; eventId: string; at: number; reason: string }>;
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
  | "goals.create" | "goals.start" | "goals.pause" | "goals.resume" | "goals.edit"
  | "goals.limits" | "goals.clear" | "goals.complete" | "goals.add_task" | "goals.tasks"
  | "goals.answer" | "goals.reference" | "goals.pr" | GoalPlanningAction;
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
  initialTasks?: Array<string | { text: string; status: "pending" | "in_progress" | "completed" | "blocked" }>;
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
  userOverride?: boolean;
  checkedPrs?: { prs: GoalPr[]; checks: GoalCheck[] };
  taskEvidence?: Array<{ taskId: string; evidence: string }>;
  taskEdits?: Array<{ id?: string; text?: string; before_task_id?: string | null }>;
  removeTaskIds?: string[];
};
export type DelegatedGoalObservation = Partial<Pick<DelegatedGoalEntry,
  "status" | "tasks" | "tokensUsed" | "automaticTurns" | "noProgressTurns" | "summary"
  | "waiting" | "story" | "diagnostics" | "review" | "prs" | "checks"
> & { executionStopped?: boolean }>;
export type DelegatedGoalClearVerification = Readonly<{
  entry: Readonly<DelegatedGoalEntry>;
  child: Readonly<DelegatedGoalChild>;
  intent: Readonly<DelegatedGoalIntent>;
  entryRevision: number;
}>;
export type DelegatedGoalIntent = {
  requestId: string;
  action: string;
  entryId: string;
  expectedEntryRevision: number;
  previousChild?: DelegatedGoalChild | null;
  writerEpoch?: string;
};
