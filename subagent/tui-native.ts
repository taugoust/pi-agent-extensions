import { execFile, spawnSync } from "node:child_process";
import { resultPage } from "./result-page.ts";
import { TurnEndNotes } from "./turn-end-notes.ts";
import { isPiAutoGoalManagedLaunch } from "./pi-auto-goal-host.ts";
import { PiAutoGoalBackend } from "./pi-auto-goal-backend.ts";
import {
  GOAL_STOP_RETRY_MS,
  GOAL_STOP_TIMEOUT_MS,
  ManagedGoalStopPendingError,
  ManagedGoalStopTimeoutError,
  waitForGoalStop,
} from "./goal-stop.ts";
import {
  step as goalEvidenceStep,
  type Event as GoalEvidenceEvent,
} from "./native-lifecycle-goal-machine.ts";
import {
  step as publicationStep,
  type Event as PublicationEvent,
  type Publication,
} from "./native-lifecycle-publication-machine.ts";
import {
  step as verificationProjectionStep,
  type Event as VerificationProjectionEvent,
} from "./verification-projection-machine.ts";
import {
  step as leaseStep,
  unownedLease,
  type LeaseState,
  type LeaseEvent,
} from "./native-owner-lease.ts";
import {
  type Event as NativeLaunchEvent,
  type State as NativeLaunchState,
} from "./native-launch-machine.ts";
import { step as rootLaunchStep, type State as RootLaunchState } from "./launch-commit-machine.ts";
import {
  step as lifecycleStep,
  type Status as LifecycleStatus,
  type Event as LifecycleEvent,
  type GoalEvidence,
  type GoalIdentity,
  type State as LifecycleState,
} from "./native-lifecycle-machine.ts";
import {
  refusalNotice as nativeReapRefusalNotice,
  step as nativeReapPolicyStep,
} from "./native-reap-policy-machine.ts";
import {
  step as lifecycleControlStep,
  type Event as LifecycleControlEvent,
  type Result as LifecycleControlResult,
  type State as LifecycleControlState,
} from "./native-lifecycle-control-machine.ts";
import {
  step as observationStep,
  type State as ObservationState,
  type Event as ObservationEvent,
} from "./native-lifecycle-observation-machine.ts";

type LifecycleControlChild = {
  state: LifecycleStatus;
  exited?: boolean;
  verifiedProcessStopped?: boolean;
  cancelledRunSequence?: number;
  finishedSince?: { token: string; at: number };
  exitAttempt?: string;
};
function lifecycleControlTransition(
  state: LifecycleControlState,
  event: LifecycleControlEvent,
): Extract<LifecycleControlResult, { accepted: true }> {
  const result = lifecycleControlStep(state, event);
  if (!result.accepted) throw new Error(result.reason);
  return result;
}
function lifecycleControlDecision(event: LifecycleControlEvent) {
  return lifecycleControlTransition({}, event).decision;
}
function applyLifecycleControl(
  result: Extract<LifecycleControlResult, { accepted: true }>,
  child?: LifecycleControlChild,
  group?: { cancelled: boolean },
): void {
  if (child && result.state.childStatus !== undefined) child.state = result.state.childStatus;
  if (child && result.state.childExited !== undefined) child.exited = result.state.childExited;
  if (child && result.state.verifiedProcessStopped !== undefined)
    child.verifiedProcessStopped = result.state.verifiedProcessStopped;
  if (child && result.state.cancelledRunSequence !== undefined)
    child.cancelledRunSequence = result.state.cancelledRunSequence;
  if (child && result.state.finishedSince !== undefined)
    child.finishedSince = result.state.finishedSince;
  if (child && result.state.exitAttempt !== undefined) child.exitAttempt = result.state.exitAttempt;
  if (group && result.state.groupCancelled !== undefined)
    group.cancelled = result.state.groupCancelled;
}
function lifecycleControlState(
  child?: LifecycleControlChild,
  group?: { cancelled: boolean },
): LifecycleControlState {
  return {
    ...(child ? { childStatus: child.state } : {}),
    ...(group ? { groupCancelled: group.cancelled } : {}),
    ...(child?.exited !== undefined ? { childExited: child.exited } : {}),
    ...(child?.verifiedProcessStopped !== undefined
      ? { verifiedProcessStopped: child.verifiedProcessStopped }
      : {}),
    ...(child?.cancelledRunSequence !== undefined
      ? { cancelledRunSequence: child.cancelledRunSequence }
      : {}),
    ...(child?.finishedSince !== undefined ? { finishedSince: child.finishedSince } : {}),
    ...(child?.exitAttempt !== undefined ? { exitAttempt: child.exitAttempt } : {}),
  };
}
function publishLifecycleControl(
  child: LifecycleControlChild,
  group: { cancelled: boolean },
  event: LifecycleControlEvent,
) {
  const result = lifecycleControlTransition(lifecycleControlState(child, group), event);
  applyLifecycleControl(result, child, group);
  return result.decision;
}
function observationDecision(state: ObservationState, event: ObservationEvent) {
  const result = observationStep(state, event);
  if (!result.accepted) throw new Error(result.reason);
  return result;
}
function lifecycleTransition(state: LifecycleState, event: LifecycleEvent): LifecycleState {
  const result = lifecycleStep(state, event);
  if (!result.accepted || !("state" in result)) throw new Error("Invalid lifecycle transition");
  return result.state;
}
function lifecycleDecision(
  event: LifecycleEvent,
  state: LifecycleState = { kind: "child", status: "completed" },
): boolean | "unknown" {
  const result = lifecycleStep(state, event);
  if (!("decision" in result)) throw new Error("Invalid lifecycle decision");
  return result.decision;
}
function goalEvidenceDecision(event: GoalEvidenceEvent) {
  return goalEvidenceStep({ kind: "goalEvidence" }, event).decision;
}
function leaseDecision(state: LeaseState, event: LeaseEvent) {
  const result = leaseStep(state, event);
  if (!result.accepted) throw new Error(result.reason);
  return result;
}
import {
  LaunchFailedBeforeProcess,
  LAUNCH_DEADLINE_MS,
  parentEpoch,
  doBegin,
  doConfirm,
  doAdopt,
  launchDidNothing,
  launchStarted,
  recoverLegacyLaunch,
  doFail,
  doStopFailed,
  readInitialDispatch,
  restoreLaunchRecord,
  type InitialDispatch,
  setLaunchRecord,
  type LaunchRecord,
} from "./launch-record.ts";
import { JobStore } from "../background-job/store.ts";
import { TaskwarriorGoalBackend } from "../workflows/taskwarrior-goal-backend.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import {
  managedGoalBinding,
  validateManagedGoalAssignment,
  type ManagedGoalAssignment,
} from "./managed-goal.ts";
import { requestGoalWorker } from "./goal-rpc.ts";
import { isPiAutoDraftId, piAutoGoalStatusEnvironment } from "./pi-auto-goal-environment.ts";
import {
  validatePiAutoWorkerManifest,
  verifyPiAutoGoalCleanup,
  verifyPiAutoGoalSeal,
  verifyPiAutoGoalStopped,
  verifyPiAutoGoalStatus,
  verifyPiAutoUnappliedDraft,
  type PiAutoRepositoryBinding,
} from "./pi-auto-goal-receipt.ts";
import { parsePrRef, type GoalPr } from "../workflows/goal/prs.ts";
import {
  isHumanForgetResourceStatus,
  validHumanForgetResourceViews,
  type HumanForgetReport,
} from "../workflows/human-goal-forget.ts";
import { isDeepStrictEqual } from "node:util";
import {
  readPiAutoClearSnapshot,
  bindPiAutoResourceReport,
  runPiAutoClearProof,
  runPiAutoResourceRecordInspect,
  runPiAutoResourceReport,
  unverifiedPiAutoResourceRows,
  verifyPiAutoClearProof,
} from "./pi-auto-goal-clear.ts";
import type { ChildGoalSnapshot } from "./goal-executor.ts";
import {
  validateDelegatedGoals,
  type DelegatedGoalChild,
  type PiAutoGoalView,
} from "../workflows/delegated-goals.ts";
import { stopWorkerLeftovers } from "../shared/worker-leftovers.ts";
import {
  DelegatedGoalLaunchFailure,
  DelegatedGoalNoEffectError,
  isDelegatedGoalNoEffectError,
} from "../shared/delegated-goal-errors.ts";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import {
  WorktreeReapError,
  reapOwnedWorktrees,
  keptWorktreeReapReport,
  type ReapReport,
} from "../shared/worktree-reap.ts";
import { worktreeHasActiveUsers } from "../shared/worktree-completion-host.ts";
import { guidanceRebinding, pendingGuidance, guidanceChildScope } from "./guidance.ts";
import { recordLegacyAnswer } from "../shared/goal-question-journal.ts";
import { nativeResultReport } from "./result-report.ts";
import {
  validateToolPresentation,
  validateToolPresentationArguments,
} from "../shared/tool-presentation.ts";
import { randomBytes, createHash, createHmac } from "node:crypto";
import { workerWorktreeContext, type WorktreeIdentity } from "../shared/worker-worktree-context.ts";
import { auditMissingWorktreeCleanup } from "./retained-worktree-audit.ts";
import {
  provisionWorktrees,
  releaseWorktree,
  ownedWorktrees,
  pruneOwnedWorktrees,
  verifyOwnedIntegrationWorktree,
  worktreeOption,
  worktreeGit,
  type WorktreeOption,
  type WorktreeInfo,
  type WorktreeConflict,
} from "../shared/subagent-worktrees.ts";
import { waitForGroupSnapshot } from "./group-wait.ts";
import {
  readdirSync,
  watch,
  existsSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  openSync,
  closeSync,
  fsyncSync,
  readSync,
  constants,
  lstatSync,
  linkSync,
  realpathSync,
  rmSync,
  mkdirSync,
  renameSync,
  rmdirSync,
} from "node:fs";
import { join, resolve, basename, dirname, relative, sep, isAbsolute } from "node:path";
import {
  processOwnerEnvironment,
  processOwnerIdentity,
  processOwnerLiveness,
  processStartToken,
} from "../shared/process-owner.ts";
import { validateAcceptance, validateTaskOutcome } from "./outcome.ts";
import { reconcilePendingAcceptanceAmendment } from "./acceptance-amendment-recovery-machine.ts";
import {
  validateVerification,
  currentVerification,
  verificationSummary,
  verificationContract,
  workspaceIdentity,
  type VerificationGate,
} from "./acceptance.ts";
import { TaskNameStore } from "./task-name-store.ts";
import { TUI_WORKER_CANCEL_TIMEOUT_MS } from "../shared/job-reap-timeout.ts";
import { deadlineSignal, settlesWithin, withDeadline } from "../shared/deadline.ts";
import {
  subagentTmuxName,
  validateSubagentName,
  canonicalSubagentName,
  subagentTmuxAlias,
} from "./tui-names.ts";
import {
  TuiWorkerTmux,
  buildPiAutoRepositoryBindings,
  workerReadyTimeoutMs,
  tuiWorkerLaunchContract,
  piAutoControllerLaunchContract,
  processIdentity,
  processIsAlive,
  verificationBudget,
} from "./tui-worker-tmux.ts";
import { deliverMode, type ModeDelivery, type ModeTarget } from "./operator-mode.ts";
import {
  TuiWorkerStore,
  privateDirectory,
  atomicPrivateJson,
  readPrivateJson,
  validateWorkerPaths,
} from "./tui-worker-store.ts";
import { physicalPath } from "./physical-path.ts";
import { workerReceiptWasPruned } from "./worker-turn-machine.ts";
import {
  callTuiWorker,
  isRetainedWorkerStatus,
  awaitTuiWorkerPromptDispatch,
  awaitTuiWorkerVerification,
  lookupTuiWorkerReceipt,
  applyTuiWorkerOperatorMode,
  workerRequest,
} from "./tui-worker-client.ts";
import {
  publicTuiWorkerManifest,
  parseTuiWorkerJobParams,
  TUI_WORKER_MAX_MESSAGE_BYTES,
} from "../shared/tui-worker-protocol.ts";
import { truncateUtf8 } from "../shared/harness-readonly.ts";
import {
  readRetainedConversation,
  readRetainedSessionCwd,
  validateRetainedConversationFile,
} from "./retained-conversation.ts";
import { validateLiveEvents, validateLiveStatus } from "./live-conversation.ts";
import { QUIET_STATE_RECEIPT_CUSTOM_TYPE, type QuietUpdate } from "../shared/quiet-state.ts";
import type {
  TuiWorkerManifest,
  TuiWorkerPlacement,
  TuiWorkerResponse,
} from "../shared/tui-worker-protocol.ts";

export const NATIVE_GOAL_SUPERVISED_ERROR =
  "Native Goals cannot run under supervised pi. To run Goals in a Pi Auto VM, turn on " +
  "programs.pi.extensions.workflows.goal.experimental.piAutoCoordinator.";
const id = (prefix: string) => `${prefix}-${randomBytes(12).toString("hex")}`;
/** Worktree cleanup can be slow, so automatic reaps that do it run in the background (#699). */
const cleansWorktree = (c: Child) =>
  c.cleanupWorktreeRequested === true || c.spec.cleanupWorktreesOnReap === true;
/** Wakes the parent once a reap that ran in the background finishes or is refused. */
export function cleanupReapNotice(
  jobId: string,
  childId: string | undefined,
  message: string,
): QuietUpdate {
  return {
    kind: "notification",
    id: `reap:${jobId}:${randomBytes(8).toString("hex")}`,
    job_id: jobId,
    child_id: childId,
    message: message.slice(0, 4000),
    wake_parent: true,
  };
}
function nativeLaunchPolicy(state: NativeLaunchState, event: NativeLaunchEvent) {
  const result = rootLaunchStep({ transport: "tmux", stage: "reserved" } as RootLaunchState, {
    type: "nativePolicy",
    state,
    event,
  });
  if (!result.ok || !result.nativePolicy)
    return { accepted: false as const, reason: "Native launch policy is unavailable" };
  return result.nativePolicy;
}
function nativeLaunchAuthorized(state: NativeLaunchState, event: NativeLaunchEvent): boolean {
  return nativeLaunchPolicy(state, event).accepted;
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a prompt or read waits for the shared refresh before going ahead without it. */
const BOUNDED_REFRESH_MS = 10_000;
// A worker's status reads the whole job store. 1 s was too short while the worker or the host
// was busy, so observation kept reporting a live worker as unavailable.
const OBSERVATION_TIMEOUT_MS = 5_000;
/** How long an operation waits for a reap or cancel of the same workers to finish first. */
const RESUME_JOIN_MS = 60_000;
/** How long reap and cancel wait for every descendant worker to be observed. */
const DESCENDANT_OBSERVE_MS = 60_000;
/** Reads answer from the last known state. They wait this long for a fresh view (#896). */
const READ_REFRESH_MS = 500;
const READ_OPS = new Set(["status", "output", "list", "tasks"]);
const STALE_VIEW_NOTE =
  "\nOther workers' state may be out of date: a subagent operation is still running.";
/** Add the stale-view note to a tool response's text. */
function withStaleNote<
  T extends { content: Array<{ type: string; text?: string }>; details?: unknown },
>(result: T, stale: boolean): T {
  if (!stale) return result;
  const [first, ...rest] = result.content;
  const details =
    result.details && typeof result.details === "object"
      ? { ...(result.details as Record<string, unknown>), stale_view: true }
      : result.details;
  if (first?.type !== "text") return { ...result, details };
  return {
    ...result,
    details,
    content: [{ ...first, text: `${first.text ?? ""}${STALE_VIEW_NOTE}` }, ...rest],
  };
}
const GOAL_SETTLE_TIMEOUT_MS = 10_000;

export class ResumePromptNotSentError extends Error {
  readonly code = "RESUME_PROMPT_NOT_SENT";
  constructor(cause: unknown) {
    super("Resume compaction did not return a receipt. The resume prompt was not sent.", { cause });
    this.name = "ResumePromptNotSentError";
  }
}

/** How long a stopped coordinator gets to exit after it is asked to. */
const GOAL_EXIT_TIMEOUT_MS = 10_000;
/** How long a finished worker stays up for follow-ups before its process ends. */
const FINISHED_WORKER_GRACE_MS = 5 * 60_000;
/** A worker that hasn't started yet has no session file. That is an empty conversation. */
function sessionNotWrittenYet(
  child: { state: string; started?: boolean; reaped?: boolean },
  group: { cancelled?: boolean },
  error: unknown,
  path: string,
): boolean {
  const launching = child.state === "pending" || child.state === "launching";
  if (!launching) return false;
  if (child.started) return false;
  if (child.reaped) return false;
  if (group.cancelled) return false;
  const missing = error as NodeJS.ErrnoException;
  return missing.code === "ENOENT" && missing.path === path;
}

function timedOutLifecycleRequest(error: unknown, signal: AbortSignal): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return (
    signal.aborted ||
    ["ECONNREFUSED", "ENOENT", "EPIPE", "ECONNRESET"].includes(code ?? "") ||
    /timed? ?out|timeout|did not answer|without receipt|disconnected/i.test(
      error instanceof Error ? error.message : String(error),
    )
  );
}
function finishedWorkerGraceMs(): number {
  const raw = Number(process.env.PI_SUBAGENT_FINISHED_EXIT_MS);
  return Number.isSafeInteger(raw) && raw >= 0 ? raw : FINISHED_WORKER_GRACE_MS;
}

function workerSessionId(sessionFile: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(sessionFile, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const bytes = Buffer.alloc(8192);
    const n = readSync(fd, bytes, 0, bytes.length, 0);
    const end = bytes.subarray(0, n).indexOf(10);
    if (end < 0) return undefined;
    let header: any;
    try {
      header = JSON.parse(bytes.subarray(0, end).toString("utf8"));
    } catch {
      throw new Error("Invalid native worker session header");
    }
    if (
      !header ||
      header.type !== "session" ||
      typeof header.id !== "string" ||
      !header.id ||
      header.id.length > 512
    )
      throw new Error("Invalid native worker session header");
    return header.id;
  } finally {
    closeSync(fd);
  }
}
type Spec = {
  assignedGoal?: ManagedGoalAssignment;
  name?: string;
  displayName?: string;
  tmuxAlias?: string;
  task: string;
  cwd: string;
  model?: string;
  tools?: string[];
  systemPrompt?: string;
  acceptance?: string[];
  acceptanceRevision?: number;
  verification?: VerificationGate[];
  cleanupWorktreesOnReap?: boolean;
  automaticWorktrees?: boolean;
  worktree?: WorktreeOption;
  worktreeInfo?: WorktreeInfo;
  /** Host-only original Pi Auto Goal bindings, excluded from assignedGoal RPC data. */
  hostGoalOrigins?: import("../workflows/delegated-goals.ts").GoalOriginBinding[];
  /** Exact pinned state and draft continuation for an unfinalized prior Pi Auto draft. */
  piAutoStateDirectory?: string;
  piAutoResumeDraftId?: string;
  piAutoPriorResourceRecordPath?: string;
  piAutoPriorManifestPath?: string;
  piAutoResumeRepositoryBindings?: PiAutoRepositoryBinding[];
};
type TerminalNotificationFailure = {
  token: string;
  attempts: number;
  error: string;
  retryAt?: number;
};
type RetainedWorkerProof = {
  childId: string;
  taskId: string;
  attempt: number;
  directory: string;
  workerEpoch: string;
  directoryDev: string;
  directoryIno: string;
};
type Child = {
  /** Parent prompts sent before the worker started, delivered with its task. */
  heldPrompts?: string[];
  promptsAfterStart?: Array<{ id: string; message: string }>;
  childId: string;
  taskId: string;
  attempt: number;
  directory: string;
  activityCwd?: string;
  spec: Spec;
  resumeSessionFile?: string;
  resumeMessage?: string;
  resolvedTask?: string;
  compactBeforePrompt?: boolean;
  state: LifecycleStatus;
  operatorCapability: string;
  launch?: LaunchRecord;
  started: boolean;
  /** The worker finished, its report is saved, and its process ended on request. */
  /** The terminal token of the last exit attempt, so a refused exit isn't retried. */
  exitAttempt?: string;
  /** When the parent first saw this finished run, so it exits only after a grace period. */
  finishedSince?: { token: string; at: number };
  exited?: true;
  verifiedProcessStopped?: boolean;
  cancelledRunSequence?: number;
  reaped?: boolean;
  cleanupWorktreeRequested?: boolean;
  worktreeCleanup?: ReapReport;
  autoReapRefusalState?: string;
  error?: string;
  observationError?: string;
  report?: string;
  verification?: unknown;
  historicalVerification?: unknown;
  acceptedDelivery?: boolean;
  assignedGoalStatus?: string | null;
  forceStopProof?: {
    workerEpoch: string;
    paneId: string;
    panePid: number;
    processToken: string;
    processBootId: string;
    processPidNamespace: string;
    stoppedAt: string;
  };
  cleanupRequests?: Partial<
    Record<
      "cancel" | "prepare_reap",
      {
        operationKey: string;
        logicalRequestId: string;
        requestId: string;
        workerEpoch: string;
        attempt: number;
        settled: boolean;
      }
    >
  >;
  workerSessionId?: string;
  historicalReports?: string[];
  historicalOutcomes?: unknown[];
  pendingAcceptanceAmendment?: {
    expectedRevision: number;
    revision: number;
    acceptance: string[];
    reason: string;
    at: string;
    workerEpoch: string;
    attempt: number;
    requestId: string;
  };
  acceptanceAmendments?: Array<{
    revision: number;
    previous: string[];
    acceptance: string[];
    reason: string;
    at: string;
    workerEpoch: string;
    attempt: number;
    requestId: string;
  }>;
  verificationBypasses?: Array<{
    workerEpoch: string;
    attempt: number;
    reason: string;
    at: string;
  }>;
  notifiedSequence: number;
  needsAttention?: boolean;
  idleDecisionNotified?: string;
  stalledJobs?: import("../background-job/progress.ts").JobProgress[];
  stalledJobsNotified?: string;
  runSequence?: number;
  pendingActivitySequence?: number;
  terminalNotification?: string;
  terminalNotificationRetry?: TerminalNotificationFailure;
  terminalNotificationFailure?: TerminalNotificationFailure;
  lastOutcome?: unknown;
  reportOutcome?: unknown;
  terminalOutcomeArtifact?: string;
  requiresCompaction?: boolean;
  /** This failed attempt is certified to have never passed the Pi launch gate. */
  launchNoEffect?: true;
};
type Group = {
  windowName?: string;
  renameWindowWithFirstChild?: boolean;
  version: 1;
  id: string;
  owner: string;
  createdAt: string;
  mode: "single" | "parallel" | "chain";
  background: boolean;
  guidanceYielded?: boolean;
  cancelled: boolean;
  cancelError?: string;
  children: Child[];
  caller: TuiWorkerPlacement;
  parentOwnerToken: string;
  operatorEnabled: boolean;
  launcher: string;
  launchMode: "none" | "guard-only" | "pi-auto-controller";
  promotionPending?: boolean;
  reaping?: boolean;
  reapingOwner?: ReturnType<typeof processOwnerIdentity>;
  reapingToken?: string;
  retainedAt?: string;
  cleanupPending?: {
    at: string;
    snapshot: string;
    workers: RetainedWorkerProof[];
    signature: string;
  };
};
/** One pass shares disk inventory, never cached process evidence or destructive fences. */
type GroupInventory = Map<string, Group>;
type RetainedGroupIndex = {
  owner: string;
  children: Array<{
    childId: string;
    taskId: string;
    attempt: number;
    launchNoEffect?: true;
    reaped?: true;
    state?: Child["state"];
  }>;
};
/** Child states whose execution has ended. */
const STOPPED_CHILD_STATES = new Set<Child["state"]>([
  "completed",
  "failed",
  "cancelled",
  "lost",
  "skipped",
]);
/** A worker attempt, as the worktree activity check identifies it. */
type AttemptIdentity = WorktreeIdentity & { attempt?: number };
/** What a new attempt of a task resumes from. Without a session file it starts the task
 * afresh. */
type ResumeFrom = {
  child: Child;
  sessionFile?: string;
  compact: boolean;
  message?: string;
  /** Earlier attempts that can no longer run, so they don't hold the task's worktree. */
  stoppedAttempts?: AttemptIdentity[];
};
type NativeOwnerLock = {
  owner: string;
  lock: string;
  ownerFile: string;
  contents: string;
};
/** Which retention references each worker directory's JSON files contain, scanned once a sweep. */
type WorkerReferenceIndex = {
  references: Set<string>;
  pattern: RegExp;
  /** `found` is undefined when the directory could not be scanned safely. */
  directories: Map<string, { version: string; found?: Set<string> }>;
};
type Disposition = "native" | "guard-only" | "full" | "unavailable";
const REAPED_GROUP_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// The sweep runs every 6 hours, so 64 groups a sweep is 256 a day, above the busiest intake.
const MAX_RETENTION_SWEEP_GROUPS = 64;
const active = (child: Child) =>
  ["pending", "launching", "running", "waiting"].includes(child.state);
const safelyRetainedGroup = (group: Group) =>
  group.reaping !== true &&
  group.children.length > 0 &&
  group.children.every(
    (child) =>
      child.reaped === true &&
      !active(child) &&
      child.pendingActivitySequence === undefined &&
      child.terminalNotificationRetry === undefined &&
      child.terminalNotificationFailure === undefined &&
      (child.verification as any)?.status !== "checking",
  );
const evictableRetainedGroup = (group: Group) => safelyRetainedGroup(group);
const worktreeCleanupResolved = (child: Child) => {
  const report = child.worktreeCleanup;
  if (!report) {
    if (child.spec.worktreeInfo !== undefined || child.cleanupWorktreeRequested === true)
      return false;
    const requested =
      child.spec.worktree === true ||
      (child.spec.worktree !== false && child.spec.worktree !== undefined) ||
      child.spec.cleanupWorktreesOnReap === true;
    return !requested || !child.started;
  }
  return !!(
    report.scope === "registered-harness-worktrees-only" &&
    report.audited === false &&
    Array.isArray(report.remaining) &&
    report.remaining.length === 0 &&
    Array.isArray(report.remainingWorktrees) &&
    report.remainingWorktrees.length === 0 &&
    Array.isArray(report.blocked) &&
    report.blocked.length === 0 &&
    (report.retainedWorktrees === undefined ||
      (Array.isArray(report.retainedWorktrees) && report.retainedWorktrees.length === 0)) &&
    Array.isArray(report.retainedParentWorktrees)
  );
};
const finishedGoal = (child: Child) =>
  !!child.spec.assignedGoal && child.assignedGoalStatus === "complete";
/** A coordinator whose Goal still runs, even if it only waits between turns. */
const activeGoal = (child: Child) =>
  !!child.spec?.assignedGoal && child.assignedGoalStatus === "active";
const sameGoalChild = (linked: any, group: Group, child: Child) =>
  linked?.jobId === group.id &&
  linked.taskId === child.taskId &&
  linked.childId === child.childId &&
  linked.attempt === (child.attempt ?? 1);
const MAX_HELD_PROMPTS = 8;
/** Prompts the parent sent before the worker started, as part of its first message. */
export function heldPromptText(c: { heldPrompts?: string[] }): string {
  if (!c.heldPrompts?.length) return "";
  const lines = c.heldPrompts.map((message) => `- ${message}`).join("\n");
  return `\nThe parent added these instructions before you started:\n${lines}\n`;
}
/** The checkout a pending worker will launch in, resolved like a launched one. */
function pendingCheckout(child: Child): string {
  const intended = resolve(child.spec.worktreeInfo?.path ?? child.spec.cwd);
  try {
    return physicalPath(intended).path;
  } catch {
    return intended;
  }
}
const pathWithin = (root: string, path: string) => {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
};
const outcomeState = (child: Child) => (child.lastOutcome as any)?.state;
/** The error a settled report records, if any. A run that ended in a model error carries the
 * provider's message on its last assistant reply. */
function settledReportError(report: any): string | undefined {
  if (typeof report?.error === "string") return report.error.slice(0, 2000);
  if (report?.wakeStopReason === "error" || report?.wakeStopReason === "aborted")
    return `Notification wake ended with ${report.wakeStopReason}`;
  if (report?.assistant?.stopReason !== "error") return undefined;
  const detail = String(report.assistant.errorMessage ?? "").trim();
  return (detail ? `Worker run ended with an error. ${detail}` : "Worker reported an error").slice(
    0,
    2000,
  );
}
/** Longest report summary carried in a completion notice. */
const NOTICE_SUMMARY_CHARS = 900;
/** The worker's own summary of its finished run, short enough for a completion notice, so the
 * parent rarely needs a separate result call. */
function noticeSummary(child: Child): string | undefined {
  let text = String((child.reportOutcome as any)?.summary ?? "").trim();
  if (!text && child.report)
    try {
      text = reportText(child, readPrivateJson(child.report)).trim();
    } catch {
      text = "";
    }
  // A failed run leads with its error, so the parent sees why without a result call.
  if (child.state === "failed" && child.error)
    text = text ? `${child.error}\n\n${text}` : child.error;
  if (!text) return undefined;
  if (text.length <= NOTICE_SUMMARY_CHARS) return text;
  return `${text.slice(0, NOTICE_SUMMARY_CHARS - 1)}…`;
}
const verificationTerminalProjection = (child: Child) =>
  verificationProjectionStep(
    { configured: !!child.spec?.verification?.length, verification: child.verification },
    {
      type: "terminal",
      outcome: outcomeState(child),
      childState: child.state,
      run: child.report ?? `terminal:${child.attempt ?? 1}:${child.runSequence ?? 0}`,
    },
  ).value;
const hasDeliveredClaim = (child: Child) => verificationTerminalProjection(child).delivered;
const verificationFailedForDelivery = (child: Child) =>
  verificationTerminalProjection(child).failed;
const unfinishedAssignment = (child: Child) => verificationTerminalProjection(child).unfinished;
function waitingNotificationIdentity(child: Child): string {
  const project = (value: unknown) => {
    const outcome = value as any;
    if (!outcome || typeof outcome !== "object") return null;
    return {
      state: outcome.state ?? null,
      summary: outcome.summary ?? null,
      acceptance: Array.isArray(outcome.acceptance)
        ? outcome.acceptance.map((entry: any) => ({
            criterion: entry?.criterion,
            status: entry?.status,
            evidence: entry?.evidence,
          }))
        : null,
      remaining: Array.isArray(outcome.remaining) ? outcome.remaining : null,
      nextAction: outcome.next_action ?? null,
    };
  };
  return JSON.stringify({
    summary: noticeSummary(child) ?? null,
    lastOutcome: project(child.lastOutcome),
    reportOutcome: project(child.reportOutcome),
    error: child.error ?? null,
  });
}
const terminalToken = (child: Child) => {
  const result = publicationStep(
    { kind: "publication" },
    {
      type: "identifyToken",
      // Notification wakes rewrite the report artifact but retain the outcome artifact.
      report: child.terminalOutcomeArtifact ?? child.report,
      attempt: child.attempt,
      sequence: child.runSequence,
      waiting: child.state === "waiting",
      waitingSummary: child.state === "waiting" ? waitingNotificationIdentity(child) : undefined,
      verificationRequired: !!child.spec?.verification?.length,
      verificationStatus: (child.verification as any)?.status,
    },
  );
  if (!result.accepted) throw new Error("Invalid terminal token state");
  return result.token!;
};
const terminalNotificationId = (group: { id: string }, child: Child) => {
  const identity = createHash("sha256").update(terminalToken(child)).digest("hex").slice(0, 24);
  return `${group.id}:${child.childId}:terminal:${identity}`;
};

/** Enqueue acknowledgement is not delivery. Only the exact saved completion receipt counts. */
export function completionWasDelivered(entries: readonly unknown[], id: string): boolean {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index] as any;
    if (entry?.type !== "custom" || entry.customType !== QUIET_STATE_RECEIPT_CUSTOM_TYPE) continue;
    const receipt = entry.data;
    if (receipt?.key !== `subagent:${id}`) continue;
    return (
      receipt.v === 1 &&
      receipt.update?.kind === "subagent" &&
      receipt.update.id === id &&
      receipt.update.completion === true &&
      (receipt.state === "delivered" || receipt.state === "consumed")
    );
  }
  return false;
}

const taskOutcome = (value: unknown, criteria: string[]) => {
  try {
    return validateTaskOutcome(value, criteria);
  } catch {
    return undefined;
  }
};
const reportText = (child: Child, report: any) => {
  const assistant = messageText(report.assistant).trim();
  const primary =
    assistant || (child.reportOutcome as any)?.summary || (child.lastOutcome as any)?.summary || "";
  const sections = [
    primary,
    ...(Array.isArray(report.followups) ? report.followups.map(messageText) : []),
  ];
  const result = sections
    .map((text) => (typeof text === "string" ? text.trim() : ""))
    .filter(Boolean)
    .join("\n\n");
  return (
    result ||
    (child.state === "waiting"
      ? "The worker is idle and has not reported completion. " +
        "Wait for its descendants or send a follow-up."
      : "")
  );
};
const messageText = (message: any) =>
  typeof message?.content === "string"
    ? message.content
    : (message?.content ?? [])
        .filter((p: any) => p.type === "text")
        .map((p: any) => p.text)
        .join("\n");
const response = (text: string, data: Record<string, unknown> = {}) => ({
  content: [
    {
      type: "text" as const,
      text: Buffer.from(text)
        .subarray(0, 48 * 1024)
        .toString("utf8"),
    },
  ],
  details: { tui_subagent: true, backend: "native", ...data },
});

/** Native-only durable adapter. Legacy AgentSH execution never enters here. */
/** A worker's gates with their last in-memory result. Never runs or observes anything. */
function taskChecks(
  gates: VerificationGate[],
  record?: { runs?: Array<{ status?: string; exitCode?: number | null; finishedAt?: string }> },
) {
  return gates.map((gate, index) => {
    const run = record?.runs?.[index];
    return {
      command: gate.command.slice(0, 8192),
      status: run?.status ?? "not-run",
      exitCode: run?.exitCode ?? null,
      finishedAt: run?.finishedAt ?? null,
    };
  });
}

/** An unfinished worker's checkout stays available for its next attempt (#656, #932). */
function unfinishedWorktree(c: Child): boolean {
  const state = (c.lastOutcome as { state?: string } | undefined)?.state;
  return (
    c.spec?.worktreeInfo !== undefined &&
    (state === "partial" || state === "blocked" || state === "checkpointed")
  );
}
export class TuiNativeManager {
  readonly root: string;
  readonly tmux = new TuiWorkerTmux();
  private piAutoBackend?: PiAutoGoalBackend;
  /** Pi Auto Goal status, cleanup and recovery checks. */
  get piAuto(): PiAutoGoalBackend {
    return (this.piAutoBackend ??= new PiAutoGoalBackend(this));
  }
  goalStopTimeoutMs = GOAL_STOP_TIMEOUT_MS;
  /** How long an operation waits for a reap or cancel of the same workers to finish first. */
  reapJoinMs = RESUME_JOIN_MS;
  /** How long a new attempt waits for an automatic reap of the attempt it replaces. */
  successorReapWaitMs = OBSERVATION_TIMEOUT_MS;
  private groups = new Map<string, Group>();
  private groupDiskSnapshots = new WeakMap<Group, string>();
  private cancellingChildren = new Map<string, Promise<number>>();
  private reapingChildren = new Set<string>();
  /** Settles when the automatic reap reserved in reapingChildren ends. */
  private childReaps = new Map<string, Promise<void>>();
  /** Group reaps in flight, so a second reap of the group joins the first. */
  private groupReaps = new Map<string, Promise<void>>();
  private observationEpochs = new Map<string, number>();
  /** Decides which quiet worker notes were turn-end reports. */
  private turnEndNotes = new TurnEndNotes();
  private cancelTimeoutMs = TUI_WORKER_CANCEL_TIMEOUT_MS;
  private retainedGroups = new Map<string, RetainedGroupIndex>();
  private groupIndex = new Map<string, string>();
  inventoryErrors: string[] = [];
  private savedGroups = new Map<string, string>();
  private persistenceWriter = atomicPrivateJson;
  private runWorktreeReap: typeof reapOwnedWorktrees = reapOwnedWorktrees;
  private queue: Promise<unknown> = Promise.resolve();
  /** Launch commits queue here, not behind the shared refresh queue (#896). */
  private launchQueue: Promise<unknown> = Promise.resolve();
  private descendantFlights = new Map<string, Promise<Group[]>>();
  private refreshFlight?: Promise<void>;
  private groupRefreshes = new Map<Group, Promise<void>>();
  private childLaunches = new Map<Child, Promise<void>>();
  private retentionTimer?: ReturnType<typeof setInterval>;
  private maintenanceFlight?: Promise<void>;
  private retentionFlights = new Set<Promise<string[]>>();
  private groupIndexTimer?: ReturnType<typeof setInterval>;
  private groupWatcher?: ReturnType<typeof watch>;
  private reapFlights = new Set<Promise<void>>();
  /** How long an explicit reap blocks the caller before it continues in the background. */
  private reapWaitMs = 30_000;
  private verificationObservations = new WeakMap<
    Child,
    { digest: string; manifest: string; contract: string; accepted: boolean }
  >();
  private verificationObservationTurns = new WeakMap<Child, number>();
  private failingLaunches = new WeakSet<Child>();
  private promptsAfterStartFlights = new WeakMap<Child, Promise<void>>();
  private modeQueue: Promise<unknown> = Promise.resolve();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  private reapReserved = false;
  private owner?: string;
  private notify?: (update: QuietUpdate) => boolean;
  private completionDelivered?: (id: string) => boolean;
  private reportTerminalFailure?: (message: string) => void;
  /** The last background failure reported, so a repeating one is reported once. */
  private backgroundFailure?: string;
  private foregroundWaits = new Set<string>();
  private generation = 0;
  private ownerLock?: NativeOwnerLock;
  private observerLeases = new Map<string, NativeOwnerLock>();
  private resuming = new Set<string>();
  private processToken(pid: number): string | undefined {
    return processStartToken(pid);
  }
  private initializeWorkerStore(directory: string) {
    return new TuiWorkerStore(directory, true);
  }
  groupLimit: number;
  private routingEnvironment: (model?: string) => Record<string, string>;
  private resolveRoleModel: (model: string | undefined) => string | undefined;
  private confirmAdoptedCleanup?: (
    records: Array<{ id: string; kind: "pane" | "observed" }>,
  ) => Promise<boolean>;
  private piAutoControllerReady: () => boolean;
  constructor(
    root: string,
    privateDisposition: () => Disposition,
    ready: () => boolean,
    groupLimit: number,
    routingEnvironment: (model?: string) => Record<string, string> = () => ({}),
    resolveRoleModel: (model: string | undefined) => string | undefined = (model) => model,
    confirmAdoptedCleanup?: (
      records: Array<{ id: string; kind: "pane" | "observed" }>,
    ) => Promise<boolean>,
    piAutoControllerReady: () => boolean = () => false,
  ) {
    this.routingEnvironment = routingEnvironment;
    this.resolveRoleModel = resolveRoleModel;
    this.confirmAdoptedCleanup = confirmAdoptedCleanup;
    this.piAutoControllerReady = piAutoControllerReady;
    if (!Number.isSafeInteger(groupLimit) || groupLimit < 1)
      throw new Error("Invalid shared subagent group limit");
    this.groupLimit = groupLimit;
    this.root = privateDirectory(root, true);
    privateDirectory(join(this.root, "groups"), true);
    privateDirectory(join(this.root, "workers"), true);
    this.disposition = privateDisposition;
    this.ready = ready;
    for (const name of readdirSync(join(this.root, "groups"))) {
      if (!/^subagent-job-[a-f0-9]{24}\.json$/.test(name)) continue;
      try {
        const g = readPrivateJson(join(this.root, "groups", name)) as Group;
        const persistedGroup = JSON.stringify(g);
        this.groupDiskSnapshots.set(g, persistedGroup);
        if (
          g.version !== 1 ||
          `${g.id}.json` !== name ||
          typeof g.owner !== "string" ||
          !Array.isArray(g.children) ||
          g.children.length > 8 ||
          (g.launchMode === "pi-auto-controller" &&
            (g.children.length !== 1 || g.children[0]?.spec.assignedGoal?.backend !== "pi-auto"))
        )
          throw new Error("Invalid retained group");
        if (
          g.children.some(
            (c) =>
              !/^subagent-child-[a-f0-9]{24}$/.test(c.childId) ||
              !/^subagent-task-[a-f0-9]{24}$/.test(c.taskId) ||
              (c.spec?.cleanupWorktreesOnReap !== undefined &&
                typeof c.spec.cleanupWorktreesOnReap !== "boolean") ||
              (c.spec?.automaticWorktrees !== undefined &&
                typeof c.spec.automaticWorktrees !== "boolean") ||
              !/^[a-f0-9]{64}$/.test(c.operatorCapability) ||
              (c.launchNoEffect !== undefined &&
                (c.launchNoEffect !== true || c.state !== "failed")) ||
              typeof c.directory !== "string" ||
              (c.activityCwd !== undefined &&
                (typeof c.activityCwd !== "string" || !isAbsolute(c.activityCwd))) ||
              !/^[a-f0-9]{24}$/.test(basename(c.directory)) ||
              c.directory !== join(this.root, "workers", basename(c.directory)),
          )
        )
          throw new Error("Invalid retained child");
        const retained = this.canEvictRetainedGroup(g);
        this.restoreGroup(g);
        this.groups.set(g.id, g);
        this.groupIndex.set(g.id, g.owner);
        if (retained) this.indexRetainedGroup(g);
        // Seed the persistence baseline from disk so constructor normalization is
        // durable only when it actually changed the record.
        this.savedGroups.set(g.id, persistedGroup);
      } catch {
        this.inventoryErrors.push(
          name,
        ); /* Invalid records never authorize launch/control/deletion. */
      }
    }
    for (const [id, group] of this.groups) {
      if (!this.retainedGroups.has(id)) continue;
      this.groups.delete(id);
      this.savedGroups.delete(id);
    }
  }
  disposition: () => Disposition;
  private ready: () => boolean;
  private launchReady(assignment?: ManagedGoalAssignment): boolean {
    return this.disposition() === "full" && assignment?.backend === "pi-auto"
      ? this.piAutoControllerReady()
      : this.ready();
  }
  private workerLaunchContract(assignment?: ManagedGoalAssignment) {
    const disposition = this.disposition();
    if (disposition === "full")
      return piAutoControllerLaunchContract(disposition, assignment, this.piAutoControllerReady());
    return tuiWorkerLaunchContract(disposition);
  }
  private restoreGroup(group: Group): void {
    const ownerLiveness = group.reapingOwner
      ? this.ownerProcessLiveness(group.reapingOwner)
      : "legacy";
    if (
      !lifecycleDecision(
        {
          type: "restoreReapingFence",
          reaping: group.reaping === true,
          ownerLiveness,
        },
        { kind: "group", reaping: group.reaping === true },
      )
    ) {
      delete group.reaping;
      delete group.reapingOwner;
      delete group.reapingToken;
    }
    for (const child of group.children) {
      if (child.resolvedTask !== undefined && typeof child.resolvedTask !== "string")
        throw new Error("Invalid saved resolved task");
      restoreLaunchRecord(
        child,
        group.parentOwnerToken || "legacy",
        Date.now() + LAUNCH_DEADLINE_MS,
        child.state === "launching",
      );
      if (
        child.promptsAfterStart !== undefined &&
        (!Array.isArray(child.promptsAfterStart) ||
          child.promptsAfterStart.length > MAX_HELD_PROMPTS ||
          child.promptsAfterStart.some(
            (prompt) =>
              !prompt ||
              typeof prompt.id !== "string" ||
              !/^[a-f0-9]{24}$/.test(prompt.id) ||
              typeof prompt.message !== "string" ||
              Buffer.byteLength(prompt.message) > TUI_WORKER_MAX_MESSAGE_BYTES,
          ))
      )
        throw new Error("Invalid saved startup prompts");
      child.spec.cleanupWorktreesOnReap ??= false;
      child.spec.automaticWorktrees ??= false;
      child.spec.acceptanceRevision ??= 1;
      validateAcceptance(child.spec.acceptance);
      if (
        (child.acceptanceAmendments !== undefined &&
          (!Array.isArray(child.acceptanceAmendments) ||
            child.acceptanceAmendments.length > 1000 ||
            child.acceptanceAmendments.some(
              (amendment, index) =>
                !amendment ||
                amendment.revision !== index + 2 ||
                !Array.isArray(amendment.previous) ||
                !Array.isArray(amendment.acceptance) ||
                !amendment.reason?.trim() ||
                Buffer.byteLength(amendment.reason) > 1000 ||
                !/^[a-f0-9]{32}$/.test(amendment.workerEpoch) ||
                !Number.isSafeInteger(amendment.attempt) ||
                typeof amendment.requestId !== "string" ||
                typeof amendment.at !== "string" ||
                !Number.isFinite(Date.parse(amendment.at)) ||
                !validateAcceptance(amendment.previous).length ||
                !validateAcceptance(amendment.acceptance).length,
            ))) ||
        (child.acceptanceAmendments?.length ?? 0) + 1 !== child.spec.acceptanceRevision
      )
        throw new Error("Invalid retained acceptance amendment audit");
      if (
        child.cleanupRequests !== undefined &&
        (!child.cleanupRequests ||
          typeof child.cleanupRequests !== "object" ||
          Array.isArray(child.cleanupRequests) ||
          Object.entries(child.cleanupRequests).some(
            ([operation, request]) =>
              !["cancel", "prepare_reap"].includes(operation) ||
              !request ||
              typeof request.operationKey !== "string" ||
              !request.operationKey.trim() ||
              Buffer.byteLength(request.operationKey) > 128 ||
              typeof request.logicalRequestId !== "string" ||
              !request.logicalRequestId.trim() ||
              Buffer.byteLength(request.logicalRequestId) > 128 ||
              typeof request.requestId !== "string" ||
              !/^[a-zA-Z0-9._:-]{1,128}$/.test(request.requestId) ||
              !/^[a-f0-9]{32}$/.test(request.workerEpoch) ||
              !Number.isSafeInteger(request.attempt) ||
              request.attempt < 1 ||
              typeof request.settled !== "boolean",
          ))
      )
        throw new Error("Invalid retained cleanup request identity");
      if (
        child.pendingAcceptanceAmendment !== undefined &&
        (!child.pendingAcceptanceAmendment ||
          child.pendingAcceptanceAmendment.expectedRevision !== child.spec.acceptanceRevision ||
          child.pendingAcceptanceAmendment.revision !== child.spec.acceptanceRevision + 1 ||
          child.pendingAcceptanceAmendment.attempt !== (child.attempt ?? 1) ||
          !/^[a-f0-9]{32}$/.test(child.pendingAcceptanceAmendment.workerEpoch) ||
          child.pendingAcceptanceAmendment.requestId !==
            `acceptance-amend:${child.childId}:${child.pendingAcceptanceAmendment.revision}` ||
          !child.pendingAcceptanceAmendment.reason.trim() ||
          Buffer.byteLength(child.pendingAcceptanceAmendment.reason) > 1000 ||
          !validateAcceptance(child.pendingAcceptanceAmendment.acceptance).length ||
          child.pendingAcceptanceAmendment.acceptance.some(
            (criterion) => !validateAcceptance(child.spec.acceptance).includes(criterion),
          ))
      )
        throw new Error("Invalid retained pending acceptance amendment");
      if (
        child.historicalReports !== undefined &&
        (!Array.isArray(child.historicalReports) ||
          child.historicalReports.length > 1000 ||
          child.historicalReports.some((path) => typeof path !== "string"))
      )
        throw new Error("Invalid retained historical reports");
      if (
        child.historicalOutcomes !== undefined &&
        (!Array.isArray(child.historicalOutcomes) || child.historicalOutcomes.length > 16)
      )
        throw new Error("Invalid retained historical outcomes");
      if (child.terminalNotification === undefined)
        child.terminalNotification = active(child) ? "" : terminalToken(child);
      if (child.spec.verification?.length) {
        if (child.historicalVerification)
          child.historicalVerification = {
            ...(child.historicalVerification as object),
            provenance: "retained-unverified",
            last_observed_status: undefined,
          };
        this.invalidateVerification(
          child,
          "interrupted",
          "Manager restored from disk. Fresh worker observation required",
        );
      }
    }
  }
  private save(g: Group, expectedSnapshot?: string) {
    const file = join(this.root, "groups", `${g.id}.json`);
    const text = JSON.stringify(g);
    if (g.owner !== this.owner) {
      const baseline = expectedSnapshot ?? this.groupDiskSnapshots.get(g);
      if (baseline === undefined) throw new Error("Foreign group snapshot is unavailable");
      const current = this.readGroupFromDisk(g.id);
      if (JSON.stringify(current) !== baseline)
        throw new Error("Foreign group changed before persistence");
      if (text === baseline) {
        this.savedGroups.set(g.id, text);
        this.groupDiskSnapshots.set(g, text);
        return;
      }
      this.persistenceWriter(file, g);
      this.savedGroups.set(g.id, text);
      this.groupDiskSnapshots.set(g, text);
      this.groupIndex.set(g.id, g.owner);
      if (this.canEvictRetainedGroup(g)) {
        this.indexRetainedGroup(g);
        if (g.owner !== this.owner) {
          this.groups.delete(g.id);
          this.savedGroups.delete(g.id);
        }
      } else this.retainedGroups.delete(g.id);
      return;
    }
    if (this.savedGroups.get(g.id) === text) {
      this.groupDiskSnapshots.set(g, text);
      return;
    }
    this.refuseStaleOwnWrite(g, expectedSnapshot);
    this.persistenceWriter(file, g);
    this.savedGroups.set(g.id, text);
    this.groupDiskSnapshots.set(g, text);
    this.groupIndex.set(g.id, g.owner);
    if (this.canEvictRetainedGroup(g)) {
      this.indexRetainedGroup(g);
      if (g.owner !== this.owner) {
        this.groups.delete(g.id);
        this.savedGroups.delete(g.id);
      }
    } else this.retainedGroups.delete(g.id);
  }
  /**
   * Another process of the same session (the terminal and the Paseo side) may have written this
   * group since this process last read or wrote it. Writing the in-memory copy would undo that
   * change, so adopt the newer file and make the caller retry instead (#666).
   */
  private refuseStaleOwnWrite(g: Group, expectedSnapshot?: string): void {
    const known = expectedSnapshot ?? this.groupDiskSnapshots.get(g) ?? this.savedGroups.get(g.id);
    if (known === undefined) return;
    let current: Group;
    try {
      current = readPrivateJson(join(this.root, "groups", `${g.id}.json`)) as Group;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const currentText = JSON.stringify(current);
    if (currentText === known) return;
    if (current.id !== g.id || current.owner !== g.owner)
      throw new Error("Group identity changed on disk. Refusing to overwrite it");
    for (const key of Object.keys(g)) delete (g as any)[key];
    Object.assign(g, current);
    this.savedGroups.set(g.id, currentText);
    this.groupDiskSnapshots.set(g, currentText);
    throw new Error(
      `Group ${g.id} changed on disk since this process read it. Reloaded it. Retry the operation`,
    );
  }
  private reapingCompletionPath(groupId: string, token: string): string {
    if (!/^subagent-job-[a-f0-9]{24}$/.test(groupId) || !/^[a-f0-9]{24}$/.test(token))
      throw new Error("Invalid reaping completion identity");
    return join(this.root, "groups", `.reap-complete-${groupId}-${token}.json`);
  }
  private publishReapingCompletion(group: Group): void {
    const token = group.reapingToken;
    if (!token) return;
    const current = this.readGroupFromDisk(group.id);
    if (
      !current ||
      current.owner !== group.owner ||
      current.reaping !== true ||
      current.reapingToken !== token
    )
      return;
    atomicPrivateJson(this.reapingCompletionPath(group.id, token), {
      version: 1,
      owner: group.owner,
      groupId: group.id,
      token,
    });
  }
  private resolveReapingCompletions(owner: string): void {
    if (this.owner !== owner || !this.holdsOwnLease(owner)) return;
    for (const group of this.groups.values()) {
      const token = group.reapingToken;
      if (group.owner !== owner || group.reaping !== true || !token) continue;
      const path = this.reapingCompletionPath(group.id, token);
      let completion: any;
      try {
        completion = readPrivateJson(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (
        completion.version !== 1 ||
        completion.owner !== owner ||
        completion.groupId !== group.id ||
        completion.token !== token
      )
        continue;
      if (
        lifecycleDecision(
          {
            type: "restoreReapingFence",
            reaping: group.reaping === true,
            ownerLiveness: "completed",
          },
          { kind: "group", reaping: group.reaping === true },
        )
      )
        continue;
      delete group.reaping;
      delete group.reapingOwner;
      delete group.reapingToken;
      this.save(group);
      unlinkSync(path);
    }
  }
  private canEvictRetainedGroup(group: Group): boolean {
    if (!evictableRetainedGroup(group)) return false;
    for (const child of group.children) {
      if (this.reapingChildren.has(child.childId)) return false;
      if (
        child.started &&
        !child.report &&
        !child.error &&
        !["cancelled", "failed", "lost"].includes(child.state)
      )
        return false;
      if (child.report) {
        try {
          this.retainedArtifact(child, child.report, "report");
        } catch {
          return false;
        }
      }
    }
    return true;
  }
  private indexRetainedGroup(group: Group) {
    this.retainedGroups.set(group.id, {
      owner: group.owner,
      children: group.children.map(
        ({ childId, taskId, attempt, launchNoEffect, reaped, state }) => ({
          childId,
          taskId,
          attempt: attempt ?? 1,
          state,
          ...(launchNoEffect ? { launchNoEffect } : {}),
          ...(reaped ? { reaped } : {}),
        }),
      ),
    });
  }
  private loadRetainedGroup(id: string): Group | undefined {
    const indexed = this.retainedGroups.get(id);
    if (!indexed) return this.groups.get(id);
    const current = this.groups.get(id);
    if (current && current.owner === this.owner && current.owner === indexed.owner) return current;
    const group = readPrivateJson(join(this.root, "groups", `${id}.json`)) as Group;
    if (
      group.version !== 1 ||
      group.id !== id ||
      !/^subagent-job-[a-f0-9]{24}$/.test(group.id) ||
      group.owner !== indexed.owner ||
      !Array.isArray(group.children) ||
      !this.canEvictRetainedGroup(group) ||
      group.children.length !== indexed.children.length ||
      group.children.some(
        (child, index) =>
          child.childId !== indexed.children[index].childId ||
          child.taskId !== indexed.children[index].taskId ||
          (child.attempt ?? 1) !== indexed.children[index].attempt ||
          child.launchNoEffect !== indexed.children[index].launchNoEffect ||
          !/^subagent-child-[a-f0-9]{24}$/.test(child.childId) ||
          !/^subagent-task-[a-f0-9]{24}$/.test(child.taskId) ||
          !/^[a-f0-9]{64}$/.test(child.operatorCapability) ||
          !/^[a-f0-9]{24}$/.test(basename(child.directory)) ||
          child.directory !== join(this.root, "workers", basename(child.directory)),
      )
    )
      throw new Error("Retained subagent group identity changed");
    const persisted = JSON.stringify(group);
    this.restoreGroup(group);
    this.groups.set(id, group);
    this.savedGroups.set(id, persisted);
    return group;
  }
  private loadRetainedGroups(owner?: string): void {
    for (const [id, group] of this.retainedGroups) {
      if (owner !== undefined && group.owner !== owner) continue;
      this.loadRetainedGroup(id);
    }
  }
  private loadRetainedTaskHistory(owner: string, taskId: string) {
    for (const [id, group] of this.retainedGroups) {
      if (group.owner === owner && group.children.some((child) => child.taskId === taskId))
        this.loadRetainedGroup(id);
    }
  }
  private loadRetainedTarget(owner: string, params: any) {
    if (typeof params.job_id === "string") {
      if (this.retainedGroups.get(params.job_id)?.owner === owner)
        this.loadRetainedGroup(params.job_id);
      return;
    }
    const target = params.child_id ?? params.task_id;
    if (typeof target !== "string") return;
    let selected: { id: string; attempt: number } | undefined;
    for (const [id, group] of this.retainedGroups) {
      if (group.owner !== owner) continue;
      for (const child of group.children) {
        if (child.childId !== target && child.taskId !== target) continue;
        if (child.childId === target) {
          selected = { id, attempt: child.attempt };
          break;
        }
        if (!selected || child.attempt > selected.attempt)
          selected = { id, attempt: child.attempt };
      }
      if (selected && group.children.some((child) => child.childId === target)) break;
    }
    if (selected) this.loadRetainedGroup(selected.id);
  }
  private evictRetainedGroups(owner: string) {
    for (const [id, group] of this.groups) {
      if (group.owner !== owner || !this.canEvictRetainedGroup(group)) continue;
      this.indexRetainedGroup(group);
      this.groups.delete(id);
      this.savedGroups.delete(id);
    }
  }
  private forgetGroup(id: string): void {
    this.groups.delete(id);
    this.savedGroups.delete(id);
    this.retainedGroups.delete(id);
    this.groupIndex.delete(id);
  }
  private readGroupFromDisk(id: string): Group {
    const group = readPrivateJson(join(this.root, "groups", `${id}.json`)) as Group;
    if (
      group.version !== 1 ||
      group.id !== id ||
      !/^subagent-job-[a-f0-9]{24}$/.test(group.id) ||
      typeof group.owner !== "string" ||
      (this.groupIndex.get(id) !== undefined && this.groupIndex.get(id) !== group.owner) ||
      !Array.isArray(group.children) ||
      group.children.length > 8 ||
      group.children.some(
        (child) =>
          !/^subagent-child-[a-f0-9]{24}$/.test(child.childId) ||
          !/^subagent-task-[a-f0-9]{24}$/.test(child.taskId) ||
          !/^[a-f0-9]{64}$/.test(child.operatorCapability) ||
          (child.launchNoEffect !== undefined &&
            (child.launchNoEffect !== true || child.state !== "failed")) ||
          !/^[a-f0-9]{24}$/.test(basename(child.directory)) ||
          child.directory !== join(this.root, "workers", basename(child.directory)),
      )
    )
      throw new Error("Invalid retained group identity");
    this.groupDiskSnapshots.set(group, JSON.stringify(group));
    return group;
  }
  private refreshGroupIndexEntry(name: string) {
    if (!/^subagent-job-[a-f0-9]{24}\.json$/.test(name)) return;
    const id = name.slice(0, -5);
    try {
      const group = this.readGroupFromDisk(id);
      this.groupIndex.set(id, group.owner);
      if (this.canEvictRetainedGroup(group)) {
        this.indexRetainedGroup(group);
        if (group.owner !== this.owner && this.groups.get(id)?.owner === group.owner) {
          this.groups.delete(id);
          this.savedGroups.delete(id);
        }
      } else {
        this.retainedGroups.delete(id);
      }
      return group;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") this.forgetGroup(id);
      else if (!this.inventoryErrors.includes(name)) this.inventoryErrors.push(name);
    }
  }
  private refreshGroupIndex(): GroupInventory {
    const inventory: GroupInventory = new Map();
    const directory = join(this.root, "groups");
    const names = readdirSync(directory).filter((name) =>
      /^subagent-job-[a-f0-9]{24}\.json$/.test(name),
    );
    const present = new Set(names.map((name) => name.slice(0, -5)));
    for (const id of this.groupIndex.keys()) if (!present.has(id)) this.forgetGroup(id);
    for (const name of names) {
      const group = this.refreshGroupIndexEntry(name);
      if (group) inventory.set(group.id, group);
    }
    return inventory;
  }
  /** Safety boundaries discover new identities without rereading unchanged unrelated groups. */
  private discoverNewGroups(inventory: GroupInventory): void {
    const names = readdirSync(join(this.root, "groups")).filter((name) =>
      /^subagent-job-[a-f0-9]{24}\.json$/.test(name),
    );
    const present = new Set(names.map((name) => name.slice(0, -5)));
    for (const id of this.groupIndex.keys())
      if (!present.has(id)) {
        this.forgetGroup(id);
        inventory.delete(id);
      }
    for (const name of names) {
      if (inventory.has(name.slice(0, -5))) continue;
      const group = this.refreshGroupIndexEntry(name);
      if (group) inventory.set(group.id, group);
    }
  }
  /** Replace the constructor snapshot only after this session owns its scheduler lease. */
  private reloadOwnedGroups(owner: string): void {
    this.refreshGroupIndex();
    for (const [id, group] of this.groups) {
      if (group.owner !== owner) continue;
      this.groups.delete(id);
      this.savedGroups.delete(id);
      this.retainedGroups.delete(id);
    }
    for (const [id, indexedOwner] of this.groupIndex) {
      if (indexedOwner !== owner) continue;
      const group = this.readGroupFromDisk(id);
      const persisted = JSON.stringify(group);
      const retained = this.canEvictRetainedGroup(group);
      this.restoreGroup(group);
      this.groups.set(id, group);
      this.savedGroups.set(id, persisted);
      if (retained) {
        this.indexRetainedGroup(group);
        this.groups.delete(id);
        this.savedGroups.delete(id);
      } else {
        this.retainedGroups.delete(id);
      }
    }
  }
  private watchGroupIndex() {
    this.groupWatcher?.close();
    try {
      this.groupWatcher = watch(join(this.root, "groups"), (_event, filename) => {
        if (this.closed) return;
        if (!filename) {
          try {
            this.refreshGroupIndex();
          } catch {}
          return;
        }
        this.refreshGroupIndexEntry(String(filename));
      });
      // Like the manager's timers, the index watcher must not keep the process alive.
      this.groupWatcher.unref?.();
      this.groupWatcher.on("error", () => {
        this.groupWatcher?.close();
        this.groupWatcher = undefined;
      });
    } catch {
      this.groupWatcher = undefined;
    }
    if (this.groupIndexTimer) clearInterval(this.groupIndexTimer);
    this.groupIndexTimer = setInterval(() => {
      if (this.closed) return;
      try {
        this.refreshGroupIndex();
      } catch {}
    }, 60_000);
    this.groupIndexTimer.unref?.();
  }
  /** Runs after the queued operations. With `what`, it gives up with a plain error when it can't
   * start within BOUNDED_REFRESH_MS, and then never runs. */
  private serial<T>(run: () => Promise<T>, what?: string): Promise<T> {
    if (!what) {
      const next = this.queue.catch(() => undefined).then(run);
      this.queue = next;
      return next;
    }
    const gate = deadlineSignal(
      BOUNDED_REFRESH_MS,
      what,
      "Other subagent operations hold the queue. Check subagent operation=list and retry.",
    );
    let started = false;
    const next = this.queue
      .catch(() => undefined)
      .then(() => {
        gate.dispose();
        if (gate.signal.aborted) throw gate.signal.reason;
        started = true;
        return run();
      });
    this.queue = next;
    return new Promise<T>((resolve, reject) => {
      gate.signal.addEventListener("abort", () => !started && reject(gate.signal.reason), {
        once: true,
      });
      next.then(resolve, reject);
    });
  }
  /** Orders launch commits with each other, cleanup reservation and shutdown. */
  private launchSerial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.launchQueue.catch(() => undefined).then(run);
    this.launchQueue = next;
    return next;
  }
  /** Why a launch can't go ahead, as a sentence. */
  private launchStopCause(signal?: AbortSignal): string {
    if (signal?.aborted) return "The launch request was cancelled.";
    if (this.closed) return "This Pi session is shutting down.";
    if (this.reapReserved) return "Subagent cleanup is in progress.";
    return "The subagent session changed.";
  }
  private ownerLockPath(owner: string): string {
    return join(
      this.root,
      `owner-${createHash("sha256").update(owner).digest("hex").slice(0, 32)}.lock`,
    );
  }
  private ownerRecord(owner: string, purpose: "scheduler" | "reconciliation" = "scheduler") {
    return {
      ...processOwnerIdentity(),
      ownerKey: basename(this.ownerLockPath(owner)).slice("owner-".length, -".lock".length),
      purpose,
      nonce: randomBytes(16).toString("hex"),
    };
  }
  private ownerProcessLiveness(record: any) {
    return processOwnerLiveness(record, this.ownerRecordEnvironment(), (pid) =>
      this.processToken(pid),
    );
  }
  private ownerRecordEnvironment() {
    return processOwnerEnvironment();
  }
  private ownerLockSnapshot(lock: string): { name: string; record: any; contents: string } {
    const info = lstatSync(lock);
    leaseDecision(unownedLease, {
      type: "directory",
      directory: info.isDirectory(),
      symbolic: info.isSymbolicLink(),
    });
    privateDirectory(lock);
    const names = readdirSync(lock);
    leaseDecision(unownedLease, {
      type: "entries",
      names,
    });
    const path = join(lock, names[0]);
    const record = readPrivateJson(path) as any;
    const contents = readFileSync(path, "utf8");
    leaseDecision(unownedLease, {
      type: "identity",
      ownerKey: record.ownerKey,
      expectedOwnerKey: basename(lock).slice("owner-".length, -".lock".length),
      nonce: record.nonce,
      ownerFile: names[0],
    });
    return { name: names[0], record, contents };
  }
  private publishOwnerCandidate(candidate: string, lock: string): void {
    renameSync(candidate, lock);
  }
  private tryOwnerLease(
    owner: string,
    purpose: "scheduler" | "reconciliation" = "scheduler",
  ): NativeOwnerLock | undefined {
    const lock = this.ownerLockPath(owner);
    let state = unownedLease;
    for (;;) {
      const acquisition = leaseDecision(state, { type: "acquire" });
      state = acquisition.state;
      if (acquisition.effect === "refuse") return;
      const candidate = join(this.root, `.owner-candidate-${randomBytes(16).toString("hex")}`);
      const record = this.ownerRecord(owner, purpose);
      const ownerFile = `owner-${record.nonce}`;
      mkdirSync(candidate, { mode: 0o700 });
      writeFileSync(join(candidate, ownerFile), `${JSON.stringify(record)}\n`, {
        flag: "wx",
        mode: 0o600,
      });
      const contents = `${JSON.stringify(record)}\n`;
      let success = false;
      let published: { name: string; contents: string } | undefined;
      let missing = false;
      try {
        this.publishOwnerCandidate(candidate, lock);
        success = true;
      } catch (error) {
        rmSync(candidate, { recursive: true, force: true });
        try {
          published = this.ownerLockSnapshot(lock);
        } catch {}
        missing = (error as NodeJS.ErrnoException).code === "ENOENT" || !existsSync(lock);
      }
      const publication = leaseDecision(state, {
        type: "published",
        success,
        candidate: { name: ownerFile, contents },
        published,
        missing,
      });
      state = publication.state;
      if (publication.effect === "acquired") return { owner, lock, ownerFile, contents };
      if (publication.effect === "retry") continue;
      const legacy = this.legacyOwnerLock(lock);
      if (legacy !== undefined) {
        const inspection = leaseDecision(state, {
          type: "inspect",
          format: legacy ? "legacy" : "unsafe",
          liveness: legacy ? this.legacyOwnerLiveness(legacy.record) : "unknown",
        });
        state = inspection.state;
        if (inspection.effect === "refuse") return;
        this.retireLegacyOwnerLock(lock, legacy!.contents);
        continue;
      }
      let prior: { name: string; record: any; contents: string } | undefined;
      try {
        prior = this.ownerLockSnapshot(lock);
      } catch {}
      const inspection = leaseDecision(state, {
        type: "inspect",
        format: prior ? "directory" : "unsafe",
        liveness: prior ? this.ownerProcessLiveness(prior.record) : "unknown",
      });
      state = inspection.state;
      if (inspection.effect === "refuse") return;
      let observed: string | undefined;
      try {
        observed = readFileSync(join(lock, prior!.name), "utf8");
      } catch {}
      if (
        leaseDecision(state, { type: "retire", expected: prior!.contents, observed }).effect ===
        "retry"
      )
        continue;
      if (!prior) throw new Error("Missing observed owner");
      const retired = join(this.root, `.owner-retired-${prior.record.nonce}`);
      try {
        renameSync(join(lock, prior.name), retired);
      } catch {
        continue;
      }
      try {
        rmdirSync(lock);
      } catch {
        try {
          unlinkSync(retired);
        } catch {}
        continue;
      }
      try {
        unlinkSync(retired);
      } catch {}
    }
  }
  /** Owner locks written before the directory format were a JSON file of {pid, token}.
   * Returns undefined when the lock is not such a file and null when the file is unreadable. */
  private legacyOwnerLock(lock: string): { record: any; contents: string } | null | undefined {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(lock);
    } catch {
      return undefined;
    }
    if (!info.isFile()) return undefined;
    try {
      const contents = readFileSync(lock, "utf8");
      return { record: JSON.parse(contents), contents };
    } catch {
      return null;
    }
  }
  /** The rule the file format used: the owner is gone once its process token no longer matches. */
  private legacyOwnerLiveness(record: any): "alive" | "dead" | "unknown" {
    if (leaseDecision(unownedLease, { type: "legacy-record", record }).effect === "refuse")
      return "unknown";
    return leaseDecision(unownedLease, {
      type: "legacy-token",
      expected: record.token,
      observed: this.processToken(record.pid),
    }).effect === "refuse"
      ? "alive"
      : "dead";
  }
  /** Removes a dead legacy lock, restoring it if another writer replaced it in between. */
  private retireLegacyOwnerLock(lock: string, contents: string): void {
    const retired = join(this.root, `.owner-retired-${randomBytes(16).toString("hex")}`);
    try {
      renameSync(lock, retired);
    } catch {
      return;
    }
    let moved = "";
    try {
      moved = readFileSync(retired, "utf8");
    } catch {}
    if (
      leaseDecision(unownedLease, { type: "legacy-moved", expected: contents, observed: moved })
        .effect === "restore-legacy"
    ) {
      try {
        linkSync(retired, lock);
      } catch {}
    }
    try {
      unlinkSync(retired);
    } catch {}
  }
  private localReconciliationLease(owner: string): boolean {
    try {
      const snapshot = this.ownerLockSnapshot(this.ownerLockPath(owner));
      return (
        snapshot.record.purpose === "reconciliation" &&
        snapshot.record.pid !== process.pid &&
        this.ownerProcessLiveness(snapshot.record) === "alive"
      );
    } catch {
      return false;
    }
  }
  private acquireSchedulerLease(owner: string): NativeOwnerLock | undefined {
    let lease = this.tryOwnerLease(owner);
    if (lease) return lease;
    // The reconciliation lease may be released between the failed attempt and this check.
    // Once it is gone, the lock may be free, so try once more before giving up.
    if (!this.localReconciliationLease(owner)) return this.tryOwnerLease(owner);
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      lease = this.tryOwnerLease(owner);
      if (lease) return lease;
      if (!this.localReconciliationLease(owner)) return this.tryOwnerLease(owner);
    }
    return;
  }
  private releaseOwnerLease(lease: NativeOwnerLock): void {
    const ownerPath = join(lease.lock, lease.ownerFile);
    const retired = join(this.root, `.owner-retired-${lease.ownerFile.slice("owner-".length)}`);
    leaseDecision(
      { phase: "owned", attempts: 0 },
      {
        type: "release",
        expected: lease.contents,
        observed: readFileSync(ownerPath, "utf8"),
      },
    );
    renameSync(ownerPath, retired);
    try {
      rmdirSync(lease.lock);
    } catch (error) {
      try {
        unlinkSync(retired);
      } catch {}
      // Retirement released our lease. A successor may have replaced the empty directory
      // and may already have released it too. Never retry removal against its generation.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error;
    }
    try {
      unlinkSync(retired);
    } catch {}
  }
  activate(
    owner: string,
    notify?: (update: QuietUpdate) => boolean,
    reportTerminalFailure?: (message: string) => void,
    completionDelivered?: (id: string) => boolean,
  ): void {
    this.reportTerminalFailure = reportTerminalFailure;
    this.completionDelivered = completionDelivered;
    const lease = this.acquireSchedulerLease(owner);
    if (!lease) {
      this.closed = true;
      throw new Error(
        "Another live parent owns this session's TUI scheduler. Refusing concurrent writers",
      );
    }
    this.ownerLock = lease;
    this.owner = owner;
    this.reloadOwnedGroups(owner);
    this.resolveReapingCompletions(owner);
    this.notify = notify;
    this.watchGroupIndex();
    // Restore fail-closed suppression synchronously, before quiet-state timers
    // can dispatch an older receipt after a parent restart/reload.
    for (const g of this.groups.values())
      if (g.owner === owner)
        for (const c of g.children) {
          if (Number.isSafeInteger(c.pendingActivitySequence) && c.pendingActivitySequence! >= 0)
            this.notifyActivity(g, c, c.pendingActivitySequence!);
        }
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => this.backgroundRefresh(owner), 1000);
    this.timer.unref?.();
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    const maintenance = () => {
      if (this.closed || this.maintenanceFlight) return;
      const flight = this.cleanupExpiredGroups()
        .catch((error) => this.reportBackgroundFailure("Cleaning up expired worker groups", error))
        .then(() => {
          if (!this.closed) return this.reapDeadOwnerGroups(owner);
        })
        .catch((error) => this.reportBackgroundFailure("Reaping dead owners' workers", error))
        .finally(() => {
          if (this.maintenanceFlight === flight) this.maintenanceFlight = undefined;
        });
      this.maintenanceFlight = flight;
    };
    this.retentionTimer = setInterval(maintenance, 6 * 60 * 60 * 1000);
    this.retentionTimer.unref?.();
    maintenance();
    this.backgroundRefresh(owner);
  }
  /** A refresh nobody waits for. It retries every second, and a new failure is reported once. */
  private backgroundRefresh(owner: string): void {
    if (this.closed) return;
    void this.refresh(owner).then(
      () => (this.backgroundFailure = undefined),
      (error) => this.reportBackgroundFailure("Refreshing workers", error),
    );
  }
  private reportBackgroundFailure(what: string, error: unknown): void {
    const cause = error instanceof Error ? error.message : String(error);
    const message = `${what} failed and is retried. ${cause}`;
    if (this.backgroundFailure === message) return;
    this.backgroundFailure = message;
    try {
      this.reportTerminalFailure?.(message.slice(0, 1000));
    } catch {
      /* The message stays in backgroundFailure for the next attempt. */
    }
  }
  private liveOperatorMode(owner: string): boolean {
    const service = (globalThis as any).__PAE_PERMISSION_GATE_OPERATOR_V1__;
    if (service?.version !== 1 || typeof service.status !== "function")
      throw new Error("Live parent operator authority unavailable");
    const status = service.status(owner);
    if (status?.sessionId !== owner || typeof status.enabled !== "boolean")
      throw new Error("Invalid live parent operator mode");
    return status.enabled;
  }
  private sendMode(g: Group, c: Child, m: TuiWorkerManifest, requestId?: string): Promise<void> {
    // Pi Auto sandbox authority is VM/receipt-bound, never the native guard toggle.
    if (m.assignedGoal?.backend === "pi-auto") {
      if (!isPiAutoGoalManagedLaunch(m))
        return Promise.reject(new Error("Pi Auto managed launch binding is unverifiable"));
      return Promise.resolve();
    }
    const next = this.modeQueue
      .catch(() => undefined)
      .then(async () => {
        // Disk state is observational only: especially after restart it cannot
        // authorize prompts-off for a new/pending child or a resumed attempt.
        const enabled = this.liveOperatorMode(g.owner);
        g.operatorEnabled = enabled;
        this.save(g);
        const applied = await applyTuiWorkerOperatorMode(
          m,
          c.operatorCapability,
          enabled,
          requestId,
        );
        if (!applied.ok) throw new Error(`Child operator mode rejected: ${applied.code}`);
      });
    this.modeQueue = next;
    return next;
  }
  async shutdown(cancelForeground: boolean): Promise<void> {
    this.closed = true;
    this.generation++;
    if (this.timer) clearInterval(this.timer);
    if (this.retentionTimer) clearInterval(this.retentionTimer);
    if (this.groupIndexTimer) clearInterval(this.groupIndexTimer);
    this.groupWatcher?.close();
    this.groupWatcher = undefined;
    await this.maintenanceFlight?.catch(() => undefined);
    await Promise.allSettled([...this.descendantFlights.values()]);
    await this.launchQueue.catch(() => undefined);
    await this.queue.catch(() => undefined);
    await this.refreshFlight?.catch(() => undefined);
    await Promise.allSettled([...this.groupRefreshes.values()]);
    await Promise.allSettled([...this.childLaunches.values()]);
    while (this.reapFlights.size) await Promise.allSettled([...this.reapFlights]);
    while (this.retentionFlights.size) await Promise.allSettled([...this.retentionFlights]);
    await this.modeQueue.catch(() => undefined);
    if (cancelForeground && this.owner) {
      for (const g of this.groups.values())
        if (g.owner === this.owner && !g.background) await this.cancelGroup(g);
    }
    if (this.ownerLock) {
      try {
        this.releaseOwnerLease(this.ownerLock);
      } catch {}
      this.ownerLock = undefined;
    }
  }
  private canonicalTitle(c: Child): string {
    try {
      const manifest = this.manifest(c);
      if (manifest && manifest.ownerSessionId === this.owner) {
        const record = new TaskNameStore(c.directory, manifest).read(false);
        if (record) return record.displayName;
      }
    } catch {
      /* Invalid metadata cannot authorize a title or navigation. */
    }
    return (
      c.spec?.displayName ??
      canonicalSubagentName(c.spec?.task ?? "Worker", undefined, c.spec?.name)
    );
  }
  /** Native prompt non-delivery says nothing about a pi-auto bootstrap: it may
   * already own a helper, session, VM or checkout before RPC becomes ready.
   * Only the read-only preflight before group creation can certify no effect.
   */
  private launchHadNoEffect(c: Child): boolean {
    return c.spec?.assignedGoal?.backend !== "pi-auto" && launchDidNothing(c.launch);
  }
  private manifest(c: Child): TuiWorkerManifest | undefined {
    try {
      const m = new TuiWorkerStore(c.directory).readManifest();
      if (m.childId !== c.childId || m.taskId !== c.taskId)
        throw new Error("Worker identity mismatch");
      if (c.activityCwd !== undefined && m.activityCwd !== c.activityCwd)
        throw new Error("Worker launch-time checkout identity mismatch");
      if ((m.cleanupWorktreesOnReap === true) !== (c.spec.cleanupWorktreesOnReap === true))
        throw new Error("Worker trusted reap policy mismatch");
      if ((m.automaticWorktrees === true) !== (c.spec.automaticWorktrees === true))
        throw new Error("Worker trusted automatic worktree policy mismatch");
      return m;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
  private owned(owner: string, job: string): Group | undefined {
    const g = this.groups.get(job);
    if (g && g.owner !== owner) throw new Error("Subagent belongs to a different Pi session");
    return g;
  }
  private byChild(owner: string, childId: string): { group: Group; child: Child } | undefined {
    let latest: { group: Group; child: Child } | undefined;
    // Disk reload order is group-ID order, not chronology. A stable task ID
    // must resolve to its highest attempt, or resume can reuse an old number
    // and fail the canonical-name claim before the launch gate is released.
    for (const g of this.groups.values()) {
      for (const child of g.children) {
        if (child.childId !== childId && child.taskId !== childId) continue;
        if (g.owner !== owner) throw new Error("Subagent belongs to a different Pi session");
        if (child.childId === childId) return { group: g, child };
        if (child.launchNoEffect === true && child.spec?.assignedGoal?.backend !== "pi-auto")
          continue;
        if (!latest || (child.attempt ?? 1) > (latest.child.attempt ?? 1))
          latest = { group: g, child };
      }
    }
    return latest;
  }
  /** With skipStopped, a later attempt that is reaped or stopped does not supersede an
   * unreaped one. A failed Goal resume can leave such an attempt that the Goal never
   * recorded. Only a later attempt that may still run supersedes. */
  private isCurrentTaskAttempt(
    owner: string,
    group: Group,
    child: Child,
    skipStopped = false,
    recorded = false,
  ): boolean {
    const { latest, ambiguous } = this.latestTaskAttempt(owner, child, skipStopped, recorded);
    return (
      !ambiguous &&
      latest?.groupId === group.id &&
      latest.childId === child.childId &&
      latest.attempt === (child.attempt ?? 1)
    );
  }
  private latestTaskAttempt(
    owner: string,
    child: Child,
    skipStopped = false,
    recorded = false,
  ): {
    latest?: { groupId: string; childId: string; attempt: number };
    ambiguous: boolean;
  } {
    let latest: { groupId: string; childId: string; attempt: number } | undefined;
    let ambiguous = false;
    // A stopped later attempt never supersedes the attempt its Goal recorded, even once that
    // recorded attempt is reaped. A reaped attempt the Goal no longer records stays stale.
    const skipStoppedLater =
      skipStopped &&
      child.spec?.assignedGoal?.backend !== "pi-auto" &&
      (child.reaped !== true || recorded);
    const stopped = (retained: RetainedGroupIndex["children"][number]) =>
      retained.reaped === true || STOPPED_CHILD_STATES.has(retained.state ?? "pending");
    const skipped = (retained: RetainedGroupIndex["children"][number]) =>
      retained.taskId !== child.taskId ||
      (retained.launchNoEffect === true && child.spec?.assignedGoal?.backend !== "pi-auto") ||
      (skipStoppedLater && retained.childId !== child.childId && stopped(retained));
    const consider = (candidate: { id: string; children: RetainedGroupIndex["children"] }) => {
      for (const retained of candidate.children) {
        if (skipped(retained)) continue;
        const attempt = retained.attempt ?? 1;
        if (!latest || attempt > latest.attempt) {
          latest = { groupId: candidate.id, childId: retained.childId, attempt };
          ambiguous = false;
        } else if (
          attempt === latest.attempt &&
          (candidate.id !== latest.groupId || retained.childId !== latest.childId)
        ) {
          ambiguous = true;
        }
      }
    };
    const seen = new Set<string>();
    for (const [id, indexed] of this.retainedGroups) {
      if (indexed.owner !== owner) continue;
      consider({ id, children: indexed.children });
      seen.add(id);
    }
    for (const candidate of this.groups.values()) {
      if (candidate.owner !== owner || seen.has(candidate.id)) continue;
      consider({
        id: candidate.id,
        children: candidate.children.map((retained) => ({
          childId: retained.childId,
          taskId: retained.taskId,
          attempt: retained.attempt ?? 1,
          ...(retained.launchNoEffect ? { launchNoEffect: retained.launchNoEffect } : {}),
          ...(retained.reaped ? { reaped: retained.reaped } : {}),
          state: retained.state,
        })),
      });
    }
    return { latest, ambiguous };
  }
  /** Derive reachability only from validated worker identity and its exact retained
   * session header. Pane names, cwd and model-supplied owner IDs confer no authority. */
  descendantGroups(
    owner: string,
    roots?: Group[],
    verifiedOwners?: Set<string>,
    strictWorktrees = false,
    freshInventory = true,
    inventory?: GroupInventory,
  ): Group[] {
    if (freshInventory) {
      inventory ??= this.refreshGroupIndex();
      if (!roots) this.loadRetainedGroups(owner);
    }
    const result: Group[] = [];
    const seen = new Set<string>([owner]);
    const visit = (groups: Group[], depth: number) => {
      if (depth > 32) throw new Error("Subagent ancestry depth exceeds cleanup safety limit");
      for (const g of groups)
        for (const c of g.children) {
          const m = this.manifest(c);
          if (!m) {
            if (strictWorktrees && c.started)
              throw new Error(`Worktree ancestry manifest unavailable: ${g.id}/${c.childId}`);
            continue;
          }
          if (
            m.ownerSessionId !== g.owner ||
            m.groupId !== g.id ||
            m.attempt !== (c.attempt ?? 1) ||
            m.sessionFile !== join(c.directory, "session.jsonl")
          )
            throw new Error("Subagent ancestry identity mismatch");
          let sessionId: string;
          let fd: number;
          try {
            fd = openSync(m.sessionFile, constants.O_RDONLY | constants.O_NOFOLLOW);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT" && !strictWorktrees) continue;
            throw new Error(
              `Worktree ancestry session header unavailable: ${g.id}/${c.childId}: ` +
                `${String(error)}`,
            );
          }
          try {
            const bytes = Buffer.alloc(8192);
            const n = readSync(fd, bytes, 0, bytes.length, 0);
            const end = bytes.subarray(0, n).indexOf(10);
            if (end < 0) {
              if (n === bytes.length)
                throw new Error(
                  `Worktree ancestry session header exceeds safe read limit: ${g.id}/${c.childId}`,
                );
              if (strictWorktrees)
                throw new Error(
                  `Worktree ancestry session header unavailable (publication incomplete): ` +
                    `${g.id}/${c.childId}. Wait for worker startup before cleanup`,
                );
              continue; // No published identity, hence no ancestry/ownership grant.
            }
            let header: any;
            try {
              header = JSON.parse(bytes.subarray(0, end).toString("utf8"));
            } catch {
              throw new Error(`Invalid descendant session header: ${g.id}/${c.childId}`);
            }
            if (
              !header ||
              header.type !== "session" ||
              typeof header.id !== "string" ||
              !header.id ||
              header.id.length > 512
            )
              throw new Error("Invalid descendant session header");
            sessionId = header.id;
            c.workerSessionId = sessionId;
          } finally {
            closeSync(fd);
          }
          if (seen.has(sessionId)) continue;
          seen.add(sessionId);
          verifiedOwners?.add(sessionId);
          const indexed = new Map(this.groupIndex);
          for (const [id, group] of inventory ?? []) indexed.set(id, group.owner);
          const nested = [...indexed]
            .filter(([, candidateOwner]) => candidateOwner === sessionId)
            .map(([groupId]) => inventory?.get(groupId) ?? this.readGroupFromDisk(groupId))
            .filter((group): group is Group => !!group);
          result.push(...nested);
          visit(nested, depth + 1);
        }
    };
    visit(roots ?? [...this.groups.values()].filter((g) => g.owner === owner), 0);
    return result;
  }
  /** Never overwrite a live parent's scheduler state. A stopped parent's groups
   * can be reconciled under the same PID/start-token lock, without activating a scheduler. */
  private holdsOwnLease(owner: string): boolean {
    const lease = this.ownerLock;
    let observed: string | undefined;
    try {
      if (lease) observed = readFileSync(join(lease.lock, lease.ownerFile), "utf8");
    } catch {}
    return (
      leaseDecision(unownedLease, {
        type: "held",
        lease,
        owner,
        currentOwner: this.owner,
        observed,
      }).effect === "held"
    );
  }
  private ownsObserverLease(owner: string): boolean {
    const lease = this.observerLeases.get(owner);
    let observed: string | undefined;
    try {
      if (lease) observed = readFileSync(join(lease.lock, lease.ownerFile), "utf8");
    } catch {}
    return (
      leaseDecision(unownedLease, {
        type: "held",
        lease,
        owner,
        currentOwner: owner,
        observed,
      }).effect === "held"
    );
  }
  // Maintenance already retries every six hours. Deduplicate each refusal cause in memory,
  // without leaving a persistent refusal that could prevent recovery after a restart.
  private readonly deadOwnerReapFailures = new Map<string, string>();
  private async reapDeadOwnerGroups(owner: string): Promise<void> {
    if (this.closed || this.inventoryErrors.length) return;
    const refused = (id: string, error: unknown) => {
      const cause = error instanceof Error ? error.message : String(error);
      if (this.deadOwnerReapFailures.get(id) === cause) return;
      this.deadOwnerReapFailures.set(id, cause);
      try {
        this.reportTerminalFailure?.(`Dead owner cleanup was refused for ${id}. ${cause}`);
      } catch {}
    };
    try {
      const inventory = this.refreshGroupIndex();
      // Pane cleanup must visit the entire inventory, independently of the bounded history GC.
      const candidates = [...inventory.keys()].sort();
      const covered = new Set<string>();
      for (const id of candidates) {
        if (this.closed) return;
        if (covered.has(id)) continue;
        const root = inventory.get(id);
        if (
          !root ||
          root.owner === owner ||
          (await this.ownerProcessGone(root.owner, [root], inventory)) !== true ||
          this.closed
        )
          continue;
        let descendants: Group[];
        try {
          descendants = this.descendantGroups(
            root.owner,
            [root],
            undefined,
            false,
            false,
            inventory,
          );
        } catch (error) {
          refused(id, error);
          continue;
        }
        const groups = [root, ...descendants];
        groups.forEach((group) => covered.add(group.id));
        if (groups.some((group) => group.children.some((child) => this.autoReapRefused(child))))
          continue;
        let finished = true;
        for (const group of groups) {
          if (
            this.closed ||
            (await this.ownerProcessGone(group.owner, groups, inventory)) !== true
          ) {
            finished = false;
            break;
          }
          for (const child of group.children) {
            if (active(child) && (await this.processEvidence(child)) !== true) {
              finished = false;
              break;
            }
          }
          if (!finished) break;
        }
        if (finished && !this.closed) {
          try {
            const reaped = await this.reapStoppedDescendants(
              groups,
              { automatic: true, requireAll: true },
              inventory,
            );
            if (reaped) this.deadOwnerReapFailures.delete(id);
            else refused(id, new Error("Cleanup could not verify every stopped descendant"));
          } catch (error) {
            // A refused group must not block other finished owners in this pass.
            refused(id, error);
          }
        }
      }
    } catch {
      // A later maintenance pass retries the sweep.
    }
  }
  /** Resolve the exact worker process that owns a session before any dead-owner takeover. */
  private async ownerProcessGone(
    owner: string,
    groups: readonly Group[] = [],
    inventory?: GroupInventory,
  ): Promise<boolean | "unknown"> {
    try {
      inventory ??= this.refreshGroupIndex();
      const candidates = new Map(
        [...this.groups.values(), ...groups].map((group) => [group.id, group]),
      );
      for (const id of new Set([...inventory.keys(), ...this.groupIndex.keys()])) {
        if (candidates.has(id)) continue;
        const group = inventory.get(id);
        if (!group) return "unknown";
        candidates.set(id, group);
      }
      const children = [...candidates.values()]
        .flatMap((group) => group.children)
        .filter(
          (candidate) =>
            (candidate.workerSessionId ??
              (candidate.started
                ? workerSessionId(join(candidate.directory, "session.jsonl"))
                : undefined)) === owner,
        );
      if (!children.length) {
        // Root Pi owners have no worker record. Their exact saved process identities still
        // prove death, while a resumed live owner refuses the existing observer lease.
        const tokens = [...candidates.values()]
          .filter((group) => group.owner === owner)
          .map((group) => group.parentOwnerToken);
        if (!tokens.length || tokens.some((token) => !/^[1-9][0-9]*:[0-9]+$/.test(token)))
          return "unknown";
        const live = await Promise.all(
          [...new Set(tokens)].map((token) => processIsAlive(Number(token.split(":")[0]), token)),
        );
        return !live.some(Boolean);
      }
      const evidence = await Promise.all(children.map((child) => this.processEvidence(child)));
      if (evidence.some((item) => item === false)) return false;
      return evidence.every((item) => item === true) ? true : "unknown";
    } catch {
      return "unknown";
    }
  }
  private async withDeadOwnerLease(
    owner: string,
    groups: readonly Group[],
    local: () => void,
    inventory?: GroupInventory,
  ): Promise<boolean> {
    if (this.owner === owner) {
      local();
      return true;
    }
    if ((await this.ownerProcessGone(owner, groups, inventory)) !== true) return false;
    const release = this.observerLease(owner, true);
    if (!release) return false;
    try {
      local();
      return true;
    } finally {
      release();
    }
  }
  private async readRetainedResult<T>(owner: string, read: () => T): Promise<T> {
    if (this.holdsOwnLease(owner)) return read();
    return await new JobStore(this.root).withRetentionLock(async (assertOwned) => {
      await assertOwned();
      return read();
    });
  }
  private async persistDeadOwnerGroup(
    group: Group,
    related: readonly Group[] = [group],
    expectedSnapshot?: string,
    inventory?: GroupInventory,
  ) {
    if (this.owner === group.owner) {
      this.save(group);
      return true;
    }
    let saved = false;
    const acquired = await this.withDeadOwnerLease(
      group.owner,
      related,
      () => {
        const current = this.readGroupFromDisk(group.id);
        const persisted = JSON.stringify(current);
        const baseline = expectedSnapshot ?? this.groupDiskSnapshots.get(group);
        if (
          !current ||
          current.owner !== group.owner ||
          baseline === undefined ||
          persisted !== baseline
        )
          return;
        this.save(group, baseline);
        saved = true;
      },
      inventory,
    );
    return acquired && saved;
  }
  private observerLease(owner: string, ownerProcessGone: boolean): (() => void) | undefined {
    if (lifecycleDecision({ type: "schedulerLeaseAdmission", ownerProcessGone }) !== true) return;
    const lease = this.tryOwnerLease(owner, "reconciliation");
    if (!lease) return;
    leaseDecision({ phase: "owned", attempts: 0 }, { type: "observe" });
    this.observerLeases.set(owner, lease);
    return () => {
      this.releaseOwnerLease(lease);
      if (
        leaseDecision(unownedLease, {
          type: "forget-observer",
          registered: this.observerLeases.get(owner),
          released: lease,
        }).effect === "forget-observer"
      )
        this.observerLeases.delete(owner);
    };
  }
  /** Strings whose presence elsewhere pins a group. Undefined when a session id is missing. */
  private removalReferenceSet(candidate: Group): Set<string> | undefined {
    const references = new Set<string>([candidate.id]);
    for (const child of candidate.children) {
      references.add(child.childId);
      references.add(child.taskId);
      references.add(child.directory);
      references.add(join(child.directory, "session.jsonl"));
      if (child.started) {
        const sessionId =
          child.workerSessionId ?? workerSessionId(join(child.directory, "session.jsonl"));
        if (!sessionId) return;
        references.add(sessionId);
      }
    }
    return references;
  }
  private workerReferenceIndex(references: Set<string>): WorkerReferenceIndex {
    const alternatives = [...references]
      .sort((a, b) => b.length - a.length)
      .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    // The lookahead finds a match at every position, so overlapping references are all seen.
    const pattern = new RegExp(`(?=(${alternatives.join("|") || "(?!)"}))`, "g");
    return { references, pattern, directories: new Map() };
  }
  private scanWorkerReferences(directory: string, index: WorkerReferenceIndex) {
    try {
      privateDirectory(directory);
      const matches = new Set<string>();
      for (const name of readdirSync(directory)) {
        if (!name.endsWith(".json")) continue;
        const path = join(directory, name);
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink()) return;
        const contents = JSON.stringify(readPrivateJson(path));
        for (const match of contents.matchAll(index.pattern)) matches.add(match[1]);
      }
      // The longest reference wins at each position. Shorter ones starting there are prefixes.
      const found = new Set<string>();
      for (const match of matches)
        for (const reference of index.references)
          if (match.startsWith(reference)) found.add(reference);
      return found;
    } catch {
      return;
    }
  }
  /**
   * Rescan worker directories changed since the last scan, at most `budget` of them. Returns
   * false if the root is unsafe and "more" when the budget ran out.
   */
  private refreshWorkerReferences(
    index: WorkerReferenceIndex,
    budget = Infinity,
  ): boolean | "more" {
    const workersDirectory = join(this.root, "workers");
    const seen = new Set<string>();
    try {
      for (const entry of readdirSync(workersDirectory, { withFileTypes: true })) {
        const directory = join(workersDirectory, entry.name);
        if (!entry.isDirectory() || entry.isSymbolicLink()) return false;
        seen.add(directory);
        // Worker JSON is replaced by rename, so any change moves the directory's mtime.
        const info = lstatSync(directory);
        const version = `${info.ino}:${info.mtimeMs}:${info.ctimeMs}`;
        if (index.directories.get(directory)?.version === version) continue;
        if (budget-- <= 0) return "more";
        index.directories.set(directory, {
          version,
          found: this.scanWorkerReferences(directory, index),
        });
      }
    } catch {
      return false;
    }
    for (const directory of index.directories.keys())
      if (!seen.has(directory)) index.directories.delete(directory);
    return true;
  }
  private async removalReferences(
    candidate: Group,
    groupsDirectory: string,
    candidateDirectories: Set<string>,
    workerReferences: WorkerReferenceIndex,
  ): Promise<boolean> {
    const references = this.removalReferenceSet(candidate);
    if (!references) return true;
    if ([...references].some((reference) => !workerReferences.references.has(reference)))
      return true;
    // A full scan reads hundreds of megabytes. Yield between chunks so Pi stays responsive.
    let refreshed: boolean | "more";
    while ((refreshed = this.refreshWorkerReferences(workerReferences, 16)) === "more")
      await new Promise((resolve) => setImmediate(resolve));
    // The last pass runs without yielding, so nothing changes before the caller acts on it.
    if (!refreshed || this.refreshWorkerReferences(workerReferences) !== true) return true;
    for (const [directory, { found }] of workerReferences.directories) {
      if (candidateDirectories.has(directory)) continue;
      if (!found || [...references].some((reference) => found.has(reference))) return true;
    }
    for (const name of readdirSync(groupsDirectory)) {
      if (name === `${candidate.id}.json` || !/^subagent-job-[a-f0-9]{24}\.json$/.test(name))
        continue;
      try {
        const other = readPrivateJson(join(groupsDirectory, name)) as Group;
        if (!Array.isArray(other.children)) return true;
        for (const child of other.children) {
          if (child.workerSessionId === candidate.owner) return true;
          if (!child.started || child.workerSessionId) continue;
          if (
            !/^[a-f0-9]{24}$/.test(basename(child.directory)) ||
            child.directory !== join(this.root, "workers", basename(child.directory))
          )
            return true;
          const manifest = this.manifest(child);
          if (!manifest || manifest.ownerSessionId !== other.owner || manifest.groupId !== other.id)
            return true;
          const sessionId = workerSessionId(manifest.sessionFile);
          if (!sessionId || sessionId === candidate.owner) return true;
        }
        const body = JSON.stringify(other);
        if ([...references].some((reference) => body.includes(reference))) return true;
      } catch {
        return true;
      }
    }
    return false;
  }
  private async hasWorktreeRegistryDependency(group: Group): Promise<boolean> {
    try {
      const groups = [...this.groupIndex.keys()].map((id) => this.readGroupFromDisk(id));
      await pruneOwnedWorktrees(async (record) => {
        if (!this.ownsObserverLease(group.owner)) return false;
        const current = this.readGroupFromDisk(group.id);
        if (!this.cleanupCandidateEligible(current)) return false;
        const creator = current.children.find(
          (child) => child.taskId === record.taskId && child.childId === record.childId,
        );
        if (!creator || creator.reaped !== true) return false;
        const users = [record, ...(record.borrowers ?? [])];
        const hasReapedProof = (user: WorktreeIdentity) =>
          groups.some(
            (other) =>
              other.owner === user.ownerSessionId &&
              other.children.some(
                (child) =>
                  child.taskId === user.taskId &&
                  child.childId === user.childId &&
                  child.reaped === true &&
                  !active(child),
              ),
          );
        if (users.some((user) => !hasReapedProof(user))) return false;
        return !groups.some((other) =>
          other.children.some((child) => {
            if (child.reaped === true && !active(child)) return false;
            const identity = {
              ownerSessionId: other.owner,
              taskId: child.taskId,
              childId: child.childId,
            };
            const referenced = [record, ...(record.borrowers ?? [])].some(
              (user) =>
                user.ownerSessionId === identity.ownerSessionId &&
                user.taskId === identity.taskId &&
                user.childId === identity.childId,
            );
            const cwd = child.spec.worktreeInfo?.path ?? child.spec.cwd;
            return referenced || !cwd || pathWithin(record.path, resolve(cwd));
          }),
        );
      }, group.owner);
      const records = await ownedWorktrees();
      return records.some((record) =>
        group.children.some(
          (child) =>
            (record.ownerSessionId === group.owner &&
              record.taskId === child.taskId &&
              record.childId === child.childId) ||
            record.borrowers?.some(
              (borrower) =>
                borrower.ownerSessionId === group.owner &&
                borrower.taskId === child.taskId &&
                borrower.childId === child.childId,
            ),
        ),
      );
    } catch {
      return true;
    }
  }
  private hasGoalDependency(group: Group): boolean {
    for (const child of group.children) {
      const assignment = child.spec.assignedGoal as ManagedGoalAssignment | undefined;
      if (!assignment) continue;
      if (!["complete", "cleared"].includes(child.assignedGoalStatus ?? "")) return true;
      if (typeof assignment.entryId !== "string" || !assignment.entryId) return true;
      let registry: any,
        intents: any[] = [];
      try {
        const backend = new TaskwarriorGoalBackend(group.owner, goalBackendSettings());
        registry = { sessionId: group.owner, registry: backend.load() };
        validateDelegatedGoals(registry.registry);
        intents = backend.loadIntent();
      } catch {
        return true;
      }
      if (intents.some((pending) => pending.entryId === assignment.entryId)) return true;
      const entry = registry?.registry.entries.find(
        (candidate: any) => candidate.id === assignment.entryId,
      );
      if (!entry) continue;
      const linked = entry.child;
      if (
        linked?.jobId === group.id &&
        linked.taskId === child.taskId &&
        linked.childId === child.childId &&
        linked.attempt === (child.attempt ?? 1)
      )
        return true;
      const entryText = JSON.stringify(entry);
      if (
        [group.id, child.childId, child.directory, join(child.directory, "session.jsonl")].some(
          (reference) => entryText.includes(reference),
        )
      )
        return true;
      if (!(["complete", "cleared"] as string[]).includes(entry.status)) return true;
      if (child.assignedGoalStatus !== entry.status) return true;
    }
    return false;
  }
  private async retainedWorkerEpoch(
    group: Group,
    child: Child,
  ): Promise<RetainedWorkerProof | undefined> {
    try {
      privateDirectory(child.directory);
      const directoryInfo = lstatSync(child.directory);
      if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink()) return undefined;
      const store = new TuiWorkerStore(child.directory);
      const manifest = store.readManifest();
      if (
        manifest.ownerSessionId !== group.owner ||
        manifest.groupId !== group.id ||
        manifest.childId !== child.childId ||
        manifest.taskId !== child.taskId ||
        manifest.attempt !== (child.attempt ?? 1) ||
        manifest.sessionFile !== join(child.directory, "session.jsonl")
      )
        return undefined;
      const tombstone = readPrivateJson(store.path("reaped.json")) as any;
      if (
        tombstone.workerEpoch !== manifest.workerEpoch ||
        tombstone.paneId !== manifest.placement?.paneId
      )
        return undefined;
      const pid = manifest.execution === "rpc-headless" ? manifest.processPid : manifest.panePid;
      const processToken =
        manifest.execution === "rpc-headless" ? manifest.processToken : manifest.paneProcessToken;
      if (!pid || !processToken || (await processIsAlive(pid, processToken))) return undefined;
      try {
        const status = await callTuiWorker(manifest, { operation: "status" }, { timeoutMs: 500 });
        if (!isRetainedWorkerStatus(status)) return undefined;
      } catch {
        // A dead process plus an unavailable authenticated endpoint proves closure.
      }
      const sessionId = workerSessionId(manifest.sessionFile);
      if (!sessionId || (child.workerSessionId && child.workerSessionId !== sessionId))
        return undefined;
      child.workerSessionId = sessionId;
      const state = store.readState();
      if (
        !state.sealed ||
        state.active ||
        state.phase !== "closing" ||
        state.verificationQuarantine !== undefined ||
        state.verification?.status === "checking" ||
        state.verification?.runs.some(
          (run) =>
            (run.dispatchId || run.jobId) &&
            !["cleaned", "not-dispatched"].includes(run.dispatchState ?? ""),
        ) ||
        state.interactions?.some(
          (interaction) => !interaction.resolvedAt && !interaction.cancelledAt,
        ) ||
        state.jobCleanup?.workerEpoch !== manifest.workerEpoch ||
        typeof state.jobCleanup.artifact !== "string" ||
        !/^job-cleanup-[0-9]+-[a-f0-9]{16}\.json$/.test(basename(state.jobCleanup.artifact)) ||
        state.jobCleanup.artifact !== store.path(basename(state.jobCleanup.artifact))
      )
        return undefined;
      const receipt = readPrivateJson(state.jobCleanup.artifact) as any;
      const finalDirectoryInfo = lstatSync(child.directory);
      if (
        receipt.workerEpoch !== manifest.workerEpoch ||
        finalDirectoryInfo.dev !== directoryInfo.dev ||
        finalDirectoryInfo.ino !== directoryInfo.ino
      )
        return undefined;
      return {
        childId: child.childId,
        taskId: child.taskId,
        attempt: child.attempt ?? 1,
        directory: child.directory,
        workerEpoch: manifest.workerEpoch,
        directoryDev: String(directoryInfo.dev),
        directoryIno: String(directoryInfo.ino),
      };
    } catch {
      return undefined;
    }
  }
  private async retainedWorktreeCleanupResolved(group: Group): Promise<boolean> {
    for (const child of group.children) {
      if (worktreeCleanupResolved(child)) continue;
      if (
        child.worktreeCleanup !== undefined ||
        !(await auditMissingWorktreeCleanup(this.root, group, child))
      )
        return false;
    }
    return true;
  }
  /** Only a validated reap tombstone can supply a missing retention clock. */
  private retainedTombstoneStart(group: Group, now: number): number | undefined {
    const times: number[] = [];
    try {
      for (const child of group.children) {
        if (!child.started) continue;
        privateDirectory(child.directory);
        const store = new TuiWorkerStore(child.directory);
        const manifest = store.readManifest();
        if (
          manifest.ownerSessionId !== group.owner ||
          manifest.groupId !== group.id ||
          manifest.childId !== child.childId ||
          manifest.taskId !== child.taskId ||
          manifest.attempt !== (child.attempt ?? 1) ||
          manifest.sessionFile !== store.path("session.jsonl")
        )
          return undefined;
        const path = store.path("reaped.json");
        const before = lstatSync(path);
        const tombstone = readPrivateJson(path) as any;
        const after = lstatSync(path);
        if (
          !tombstone ||
          tombstone.workerEpoch !== manifest.workerEpoch ||
          tombstone.paneId !== manifest.placement?.paneId ||
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.mtimeMs !== after.mtimeMs
        )
          return undefined;
        const time =
          tombstone.reapedAt === undefined
            ? after.mtimeMs
            : typeof tombstone.reapedAt === "string"
              ? Date.parse(tombstone.reapedAt)
              : NaN;
        if (!Number.isFinite(time) || time < 0 || time > now) return undefined;
        times.push(time);
      }
      // All started workers must prove reaping. The last reap starts the group clock.
      return times.length ? Math.max(...times) : undefined;
    } catch {
      return undefined;
    }
  }
  private retentionKey(): string {
    const path = join(this.root, ".group-retention-key.json");
    try {
      const value = readPrivateJson(path) as any;
      if (value.version !== 1 || !/^[a-f0-9]{64}$/.test(value.key))
        throw new Error("Invalid group retention key");
      return value.key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const key = randomBytes(32).toString("hex");
      atomicPrivateJson(path, { version: 1, key });
      return key;
    }
  }
  private quarantineWorkerPath(worker: RetainedWorkerProof): string {
    return join(
      this.root,
      "workers",
      `.retired-${basename(worker.directory)}-${worker.workerEpoch}`,
    );
  }
  private retainedPathInfo(path: string) {
    try {
      return lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }
  private retainedWorkerLocation(worker: RetainedWorkerProof) {
    const workers = join(this.root, "workers");
    if (
      !/^[a-f0-9]{24}$/.test(basename(worker.directory)) ||
      !/^[a-f0-9]{32}$/.test(worker.workerEpoch) ||
      worker.directory !== join(workers, basename(worker.directory))
    )
      throw new Error("Invalid retained worker deletion path");
    const quarantine = this.quarantineWorkerPath(worker);
    const originalInfo = this.retainedPathInfo(worker.directory);
    const quarantineInfo = this.retainedPathInfo(quarantine);
    if (originalInfo && quarantineInfo)
      throw new Error("Retained worker deletion has conflicting directories");
    const info = originalInfo ?? quarantineInfo;
    if (!info) return undefined;
    const path = originalInfo ? worker.directory : quarantine;
    privateDirectory(path);
    if (
      !info.isDirectory() ||
      info.isSymbolicLink() ||
      String(info.dev) !== worker.directoryDev ||
      String(info.ino) !== worker.directoryIno ||
      realpathSync(path) !== path
    )
      throw new Error("Retained worker deletion directory identity changed");
    return { path, quarantined: !originalInfo };
  }
  private syncWorkerDirectories(): void {
    const fd = openSync(join(this.root, "workers"), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  private removeQuarantinedWorkerDirectory(path: string, worker: RetainedWorkerProof): void {
    const current = this.retainedWorkerLocation(worker);
    if (!current || !current.quarantined || current.path !== path)
      throw new Error("Retained worker quarantine identity changed");
    rmSync(path, { recursive: true });
    this.syncWorkerDirectories();
  }
  private removeRetainedWorkerDirectory(path: string, worker: RetainedWorkerProof): void {
    if (path !== worker.directory) throw new Error("Retained worker deletion path changed");
    const location = this.retainedWorkerLocation(worker);
    if (!location) return;
    const quarantine = this.quarantineWorkerPath(worker);
    if (!location.quarantined) {
      renameSync(location.path, quarantine);
      this.syncWorkerDirectories();
    }
    this.removeQuarantinedWorkerDirectory(quarantine, worker);
  }
  private cleanupSnapshot(group: Group): string {
    const snapshot = { ...group };
    delete snapshot.cleanupPending;
    return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
  }
  private cleanupProof(
    group: Group,
    pending: NonNullable<Group["cleanupPending"]>,
    key: string,
  ): string {
    return createHmac("sha256", key)
      .update(
        JSON.stringify([group.id, group.owner, pending.at, pending.snapshot, pending.workers]),
      )
      .digest("hex");
  }
  private validCleanupPending(group: Group): boolean {
    const pending = group.cleanupPending;
    if (
      !pending ||
      !Array.isArray(pending.workers) ||
      pending.snapshot !== this.cleanupSnapshot(group) ||
      !/^[a-f0-9]{64}$/.test(pending.signature)
    )
      return false;
    const started = group.children.filter((child) => child.started);
    if (pending.workers.length !== started.length) return false;
    if (
      pending.workers.some(
        (worker, index) =>
          worker.childId !== started[index].childId ||
          worker.taskId !== started[index].taskId ||
          worker.attempt !== (started[index].attempt ?? 1) ||
          worker.directory !== started[index].directory ||
          !/^[a-f0-9]{32}$/.test(worker.workerEpoch) ||
          !/^\d+$/.test(worker.directoryDev) ||
          !/^\d+$/.test(worker.directoryIno),
      )
    )
      return false;
    try {
      return pending.signature === this.cleanupProof(group, pending, this.retentionKey());
    } catch {
      return false;
    }
  }
  private cleanupCandidateEligible(group: Group): boolean {
    if (!group.cleanupPending) return this.canEvictRetainedGroup(group);
    if (!safelyRetainedGroup(group) || !this.validCleanupPending(group)) return false;
    for (const child of group.children) {
      if (!child.started) {
        if (existsSync(child.directory)) return false;
        continue;
      }
      const expected = group.cleanupPending.workers.find(
        (worker) => worker.childId === child.childId,
      );
      try {
        if (!expected) return false;
        const location = this.retainedWorkerLocation(expected);
        if (!location || location.quarantined) continue;
        if (child.report) this.retainedArtifact(child, child.report, "report");
        else if (!child.error && !["cancelled", "failed", "lost"].includes(child.state))
          return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  /** Record why the sweep kept each group, so a stuck backlog can be explained. */
  private recordRetentionKeepReasons(
    names: string[],
    removed: string[],
    kept: Map<string, string>,
  ): void {
    const path = join(this.root, ".group-retention-report.json");
    try {
      let previous: Record<string, unknown> = {};
      try {
        const saved = readPrivateJson(path) as any;
        if (saved?.version === 1 && saved.kept && typeof saved.kept === "object")
          previous = saved.kept;
      } catch {}
      const gone = new Set(removed);
      const report: Record<string, string> = {};
      for (const name of names) {
        const id = name.slice(0, -5);
        if (gone.has(id)) continue;
        const reason = kept.get(id) ?? previous[id];
        if (typeof reason === "string") report[id] = reason;
      }
      atomicPrivateJson(path, { version: 1, at: new Date().toISOString(), kept: report });
    } catch {}
  }
  /** Bounded, explicit low-frequency cleanup for fully retained inactive-owner groups. */
  async cleanupExpiredGroups(now = Date.now()): Promise<string[]> {
    const flight = this.cleanupExpiredGroupFiles(now);
    this.retentionFlights.add(flight);
    try {
      return await flight;
    } finally {
      this.retentionFlights.delete(flight);
    }
  }
  private async cleanupExpiredGroupFiles(now: number): Promise<string[]> {
    if (!Number.isSafeInteger(now) || now < 0) throw new Error("Invalid cleanup timestamp");
    const removed: string[] = [];
    const store = new JobStore(this.root);
    await store.withRetentionLock(async (assertOwned) => {
      const groupsDirectory = join(this.root, "groups");
      privateDirectory(groupsDirectory);
      const cursorPath = join(this.root, ".group-retention-cursor.json");
      let cursor: string | undefined;
      try {
        const saved = readPrivateJson(cursorPath) as any;
        if (saved.version !== 1 || !/^subagent-job-[a-f0-9]{24}\.json$/.test(saved.after))
          throw new Error("Invalid group retention cursor");
        cursor = saved.after;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const allNames = readdirSync(groupsDirectory)
        .filter((name) => /^subagent-job-[a-f0-9]{24}\.json$/.test(name))
        .sort();
      const start = cursor ? allNames.findIndex((name) => name > cursor!) : -1;
      const rotated =
        start < 0 ? allNames : [...allNames.slice(start), ...allNames.slice(0, start)];
      const names = rotated.slice(0, MAX_RETENTION_SWEEP_GROUPS);
      const kept = new Map<string, string>();
      const keep = (name: string, reason: string) => kept.set(name.slice(0, -5), reason);
      let workerReferences: WorkerReferenceIndex | undefined;
      // Scan worker JSON once for the whole batch rather than once per group.
      const batchWorkerReferences = () => {
        if (workerReferences) return workerReferences;
        const references = new Set<string>();
        for (const name of names) {
          try {
            const batchGroup = readPrivateJson(join(groupsDirectory, name)) as Group;
            for (const reference of this.removalReferenceSet(batchGroup) ?? [])
              references.add(reference);
          } catch {}
        }
        workerReferences = this.workerReferenceIndex(references);
        return workerReferences;
      };
      let inventory: GroupInventory | undefined;
      let attempted = cursor;
      try {
        for (const name of names) {
          if (this.closed) break;
          attempted = name;
          await assertOwned();
          let group: Group;
          try {
            group = readPrivateJson(join(groupsDirectory, name)) as Group;
            if (
              group.version !== 1 ||
              `${group.id}.json` !== name ||
              typeof group.owner !== "string" ||
              !Array.isArray(group.children) ||
              group.children.length < 1 ||
              group.children.length > 8 ||
              group.children.some(
                (child) =>
                  !/^subagent-child-[a-f0-9]{24}$/.test(child.childId) ||
                  !/^subagent-task-[a-f0-9]{24}$/.test(child.taskId) ||
                  !/^[a-f0-9]{64}$/.test(child.operatorCapability) ||
                  !/^[a-f0-9]{24}$/.test(basename(child.directory)) ||
                  child.directory !== join(this.root, "workers", basename(child.directory)),
              )
            ) {
              keep(name, "invalid-group");
              continue;
            }
            if (!this.cleanupCandidateEligible(group)) {
              keep(name, "not-fully-reaped");
              continue;
            }
          } catch {
            keep(name, "unreadable-group");
            continue;
          }
          inventory ??= this.refreshGroupIndex();
          const ownerGone = await this.ownerProcessGone(group.owner, [group], inventory);
          if (ownerGone === false) {
            keep(name, "owner-running");
            continue;
          }
          const recordedStart = Date.parse(group.retainedAt ?? "");
          const retainedSince = Number.isFinite(recordedStart)
            ? recordedStart
            : (this.retainedTombstoneStart(group, now) ?? NaN);
          const expired =
            Number.isFinite(retainedSince) && now - retainedSince >= REAPED_GROUP_RETENTION_MS;
          // A root Pi session owner has no worker record, so its liveness stays unknown. Only a
          // fully reaped, expired group may take that owner's lease. A live holder refuses it.
          if (ownerGone === "unknown" && !expired) {
            keep(
              name,
              Number.isFinite(retainedSince) ? "within-retention" : "retention-start-unknown",
            );
            continue;
          }
          const release = this.observerLease(group.owner, ownerGone === true || expired);
          if (!release) {
            keep(name, "owner-lease-unavailable");
            continue;
          }
          try {
            await assertOwned();
            group = readPrivateJson(join(groupsDirectory, name)) as Group;
            if (
              group.version !== 1 ||
              group.id !== name.slice(0, -5) ||
              !this.ownsObserverLease(group.owner) ||
              !this.cleanupCandidateEligible(group)
            ) {
              keep(name, "changed-during-cleanup");
              continue;
            }
            let retainedAt = Date.parse(group.retainedAt ?? "");
            if (!Number.isFinite(retainedAt)) {
              const derivedStart = this.retainedTombstoneStart(group, now);
              if (derivedStart === undefined || group.cleanupPending) {
                keep(name, "retention-start-unknown");
                continue;
              }
              retainedAt = derivedStart;
              group.retainedAt = new Date(retainedAt).toISOString();
              atomicPrivateJson(join(groupsDirectory, name), group);
            }
            if (now - retainedAt < REAPED_GROUP_RETENTION_MS) {
              keep(name, "within-retention");
              continue;
            }
            if (
              group.reaping ||
              group.children.some(
                (child) =>
                  child.pendingActivitySequence !== undefined ||
                  child.terminalNotificationRetry !== undefined ||
                  child.terminalNotificationFailure !== undefined,
              ) ||
              !(await this.retainedWorktreeCleanupResolved(group))
            ) {
              keep(name, "activity-or-worktree-cleanup-pending");
              continue;
            }
            const candidateDirectories = new Set([
              ...group.children.map((child) => child.directory),
              ...(group.cleanupPending?.workers.map((worker) =>
                this.quarantineWorkerPath(worker),
              ) ?? []),
            ]);
            if (await this.hasWorktreeRegistryDependency(group)) {
              keep(name, "worktree-dependency");
              continue;
            }
            if (this.hasGoalDependency(group)) {
              keep(name, "goal-dependency");
              continue;
            }
            const references = batchWorkerReferences();
            if (
              await this.removalReferences(group, groupsDirectory, candidateDirectories, references)
            ) {
              keep(name, "referenced");
              continue;
            }
            let pending = group.cleanupPending;
            if (!pending) {
              const workers: RetainedWorkerProof[] = [];
              let verified = true;
              for (const child of group.children) {
                if (!child.started) {
                  if (existsSync(child.directory)) verified = false;
                  continue;
                }
                const proof = await this.retainedWorkerEpoch(group, child);
                if (!proof) {
                  verified = false;
                  break;
                }
                workers.push(proof);
              }
              if (!verified) {
                keep(name, "worker-proof-unavailable");
                continue;
              }
              pending = {
                at: new Date(now).toISOString(),
                snapshot: this.cleanupSnapshot(group),
                workers,
                signature: "",
              };
              group.cleanupPending = pending;
              pending.signature = this.cleanupProof(group, pending, this.retentionKey());
              atomicPrivateJson(join(groupsDirectory, name), group);
            }
            if (!this.cleanupCandidateEligible(group)) {
              keep(name, "changed-during-cleanup");
              continue;
            }
            for (const child of group.children) {
              if (!existsSync(child.directory)) continue;
              if (!child.started)
                throw new Error("Unstarted retained worker directory is untrusted");
              const realDirectory = realpathSync(child.directory);
              const expected = pending.workers.find((worker) => worker.childId === child.childId);
              const proof = await this.retainedWorkerEpoch(group, child);
              if (
                !expected ||
                JSON.stringify(proof) !== JSON.stringify(expected) ||
                realDirectory !== child.directory ||
                !pathWithin(join(this.root, "workers"), realDirectory) ||
                !/^[a-f0-9]{24}$/.test(basename(realDirectory))
              )
                throw new Error("Retained worker directory identity mismatch");
            }
            const snapshot = JSON.stringify(group);
            await assertOwned();
            keep(name, "changed-during-cleanup");
            if (!this.ownsObserverLease(group.owner)) continue;
            const current = readPrivateJson(join(groupsDirectory, name)) as Group;
            if (JSON.stringify(current) !== snapshot || !this.cleanupCandidateEligible(current))
              continue;
            if (await this.hasWorktreeRegistryDependency(group)) {
              keep(name, "worktree-dependency");
              continue;
            }
            await assertOwned();
            if (!this.ownsObserverLease(group.owner)) continue;
            const finalGroup = readPrivateJson(join(groupsDirectory, name)) as Group;
            if (
              JSON.stringify(finalGroup) !== snapshot ||
              !this.cleanupCandidateEligible(finalGroup) ||
              !(await this.retainedWorktreeCleanupResolved(group)) ||
              this.hasGoalDependency(group) ||
              (await this.removalReferences(
                group,
                groupsDirectory,
                candidateDirectories,
                references,
              ))
            )
              continue;
            for (const child of group.children) {
              if (!existsSync(child.directory)) continue;
              const directory = lstatSync(child.directory);
              if (
                !directory.isDirectory() ||
                directory.isSymbolicLink() ||
                realpathSync(child.directory) !== child.directory ||
                !pathWithin(join(this.root, "workers"), child.directory) ||
                directory.dev.toString() !==
                  pending.workers.find((worker) => worker.childId === child.childId)
                    ?.directoryDev ||
                directory.ino.toString() !==
                  pending.workers.find((worker) => worker.childId === child.childId)?.directoryIno
              )
                throw new Error("Retained worker directory changed at deletion boundary");
            }
            for (const worker of pending.workers)
              this.removeRetainedWorkerDirectory(worker.directory, worker);
            unlinkSync(join(groupsDirectory, name));
            kept.delete(group.id);
            removed.push(group.id);
            this.forgetGroup(group.id);
            this.groupIndex.delete(group.id);
          } catch (error) {
            keep(name, "cleanup-error");
            throw error;
          } finally {
            release();
          }
        }
      } finally {
        if (attempted) atomicPrivateJson(cursorPath, { version: 1, after: attempted });
        this.recordRetentionKeepReasons(allNames, removed, kept);
      }
    });
    return removed;
  }
  /** One shared observation of the owner's descendants. Callers join it instead of queueing. */
  private observedDescendants(owner: string): Promise<Group[]> {
    let flight = this.descendantFlights.get(owner);
    if (!flight) {
      flight = this.observeDescendants(owner).finally(() => {
        if (this.descendantFlights.get(owner) === flight) this.descendantFlights.delete(owner);
      });
      flight.catch(() => undefined);
      this.descendantFlights.set(owner, flight);
    }
    return flight;
  }
  private async observeDescendants(
    owner: string,
    freshInventory = true,
    targets?: Group[],
    inventory?: GroupInventory,
  ): Promise<Group[]> {
    if (this.closed) return [];
    inventory ??= freshInventory ? this.refreshGroupIndex() : undefined;
    const groups =
      targets ??
      this.descendantGroups(owner, undefined, undefined, false, freshInventory, inventory);
    if (!groups.length) return groups;
    inventory ??= this.refreshGroupIndex();
    for (const session of new Set(groups.map((g) => g.owner))) {
      if (this.closed) break;
      const processGone = await this.ownerProcessGone(session, groups, inventory);
      if (this.closed) break;
      if (processGone === "unknown") continue;
      for (let index = 0; index < groups.length; index++) {
        if (this.closed) break;
        const g = groups[index];
        if (g.owner !== session) continue;
        const snapshot = this.groupDiskSnapshots.get(g) ?? JSON.stringify(g);
        for (const c of g.children) {
          if (this.closed) break;
          await this.observe(g, c, true);
        }
        if (this.closed || !processGone) continue;
        await this.persistDeadOwnerGroup(g, groups, snapshot, inventory);
      }
    }
    return groups;
  }
  private async reapChild(
    g: Group,
    c: Child,
    options: {
      force?: true;
      reason?: string;
      automatic?: true;
      cleanupWorktree?: boolean;
      allowFinishedWaiters?: true;
      confirmAdoptedCleanup?: (
        records: Array<{ id: string; kind: "pane" | "observed" }>,
      ) => Promise<boolean>;
    } = {},
    inventory?: GroupInventory,
  ): Promise<void> {
    if (this.owner !== g.owner) inventory ??= this.refreshGroupIndex();
    if (
      !lifecycleDecision({
        type: "reapChildAdmission",
        status: c.state,
        allowFinishedWaiter: this.idleFinishedWaiter(c, options.allowFinishedWaiters),
      })
    )
      throw new Error(`Active child blocks reap: ${g.id}/${c.childId}`);
    const persistGroup = () => this.persistDeadOwnerGroup(g, [g], undefined, inventory);
    if (options.cleanupWorktree && !c.cleanupWorktreeRequested) {
      c.cleanupWorktreeRequested = true;
      await persistGroup();
    }
    // A newer attempt resumed this task's session, so it owns the session's
    // workers and worktrees. Reaping the old attempt leaves their cleanup to it.
    const superseded = this.newerAttempt(g.owner, c);
    const worktreePolicy = nativeReapPolicyStep({
      type: "worktreePolicy",
      superseded,
      hasOwnWorktree: !!c.spec.worktreeInfo,
      borrowedWorktree: c.spec.worktreeInfo?.borrowed === true,
      cleanupRequested: c.cleanupWorktreeRequested === true,
      cleanupConfigured: c.spec.cleanupWorktreesOnReap === true,
    }).decision;
    const cleanup = worktreePolicy.cleanup;
    const reconcile = () =>
      this.reconcileWorktrees(
        g,
        c,
        {
          ...options,
          ...(worktreePolicy.mergedRootPolicy ? { mergedRootPolicy: true } : {}),
        },
        inventory,
      );
    if (!c.reaped) {
      const manifest = this.manifest(c);
      if (manifest?.assignedGoal && !c.workerSessionId) {
        c.workerSessionId = workerSessionId(manifest.sessionFile);
        if (c.workerSessionId) await persistGroup();
      }
      if (manifest) {
        const reapOperationKey = `reap:${manifest.workerEpoch}:${
          options.force
            ? createHash("sha256").update(options.reason!).digest("hex").slice(0, 12)
            : "verify"
        }`;
        const priorReapRequest = c.cleanupRequests?.prepare_reap;
        const sameReapIdentity =
          priorReapRequest !== undefined &&
          priorReapRequest.workerEpoch === manifest.workerEpoch &&
          priorReapRequest.attempt === (c.attempt ?? 1);
        const unresolvedReapRequest = sameReapIdentity && !priorReapRequest.settled;
        const preservePriorReapRequest =
          unresolvedReapRequest && priorReapRequest?.operationKey !== reapOperationKey;
        const logicalReapRequestId =
          unresolvedReapRequest && priorReapRequest
            ? priorReapRequest.logicalRequestId
            : `native-prepare-reap:${manifest.workerEpoch}:${randomBytes(12).toString("hex")}`;
        const reapControl =
          unresolvedReapRequest && priorReapRequest
            ? priorReapRequest
            : {
                operationKey: reapOperationKey,
                logicalRequestId: logicalReapRequestId,
                requestId: logicalReapRequestId,
                workerEpoch: manifest.workerEpoch,
                attempt: c.attempt ?? 1,
                settled: false,
              };
        c.cleanupRequests = { ...c.cleanupRequests, prepare_reap: reapControl };
        if (!unresolvedReapRequest && !(await persistGroup()))
          throw new Error("Reap identity changed before cleanup request persistence");
        const persistReapRequestId = async (requestId: string) => {
          // An unresolved request of another kind keeps its ID, so the worker never gets a
          // second cleanup request for one generation.
          if (preservePriorReapRequest)
            throw new Error(
              "An earlier reap request of this worker is unresolved. Reap it the same way again.",
            );
          reapControl.requestId = requestId;
          if (!(await persistGroup()))
            throw new Error("Reap identity changed before canonical ID persistence");
        };
        const recordReapReceipt = async (response: Awaited<ReturnType<typeof callTuiWorker>>) => {
          if (
            response.ok ||
            (response.receipt === "failed" && !["ambiguous", "stale"].includes(response.code ?? ""))
          ) {
            const current = c.cleanupRequests?.prepare_reap;
            if (current && current.logicalRequestId === logicalReapRequestId) {
              current.settled = true;
              if (!(await persistGroup()))
                throw new Error("Reap receipt identity changed before persistence");
            }
          }
        };
        const beforeRemove = async () => {
          if (
            this.owner !== g.owner &&
            !(await this.withDeadOwnerLease(g.owner, [g], () => {}, inventory))
          )
            throw new Error("Descendant owner resumed during reap. Refusing stale cleanup");
          if (cleanup) await reconcile();
        };
        const recordVerifiedStop = async (stopProof: NonNullable<Child["forceStopProof"]>) => {
          const recorded = lifecycleControlTransition(lifecycleControlState(c, g), {
            type: "verifiedForceStop",
            identityVerified: true,
            processDead: true,
            cancelGroup: false,
            publishCancellation: false,
            ...(c.runSequence === undefined ? {} : { lastSequence: c.runSequence }),
          });
          if (recorded.decision !== "forceStopPublished")
            throw new Error("Verified reap stop was not accepted by lifecycle policy");
          applyLifecycleControl(recorded, c, g);
          c.forceStopProof = stopProof;
          const cleanupRequest = c.cleanupRequests?.prepare_reap;
          if (
            cleanupRequest &&
            cleanupRequest.workerEpoch === manifest.workerEpoch &&
            cleanupRequest.attempt === (c.attempt ?? 1)
          )
            cleanupRequest.settled = true;
          if (!(await persistGroup()))
            throw new Error(
              "Descendant owner changed before stop reconciliation. Retry from its controller",
            );
          if (c.spec.assignedGoal) await this.reconcileVerifiedStoppedGoal(g, c, stopProof);
        };
        await this.tmux.reap(manifest, undefined, {
          ...options,
          ...(cleanup || this.owner !== g.owner ? { beforeRemove } : {}),
          requestId: reapControl.requestId,
          onRequestId: persistReapRequestId,
          onCleanupReceipt: recordReapReceipt,
          onVerifiedStop: recordVerifiedStop,
        });
        const completedReapRequest = c.cleanupRequests?.prepare_reap;
        if (
          completedReapRequest &&
          completedReapRequest.workerEpoch === manifest.workerEpoch &&
          completedReapRequest.attempt === (c.attempt ?? 1) &&
          !completedReapRequest.settled
        ) {
          completedReapRequest.settled = true;
          if (!(await persistGroup()))
            throw new Error("Completed reap identity changed before persistence");
        }
        stopWorkerLeftovers(c.childId);
      } else if (c.started)
        throw new Error(`Descendant manifest unavailable: ${g.id}/${c.childId}`);
      else {
        if (cleanup) await reconcile();
        if (!c.launch && existsSync(c.directory)) {
          new TuiWorkerStore(c.directory);
          const name = basename(c.directory);
          const directory = lstatSync(c.directory);
          if (
            !/^[a-f0-9]{24}$/.test(name) ||
            c.directory !== join(this.root, "workers", name) ||
            realpathSync(c.directory) !== c.directory ||
            readdirSync(c.directory).length
          )
            throw new Error("Unlaunched worker directory is not empty or has changed");
          await this.tmux.stopUncommittedStartup(c.directory);
          const current = lstatSync(c.directory);
          if (current.dev !== directory.dev || current.ino !== directory.ino)
            throw new Error("Unlaunched worker directory changed before removal");
          rmdirSync(c.directory);
        }
      }
      // Audit only after all worker cleanup and ownership checks have succeeded.
      if (options.force && c.spec.verification?.length) {
        c.verificationBypasses ??= [];
        c.verificationBypasses.push({
          workerEpoch: manifest?.workerEpoch ?? "unavailable",
          attempt: c.attempt ?? 1,
          reason: options.reason!,
          at: new Date().toISOString(),
        });
      }
      // Terminal children cancelled/skipped before launch have no pane to reap.
      const finalized = lifecycleTransition(
        { kind: "child", status: c.state, reaped: c.reaped, exited: c.exited },
        { type: "markReaped", cleanupComplete: true },
      );
      if (finalized.kind !== "child") throw new Error("Invalid child reap finalization");
      c.reaped = finalized.reaped === true;
      await persistGroup();
    } else {
      // An earlier reap removed the pane. A process that outlived it still carries the
      // worker's identity, so a later reap stops it too (#897).
      stopWorkerLeftovers(c.childId);
      // A forced prior reap deliberately retained discoverable worktrees. A
      // later normal retry still reconciles them instead of silently succeeding.
      if (cleanup) await reconcile();
    }
    // Reaping releases the worker lease after guarded root/descendant cleanup or retention.
    if (c.spec.worktree) await releaseWorktree(g.owner, c.taskId, c.childId);
    if (options.automatic) {
      const kept = [
        ...(c.worktreeCleanup?.retainedWorktrees ?? []),
        ...(c.worktreeCleanup?.retainedParentWorktrees ?? []).map((row) => ({
          ...row,
          reason: "The parent still owns this worktree",
        })),
      ];
      const keptCheckout = kept.some((row) => {
        const path = row.path === "unknown" ? c.spec.worktreeInfo?.path : row.path;
        if (!path) return true;
        try {
          lstatSync(path);
          return true;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code !== "ENOENT";
        }
      });
      if (keptCheckout) {
        const message =
          "Worker reaped. Kept worktrees.\n" +
          kept.map((row) => `${row.path}. ${row.reason}`).join("\n");
        try {
          if (this.notify?.(cleanupReapNotice(g.id, c.childId, message)) !== true)
            this.reportTerminalFailure?.(message);
        } catch (error) {
          this.reportBackgroundFailure("Reporting retained worktrees", error);
        }
      }
    }
  }
  /** One past every attempt of the task that took effect, so a resume never reuses an
   * orphan's number. A no-effect attempt's number is free to reuse. */
  private nextTaskAttempt(
    owner: string,
    child: Pick<Child, "taskId"> & Partial<Pick<Child, "attempt" | "spec">>,
  ): number {
    let highest = child.attempt ?? 1;
    const seen = (other: { taskId: string; attempt?: number; launchNoEffect?: true }) => {
      if (
        other.taskId !== child.taskId ||
        (other.launchNoEffect === true && child.spec?.assignedGoal?.backend !== "pi-auto")
      )
        return;
      highest = Math.max(highest, other.attempt ?? 1);
    };
    for (const [, indexed] of this.retainedGroups) {
      if (indexed.owner === owner) indexed.children.forEach(seen);
    }
    for (const group of this.groups.values()) {
      if (group.owner === owner) group.children.forEach(seen);
    }
    return highest + 1;
  }
  /** Another unreaped attempt of the same task is newer than this child. */
  private newerAttempt(owner: string, c: Child): boolean {
    for (const group of this.groups.values()) {
      if (group.owner !== owner) continue;
      for (const other of group.children)
        if (other.taskId === c.taskId && (other.attempt ?? 1) > (c.attempt ?? 1)) return true;
    }
    return false;
  }
  private async reconcileWorktrees(
    g: Group,
    c: Child,
    options: {
      force?: true;
      reason?: string;
      automatic?: true;
      allowFinishedWaiters?: true;
      mergedRootPolicy?: boolean;
      unusedRootBase?: string;
    },
    inventory?: GroupInventory,
  ) {
    inventory ??= this.refreshGroupIndex();
    const owners = new Set<string>();
    // Cleanup ancestry is a target-specific safety fence, not another host-wide scan.
    this.discoverNewGroups(inventory);
    const nested = this.descendantGroups(g.owner, [{ ...g, children: [c] }], owners, true, false);
    const foreground = new HeadlessForegroundManager(
      this.root,
      this.disposition,
      () => false,
      this.groupLimit,
    );
    const ownerIds = [...owners].sort();
    const targetRows = [
      { ownerSessionId: g.owner, taskId: c.taskId, childId: c.childId },
      ...this.worktreeTargets(nested),
    ];
    // Only this worker's own record, its descendants' and the trees it shares count. Sibling
    // workers of the same owner are unrelated, so a slow sibling can't refuse this reap (#896).
    const relatedRecord = (record: Awaited<ReturnType<typeof ownedWorktrees>>[number]) =>
      owners.has(record.ownerSessionId) ||
      (record.ownerSessionId === g.owner && record.taskId === c.taskId) ||
      !!record.borrowers?.some((borrower) =>
        targetRows.some(
          (target) =>
            target.ownerSessionId === borrower.ownerSessionId &&
            target.taskId === borrower.taskId &&
            target.childId === borrower.childId,
        ),
      );
    const activityRecord = (record: Awaited<ReturnType<typeof ownedWorktrees>>[number]) =>
      JSON.stringify({
        ownerSessionId: record.ownerSessionId,
        taskId: record.taskId,
        childId: record.childId,
        path: record.path,
        repo: record.repo,
        commonDir: record.commonDir,
        cwd: record.cwd,
        branch: record.branch,
        baseCommit: record.baseCommit,
        includedChanges: record.includedChanges,
        branchCreatedByChild: record.branchCreatedByChild,
        released: record.released,
        state: record.state,
        physicalIdentity: record.physicalIdentity,
        checkoutIdentity: record.checkoutIdentity,
        borrowers: record.borrowers,
        completion: record.completion,
        retain: record.retain,
      });
    const relevantRecords = (records: Awaited<ReturnType<typeof ownedWorktrees>>) => {
      const related = records.filter(relatedRecord);
      const paths = new Set(related.map((record) => record.path));
      return records.filter((record) => relatedRecord(record) || paths.has(record.path));
    };
    const recordSnapshot = (records: Awaited<ReturnType<typeof ownedWorktrees>>) =>
      new Map(
        relevantRecords(records).map((record) => [
          `${record.ownerSessionId}\0${record.taskId}`,
          activityRecord(record),
        ]),
      );
    const sameSnapshot = (left: Map<string, string>, right: Map<string, string>) =>
      left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);
    const initialWorktreeRecords = relevantRecords(await ownedWorktrees());
    const targetPaths = [...new Set(initialWorktreeRecords.map((record) => record.path))];
    // Reconcile reporting only. Absence never authorizes deleting a checkout or its branch.
    const withoutMissingWorktrees = async (report: ReapReport): Promise<ReapReport> => {
      const rows = [
        ...report.blocked,
        ...report.remainingWorktrees,
        ...report.retainedParentWorktrees,
        ...(report.retainedWorktrees ?? []),
      ];
      if (!rows.length) return report;
      const records = await ownedWorktrees();
      const gone = new Map<string, string>();
      for (const row of rows) {
        if (gone.has(row.path)) continue;
        const path =
          row.path === "unknown" && row.ownerSessionId === g.owner && row.taskId === c.taskId
            ? c.spec.worktreeInfo?.path
            : row.path;
        if (!path || !isAbsolute(path)) continue;
        const absent = () => {
          try {
            lstatSync(path);
            return false;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === "ENOENT";
          }
        };
        if (!absent()) continue;
        try {
          let registered = false;
          for (const commonDir of new Set(
            records.filter((record) => record.path === path).map((record) => record.commonDir),
          )) {
            const trees = await worktreeGit(["worktree", "list", "--porcelain", "-z"], commonDir);
            registered ||= trees.split("\0").includes(`worktree ${path}`);
          }
          // No ownership record and no directory also means nothing was kept.
          if (!registered && absent()) gone.set(row.path, path);
        } catch {
          // Unavailable Git evidence is not proof of deregistration.
        }
      }
      if (!gone.size) return report;
      return {
        ...report,
        removed: [...new Set([...report.removed, ...gone.values()])],
        blocked: report.blocked.filter((row) => !gone.has(row.path)),
        remaining: report.remaining.filter((path) => !gone.has(path)),
        remainingWorktrees: report.remainingWorktrees.filter((row) => !gone.has(row.path)),
        retainedParentWorktrees: report.retainedParentWorktrees.filter(
          (row) => !gone.has(row.path),
        ),
        ...(report.retainedWorktrees
          ? {
              retainedWorktrees: report.retainedWorktrees.map((row) => {
                if (!gone.has(row.path)) return row;
                const branch = records.find((record) => record.path === row.path)?.branch;
                return branch
                  ? { ...row, reason: `Branch ${branch} kept. Checkout already removed.` }
                  : row;
              }),
            }
          : {}),
      };
    };
    const nestedIds = new Set([g, ...nested].map((group) => group.id));
    // Only groups whose workers use one of these worktrees, and this reap's own groups, count.
    // An unrelated worker updating its record must not block the reap.
    const groupSnapshot = () => {
      const snapshot = new Map<string, string>();
      // Discover newly published groups, but reread only relevant owners at each safety fence.
      for (const name of readdirSync(join(this.root, "groups"))) {
        if (!/^subagent-job-[a-f0-9]{24}\.json$/.test(name)) continue;
        const id = name.slice(0, -5);
        const indexed = inventory!.get(id);
        if (indexed && !owners.has(indexed.owner)) continue;
        const group = this.readGroupFromDisk(id);
        if (!indexed) inventory!.set(id, group);
        if (!owners.has(group.owner)) continue;
        const relevant =
          group &&
          (nestedIds.has(id) ||
            group.children.some((child) => {
              const cwd = child.activityCwd ?? pendingCheckout(child);
              return targetPaths.some((path) => pathWithin(path, cwd));
            }));
        if (relevant) snapshot.set(id, JSON.stringify(group));
      }
      return snapshot;
    };
    const expectedGroups = groupSnapshot();
    const initialInventory = recordSnapshot(initialWorktreeRecords);
    const initialReapPhases = new Map(
      initialWorktreeRecords.map((record) => [
        `${record.ownerSessionId}\0${record.taskId}`,
        record.reap?.phase,
      ]),
    );
    const activityByPath = new Map<string, boolean>();
    const idlePeerPaths = new Set<string>();
    const headSnapshots = new Map<string, string | null>();
    const justReaped = {
      ownerSessionId: g.owner,
      taskId: c.taskId,
      childId: c.childId,
      attempt: c.attempt,
    };
    // A worktree whose workers can't be observed is kept. The rest of the reap goes on, and the
    // reason names the worker that blocked it.
    const activityErrors = new Map<string, unknown>();
    for (const path of new Set(
      relevantRecords(await ownedWorktrees()).map((record) => record.path),
    )) {
      const idlePeers = new Set<string>();
      try {
        headSnapshots.set(path, this.worktreeHead(path));
        const activity = await this.worktreeReapActivity(
          g.owner,
          path,
          justReaped,
          [g, ...nested],
          idlePeers,
          inventory,
        );
        if (idlePeers.size) idlePeerPaths.add(path);
        activityByPath.set(
          path,
          activity ||
            (await foreground.worktreeReapActivity(g.owner, path, justReaped)) ||
            (idlePeers.size > 0 && (await worktreeHasActiveUsers(path))),
        );
      } catch (error) {
        activityErrors.set(path, error);
        activityByPath.set(path, true);
      }
    }
    if (!sameSnapshot(recordSnapshot(await ownedWorktrees()), initialInventory))
      throw new Error("Worktree ownership changed during activity observation");
    const observedGroups = groupSnapshot();
    if (!sameSnapshot(observedGroups, expectedGroups))
      throw new Error("Descendant activity changed during worktree observation");
    const leases: (() => void)[] = [];
    const releaseOwnerLeases = () => {
      for (const release of leases.splice(0).reverse()) release();
    };
    try {
      const gone = await Promise.all(
        ownerIds.map(async (owner) => this.ownerProcessGone(owner, [g, ...nested], inventory)),
      );
      if (gone.some((state) => state !== true))
        throw new Error(
          "Live descendant owner blocks worktree reap. Recover through its controller",
        );
      for (const owner of ownerIds) {
        const release = this.observerLease(owner, true);
        if (!release)
          throw new Error(
            `Live descendant owner blocks worktree reap: ${owner}. ` +
              `Recover/reap through its current controller`,
          );
        leases.push(release);
      }
      if (!sameSnapshot(groupSnapshot(), expectedGroups))
        throw new Error("Descendant activity changed before worktree cleanup");
      const report = await this.runWorktreeReap({
        actorSessionId: g.owner,
        cleanupBorrowedRoot: c.cleanupWorktreeRequested === true,
        mergedRootPolicy: options.mergedRootPolicy === true,
        root: { ownerSessionId: g.owner, taskId: c.taskId, childId: c.childId },
        descendants: [
          ...this.worktreeTargets(nested),
          ...foreground.retainedWorktreeReapTargets([...owners]),
        ],
        ownedSessionIds: [...owners],
        context: {
          cwd: process.cwd(),
          isIdle: () => !active(c) || this.idleFinishedWaiter(c, options.allowFinishedWaiters),
          hasPendingMessages: () => false,
          managedWorktreeIdlePeers: async (path) => idlePeerPaths.has(path),
          managedWorktreeActivity: async (path) => {
            if (options.unusedRootBase !== undefined) {
              if (
                !this.lifecycleContext(g.owner) ||
                this.groups.get(g.id) !== g ||
                !g.children.includes(c) ||
                g.reaping ||
                !this.unusedCancelledChild(c)
              )
                throw new Error("Pending cancellation identity changed. The worktree is kept");
              const record = initialWorktreeRecords.find(
                (row) => row.ownerSessionId === g.owner && row.taskId === c.taskId,
              );
              const head = this.worktreeHead(path);
              const removal = (await ownedWorktrees(g.owner)).find(
                (row) => row.taskId === c.taskId,
              )?.reap;
              const removedAtBase =
                head === null &&
                removal?.branchOid === options.unusedRootBase &&
                ["worktree-removed", "cleaned"].includes(removal.phase);
              if (
                !record ||
                record.childId !== c.childId ||
                record.path !== path ||
                record.baseCommit !== options.unusedRootBase ||
                (head !== options.unusedRootBase && !removedAtBase)
              )
                throw new Error("Unused worktree base changed. The worktree is kept");
            }
            if (options.automatic && unfinishedWorktree(c))
              throw new Error(
                `Worktree ${path} is kept for unfinished ${c.lastOutcome?.state} work`,
              );
            if (activityErrors.has(path)) throw activityErrors.get(path);
            const currentRecords = relevantRecords(await ownedWorktrees());
            if (!sameSnapshot(recordSnapshot(currentRecords), initialInventory))
              throw new Error("Worktree ownership changed after activity observation");
            if (!sameSnapshot(groupSnapshot(), expectedGroups))
              throw new Error("Descendant activity changed after worktree observation");
            const activity = activityByPath.get(path);
            if (activity === undefined || !headSnapshots.has(path))
              throw new Error("New worktree activity path was not observed before cleanup");
            const observedHead = headSnapshots.get(path);
            const currentHead = this.worktreeHead(path);
            if (currentHead !== observedHead) {
              const authorizedRemoval =
                currentHead === null &&
                currentRecords.some((record) => {
                  const key = `${record.ownerSessionId}\0${record.taskId}`;
                  return (
                    record.path === path &&
                    record.reap?.branchOid === observedHead &&
                    ["worktree-removed", "cleaned"].includes(record.reap.phase) &&
                    initialReapPhases.get(key) !== record.reap.phase
                  );
                });
              if (!authorizedRemoval)
                throw new Error("Worktree HEAD changed after activity observation");
            }
            return activity;
          },
        },
        ...options,
      });
      c.worktreeCleanup = await withoutMissingWorktrees(report);
      await this.persistDeadOwnerGroup(g, [g, ...nested], undefined, inventory);
      return c.worktreeCleanup;
    } catch (error) {
      if (error instanceof WorktreeReapError) {
        const report = await withoutMissingWorktrees(error.report);
        if (!report.blocked.length && !report.remaining.length) {
          c.worktreeCleanup = report;
          await this.persistDeadOwnerGroup(g, [g, ...nested], undefined, inventory);
          return report;
        }
        error = new WorktreeReapError(error.message, report);
      }
      try {
        const artifact = new TuiWorkerStore(c.directory).retainWorktreeReapFailure(error);
        if (error instanceof Error)
          error.message += `\nFull worktree cleanup failure report: ${artifact}`;
      } catch {
        /* Retain the original refusal even when evidence storage fails. */
      }
      if (!(error instanceof WorktreeReapError)) throw error;
      c.worktreeCleanup = keptWorktreeReapReport(error.report);
      for (const row of c.worktreeCleanup.retainedWorktrees ?? [])
        if (activityErrors.has(row.path)) {
          const cause = activityErrors.get(row.path);
          const reason = cause instanceof Error ? cause.message : String(cause);
          if (!row.reason.includes(reason)) row.reason += `. ${reason}`;
        }
      await this.persistDeadOwnerGroup(g, [g, ...nested], undefined, inventory);
      return c.worktreeCleanup;
    } finally {
      releaseOwnerLeases();
    }
  }
  /** A Goal coordinator attempt is reaped on its own once its process is provably gone and its
   * Goal no longer runs in it. Reap keeps its session and report, so a later resume still works.
   * Its root follows the merged-worktree policy. Descendants retain guarded cleanup. */
  private async goalAttemptReapsOnItsOwn(owner: string, g: Group): Promise<boolean> {
    const c = g.children[0];
    if (
      lifecycleDecision({
        type: "goalAttemptCandidate",
        background: g.background,
        groupReaping: g.reaping === true,
        reapReserved: this.reapReserved,
        childCount: g.children.length,
        assignedGoal: !!c?.spec.assignedGoal,
        childReaped: c?.reaped === true,
        status: c?.state ?? "pending",
      }) !== true
    )
      return false;
    if (!this.goalLeftAttempt(g, c)) return false;
    if (!(await this.processGone(c))) return false;
    return (
      lifecycleDecision({
        type: "descendantsReaped",
        groups: this.descendantReapEvidence(owner, g),
      }) === true
    );
  }
  /** Read Goal state as evidence. Unreadable state remains distinct from a stopped Goal. */
  private goalEvidence(
    group: Group,
    child: Child,
    entryId: string,
    checkPendingIntent = true,
  ): GoalEvidence {
    const expected: GoalIdentity = {
      ownerSessionId: group.owner,
      ownerEpoch: null,
      goalId: entryId,
      taskId: child.taskId,
      jobId: group.id,
      childId: child.childId,
      attempt: child.attempt ?? 1,
      workerEpoch: null,
    };
    try {
      const backend = new TaskwarriorGoalBackend(group.owner, goalBackendSettings());
      const saved = backend.load();
      validateDelegatedGoals(saved);
      if (checkPendingIntent && backend.loadIntent().some((intent) => intent.entryId === entryId))
        return { kind: "pending", expected };
      return {
        kind: "registry",
        expected,
        sessionId: group.owner,
        entries: saved.entries.map((entry) => ({
          id: entry.id,
          status: entry.status,
          child: entry.child,
        })),
      };
    } catch {
      return { kind: "unavailable", expected };
    }
  }
  /** The Goal stopped, finished or was removed, or a newer recorded attempt took it over. */
  private goalLeftAttempt(group: Group, child: Child): boolean {
    return (
      lifecycleDecision({
        type: "goalLeftAttempt",
        evidence: this.goalEvidence(group, child, child.spec.assignedGoal!.entryId),
      }) === true
    );
  }
  /** The Goal's saved record names exactly this attempt. A store that can't be read says no. */
  private goalRecordsAttempt(group: Group, child: Child, entryId: string): boolean {
    return (
      lifecycleDecision({
        type: "goalRecordsAttempt",
        evidence: this.goalEvidence(group, child, entryId, false),
      }) === true
    );
  }
  /** The worker's pane is dead, or its launch never let a Pi run. */
  private async processEvidence(c: Child): Promise<boolean | "unknown"> {
    try {
      const m = this.manifest(c);
      if (!m)
        return lifecycleDecision({
          type: "processProof",
          manifest: "absent",
          launchDidNothing: this.launchHadNoEffect(c),
          inspection: "unknown",
        });
      const evidence = await this.tmux.inspect(m);
      return lifecycleDecision({
        type: "processProof",
        manifest: "present",
        launchDidNothing: false,
        inspection: evidence.dead ? "dead" : "alive",
      });
    } catch {
      return lifecycleDecision({
        type: "processProof",
        manifest: "present",
        launchDidNothing: false,
        inspection: "unknown",
      });
    }
  }
  private async processGone(c: Child): Promise<boolean> {
    return (await this.processEvidence(c)) === true;
  }
  private async reapStoppedDescendants(
    groups: Group[],
    options: {
      force?: true;
      reason?: string;
      allowFinishedWaiters?: true;
      requireAll?: true;
      automatic?: true;
      cleanupWorktreeGroupId?: string;
    } = {},
    inventory?: GroupInventory,
  ): Promise<boolean> {
    const ordered = [...groups].reverse();
    // Retained worktrees need an explicit retry. Automatic maintenance must not redo a
    // completed reap merely because the child once requested a worktree.
    const needsReap = (group: Group, child: Child) =>
      child.reaped !== true ||
      (!options.automatic &&
        (options.cleanupWorktreeGroupId === group.id ||
          child.cleanupWorktreeRequested === true ||
          child.spec.worktree !== undefined));
    const actionGroups = ordered.filter((group) =>
      group.children.some((child) => needsReap(group, child)),
    );
    if (!actionGroups.length) return true;
    if (
      options.automatic &&
      actionGroups.some((group) => group.children.some((child) => this.autoReapRefused(child)))
    )
      return false;
    inventory ??= this.refreshGroupIndex();
    let processGone = new Map<string, boolean | "unknown">();
    for (const nested of actionGroups)
      if (!processGone.has(nested.owner))
        processGone.set(
          nested.owner,
          await this.ownerProcessGone(nested.owner, actionGroups, inventory),
        );
    if ([...processGone.values()].some((gone) => gone === "unknown")) return false;
    if (options.requireAll && [...processGone.values()].some((gone) => gone !== true)) return false;
    for (const nested of actionGroups) {
      if (processGone.get(nested.owner) === "unknown") continue;
      for (const child of nested.children) {
        if (!needsReap(nested, child)) continue;
        await this.observe(nested, child, true);
      }
    }
    const verifiedGone = new Map<string, boolean | "unknown">();
    for (const owner of processGone.keys())
      verifiedGone.set(owner, await this.ownerProcessGone(owner, actionGroups, inventory));
    if ([...verifiedGone.values()].some((gone) => gone === "unknown")) return false;
    if (
      [...processGone].some(([owner, initial]) => verifiedGone.get(owner) !== initial) ||
      (options.requireAll && [...verifiedGone.values()].some((gone) => gone !== true))
    )
      return false;
    processGone = verifiedGone;
    const releases = new Map<string, () => void>();
    const prepared: Group[] = [];
    const releaseAll = () => {
      for (const release of releases.values()) release();
      releases.clear();
    };
    const finishFence = async (group: Group) => {
      const token = group.reapingToken;
      if (!token) return;
      const stillGone = await this.ownerProcessGone(group.owner, actionGroups, inventory);
      if (stillGone === true) {
        const release = this.observerLease(group.owner, true);
        if (release) {
          let cleared = false;
          try {
            const current = this.readGroupFromDisk(group.id);
            if (
              current?.owner === group.owner &&
              current.reaping === true &&
              current.reapingToken === token
            ) {
              delete current.reaping;
              delete current.reapingOwner;
              delete current.reapingToken;
              this.save(current);
              cleared = true;
            }
          } catch {
            /* Publish completion below so the owner can release its own fence. */
          } finally {
            release();
          }
          if (cleared) return;
        }
      }
      this.publishReapingCompletion(group);
    };
    try {
      try {
        if (options.requireAll) {
          for (const owner of new Set(actionGroups.map((group) => group.owner))) {
            const release = this.observerLease(owner, processGone.get(owner) === true);
            if (!release) return false;
            releases.set(owner, release);
          }
        }
        for (const nested of actionGroups) {
          if (processGone.get(nested.owner) !== true) continue;
          if (!releases.has(nested.owner)) {
            const release = this.observerLease(nested.owner, true);
            if (!release) {
              if (options.requireAll) return false;
              continue;
            }
            releases.set(nested.owner, release);
          }
          const fresh = this.readGroupFromDisk(nested.id);
          this.restoreGroup(fresh);
          if (!fresh || fresh.owner !== nested.owner)
            throw new Error("Descendant ownership changed before reap");
          if (
            fresh.children.some(
              (child) =>
                lifecycleDecision({
                  type: "reapChildAdmission",
                  status: child.state,
                  allowFinishedWaiter: this.idleFinishedWaiter(child, options.allowFinishedWaiters),
                }) !== true,
            )
          )
            throw new Error(`Active descendant blocks reap: ${fresh.id}`);
          fresh.reaping = true;
          fresh.reapingOwner = processOwnerIdentity();
          fresh.reapingToken = randomBytes(12).toString("hex");
          this.save(fresh);
          prepared.push(fresh);
        }
      } finally {
        releaseAll();
      }
      for (const nested of prepared) {
        for (const child of nested.children) {
          if (options.automatic && !needsReap(nested, child)) continue;
          const childOptions = {
            ...(options.force ? { force: true as const, reason: options.reason } : {}),
            ...(options.automatic ? { automatic: true as const } : {}),
            ...(options.allowFinishedWaiters ? { allowFinishedWaiters: true as const } : {}),
            ...(options.cleanupWorktreeGroupId === nested.id ? { cleanupWorktree: true } : {}),
          };
          try {
            if (child.report) this.retainedArtifact(child, child.report, "report");
            await this.reapChild(nested, child, childOptions, inventory);
          } catch (error) {
            if (options.automatic) {
              // The ancestor or maintenance pass reports this refusal once.
              this.notifyAutomaticReapRefusal(nested, child, error, true);
              try {
                await this.persistDeadOwnerGroup(nested, actionGroups, undefined, inventory);
              } catch {
                /* The in-memory refusal still prevents an unchanged automatic retry. */
              }
            }
            throw error;
          }
        }
      }
      return true;
    } finally {
      releaseAll();
      const fenceErrors: unknown[] = [];
      for (const nested of prepared) {
        try {
          await finishFence(nested);
        } catch (error) {
          fenceErrors.push(error);
        }
      }
      if (fenceErrors.length) throw fenceErrors[0];
    }
  }
  private verificationProjection(c: Child, event: VerificationProjectionEvent) {
    const result = verificationProjectionStep(
      {
        configured: !!c.spec.verification?.length,
        verification: c.verification,
        historicalVerification: c.historicalVerification,
        acceptedDelivery: c.acceptedDelivery,
        observation: this.verificationObservations.get(c),
        turn: this.verificationObservationTurns.get(c),
      },
      event,
    );
    if (!result.accepted) return result;
    c.verification = result.state.verification;
    c.historicalVerification = result.state.historicalVerification;
    c.acceptedDelivery = result.state.acceptedDelivery;
    this.verificationObservations.delete(c);
    if (result.state.observation) this.verificationObservations.set(c, result.state.observation);
    if (result.state.turn !== undefined)
      this.verificationObservationTurns.set(c, result.state.turn);
    return result;
  }
  private invalidateVerification(
    c: Child,
    status: "unavailable" | "interrupted" | "stale",
    reason: string,
  ) {
    this.verificationProjection(c, {
      type: "invalidate",
      status,
      reason,
      digest: createHash("sha256")
        .update(JSON.stringify(c.verification ?? null))
        .digest("hex"),
    });
  }
  private verificationManifestIdentity(m: TuiWorkerManifest) {
    return verificationProjectionStep({ configured: false }, { type: "manifest", manifest: m })
      .value;
  }
  private observeVerification(
    g: Group,
    c: Child,
    m: TuiWorkerManifest,
    state: any,
    observationTurn?: number,
  ) {
    const observed = this.verificationProjection(c, {
      type: "observe",
      snapshot: state,
      observationTurn,
    });
    if (!observed.effects.includes("identity")) return;
    let workerCwd: string | undefined;
    let expectedCwd: string | undefined;
    try {
      workerCwd = realpathSync((c.verification as any).identity.cwd);
      expectedCwd = realpathSync(c.spec.cwd);
    } catch {
      /* Path observation unavailable. The reducer fails closed. */
    }
    this.verificationProjection(c, {
      type: "identity",
      manifest: m,
      owner: g.owner,
      group: g.id,
      task: c.taskId,
      child: c.childId,
      attempt: c.attempt,
      contract: verificationContract(c.spec.verification!),
      gates: c.spec.verification!,
      workerCwd,
      expectedCwd,
      digest: createHash("sha256").update(JSON.stringify(c.verification)).digest("hex"),
      snapshot: state,
    });
  }
  private currentVerification(c: Child, manifest?: TuiWorkerManifest) {
    const digest = createHash("sha256")
      .update(JSON.stringify(c.verification ?? null))
      .digest("hex");
    const current = this.verificationProjection(c, {
      type: "current",
      manifest,
      gates: c.spec.verification ?? [],
      digest,
    });
    if (!current.effects.includes("workspace")) return;
    let fingerprint: string | undefined;
    try {
      fingerprint = workspaceIdentity(c.spec.cwd);
    } catch {
      /* Workspace observation unavailable. The reducer fails closed. */
    }
    this.verificationProjection(c, {
      type: "workspace",
      fingerprint,
      gateCount: c.spec.verification!.length,
      childState: c.state,
      digest,
    });
  }
  private retainedVerification(g: Group, c: Child) {
    const projection = this.verificationProjection(c, { type: "retained" });
    if (!projection.effects.includes("read-retained")) return projection.value;
    let verification: unknown;
    let available = false;
    try {
      const m = this.manifest(c)!;
      const record = new TuiWorkerStore(c.directory).readState().verification;
      verification = verificationSummary(
        currentVerification(
          record,
          {
            ownerSessionId: g.owner,
            taskId: c.taskId,
            childId: c.childId,
            attempt: c.attempt,
            workerEpoch: m.workerEpoch,
            runtimeId: m.runtimeId,
            cwd: realpathSync(c.spec.cwd),
          },
          c.spec.verification!,
        ),
      );
      available = true;
    } catch {
      /* Retained manifest or evidence unavailable. */
    }
    return this.verificationProjection(c, {
      type: "retained-result",
      available,
      verification,
    }).value;
  }
  private publicGroup(g: Group) {
    return {
      job_id: g.id,
      mode: g.mode,
      background: g.background,
      created_at: g.createdAt,
      status: g.children.some((c) => active(c) && c.state !== "waiting")
        ? "running"
        : g.children.some((c) => c.state === "waiting")
          ? "waiting"
          : g.cancelError
            ? "failed"
            : g.cancelled || g.children.some((c) => c.state === "cancelled")
              ? "cancelled"
              : g.children.some((c) => ["failed", "lost"].includes(c.state))
                ? "failed"
                : "completed",
      reaping: g.reaping === true,
      children: g.children.map((c, i) => {
        let manifest: TuiWorkerManifest | undefined;
        try {
          manifest = this.manifest(c);
        } catch {
          this.invalidateVerification(c, "unavailable", "Worker manifest unavailable");
        }
        if (c.reaped)
          this.invalidateVerification(
            c,
            "interrupted",
            "Worker reaped. Retained evidence is historical only",
          );
        this.currentVerification(c, manifest);
        let idleDecision: unknown;
        if (manifest) {
          try {
            const events = new TuiWorkerStore(c.directory)
              .readState()
              .events.filter((e) => e.workerEpoch === manifest.workerEpoch);
            const pending = events.filter((e) => e.kind === "idle_decision_pending").at(-1);
            if (
              pending &&
              !events.some(
                (e) =>
                  (e.kind === "idle_decision_cancelled" || e.kind === "idle_decision_resolved") &&
                  (e.data as any)?.requestId === (pending.data as any)?.requestId,
              )
            )
              idleDecision = { ...(pending.data as object), workerEpoch: manifest.workerEpoch };
          } catch {}
        }
        return {
          child: i + 1,
          child_id: c.childId,
          task_id: c.taskId,
          status: c.state,
          attempt: c.attempt ?? 1,
          reaped: !!c.reaped,
          displayName: this.canonicalTitle(c),
          task: c.spec.task.slice(0, 500),
          error: c.error,
          observation_error: c.observationError,
          stalled_jobs: c.stalledJobs ?? [],
          terminal_notification_retry: c.terminalNotificationRetry,
          terminal_notification_failure: c.terminalNotificationFailure,
          cwd: c.spec.cwd,
          ...(c.spec.worktreeInfo ? { worktree: c.spec.worktreeInfo } : {}),
          ...(c.worktreeCleanup ? { worktree_cleanup: c.worktreeCleanup } : {}),
          worktree_reap_policy: {
            enabled: c.spec.cleanupWorktreesOnReap === true,
            scope: "registered-harness-worktrees-only",
            limitation: "External/unregistered worktrees are not inventoried or removed",
          },
          report: c.report,
          task_outcome: c.lastOutcome,
          historical_verification: c.historicalVerification,
          verification: c.verification ?? {
            status: c.spec.verification?.length ? "interrupted" : "not-configured",
          },
          accepted_delivery: c.acceptedDelivery === true,
          acceptance_revision: c.spec.acceptanceRevision ?? 1,
          acceptance: c.spec.acceptance ?? [],
          acceptance_amendments: c.acceptanceAmendments ?? [],
          pending_acceptance_amendment: c.pendingAcceptanceAmendment,
          historical_reports: c.historicalReports ?? [],
          historical_outcomes: c.historicalOutcomes ?? [],
          verification_bypasses: c.verificationBypasses ?? [],
          review: "not-configured",
          ...(idleDecision ? { idle_decision: idleDecision } : {}),
          ...(manifest ? { runtime: publicTuiWorkerManifest(manifest) } : {}),
        };
      }),
    };
  }
  /**
   * The model-facing summary. It names the job and each child, so the caller
   * can check, steer or reap them without waiting for a notification.
   */
  private text(g: Group, output = false): string {
    const snapshot = this.publicGroup(g);
    const placement = g.background ? "background" : "foreground staged";
    let text = `${g.mode} ${snapshot.status} (${placement}) job_id=${g.id}`;
    for (const [i, c] of g.children.entries()) {
      const reaped = c.reaped ? " [reaped]" : "";
      const error = c.error ? `: ${c.error}` : "";
      const observation = c.observationError
        ? ` (observation unavailable: ${c.observationError})`
        : "";
      const state = `${c.state}${reaped} child_id=${c.childId}`;
      text += `\n${i + 1}. ${this.canonicalTitle(c)} ${state}${error}${observation}`;
      if (c.terminalNotificationFailure) {
        const failure = c.terminalNotificationFailure;
        text += `\nParent notification failed after ${failure.attempts} attempts. ${failure.error}`;
      }
      if (c.spec.verification?.length)
        text +=
          ` checks=${(c.verification as any)?.status ?? "unavailable"} ` +
          `accepted_delivery=${c.acceptedDelivery === true}`;
      if (output && c.report) {
        try {
          text += `\n${reportText(c, readPrivateJson(c.report))}`;
        } catch {}
      }
    }
    return text;
  }
  private retainedArtifact(c: Child, path: unknown, kind: "report" | "outcome"): any {
    if (
      typeof path !== "string" ||
      path !== join(c.directory, basename(path)) ||
      !new RegExp(`^${kind}-[0-9]+-[a-f0-9]{16}\\.json$`).test(basename(path))
    )
      throw new Error("Worker artifact identity mismatch");
    return readPrivateJson(path);
  }
  /**
   * A worker that outlived its owner runtime still holds the old guidance socket.
   * Hand it a fresh binding. Failure only leaves the worker's clear stale error.
   */
  private async rebindStaleGuidance(m: TuiWorkerManifest, scope: unknown): Promise<void> {
    if (!scope || typeof scope !== "object") return;
    const guidance = scope as import("./guidance.ts").GuidanceScope;
    const ownWorker =
      guidance.taskId === m.taskId &&
      guidance.childId === m.childId &&
      guidance.workerEpoch === m.workerEpoch;
    if (!ownWorker) return;
    try {
      const binding = guidanceRebinding(guidance);
      if (!binding) return;
      await callTuiWorker(m, { operation: "rebind_guidance", binding }, { timeoutMs: 1000 });
    } catch {
      /* The next observation retries. */
    }
  }
  /**
   * Applies the settlement a worker saved before it ended. Returns false when it saved none.
   * With requireIdle it also returns false for a worker that ended in the middle of a turn.
   */
  private settleFromRetained(g: Group, c: Child, requireIdle = false): boolean {
    const state = new TuiWorkerStore(c.directory).readState();
    if (!state.lastReport || (requireIdle && state.active)) return false;
    const report = this.retainedArtifact(c, state.lastReport, "report");
    c.report = state.lastReport;
    c.error = settledReportError(report);
    const scopeRevision = c.spec.acceptanceRevision ?? 1;
    const outcomeCurrent =
      (state.acceptanceScope?.revision ?? scopeRevision) === scopeRevision &&
      (state.outcomeScopeRevision === scopeRevision ||
        (state.acceptanceScope === undefined &&
          state.outcomeScopeRevision === undefined &&
          scopeRevision === 1));
    c.lastOutcome =
      outcomeCurrent && state.lastOutcome
        ? this.retainedArtifact(c, state.lastOutcome, "outcome")
        : undefined;
    c.reportOutcome =
      outcomeCurrent && state.reportOutcome
        ? taskOutcome(
            this.retainedArtifact(c, state.reportOutcome, "outcome"),
            c.spec.acceptance ?? [],
          )
        : c.lastOutcome;
    c.terminalOutcomeArtifact =
      c.reportOutcome || c.lastOutcome ? (state.reportOutcome ?? state.lastOutcome) : undefined;
    if (c.spec.verification?.length) {
      c.verification = this.retainedVerification(g, c);
      if (verificationFailedForDelivery(c))
        c.error =
          `Runtime verification ${(c.verification as any)?.status}. ` + `Accepted delivery blocked`;
    }
    const settled = lifecycleStep(
      { kind: "child", status: c.state },
      {
        type: "settleRetained",
        waitingOnJobs: !!(state.waitingReport || state.waitingJobIds?.length),
        error: !!c.error,
        stopReason: report.assistant?.stopReason,
        cancelled: g.cancelled,
        waiting: !!(
          state.waitingReport ||
          state.waitingJobIds?.length ||
          unfinishedAssignment(c) ||
          (c.spec.verification?.length && (c.verification as any)?.status === "checking")
        ),
      },
    );
    if (!settled.accepted || settled.state.kind !== "child")
      throw new Error("Invalid retained settlement transition");
    c.state = settled.state.status;
    return true;
  }
  /** A live worker whose run ended in an error already saved its settled report. Read it from
   * disk when the worker doesn't answer, so a slow or stuck control socket can't hide the
   * failure from the parent (#895). The terminal notice then goes out as for any other run. */
  private failFromSettledError(g: Group, c: Child): void {
    if (!active(c) || c.state === "pending" || c.state === "launching") return;
    if (g.cancelled || c.spec.assignedGoal || this.cancellationPending(c)) return;
    try {
      const state = new TuiWorkerStore(c.directory).readState();
      if (state.active || !state.lastReport || this.observationSuperseded(g, c, state.sequence))
        return;
      if (!settledReportError(this.retainedArtifact(c, state.lastReport, "report"))) return;
      this.settleFromRetained(g, c, true);
    } catch {
      /* Without readable saved evidence the worker stays as last observed. */
    }
  }
  private cancellationPending(c: Child): boolean {
    return this.cancellingChildren?.has(c.childId) === true;
  }
  private observationSuperseded(g: Group, c: Child, observedSequence?: number): boolean {
    return (
      lifecycleControlDecision({
        type: "observationAdmission",
        childStatus: c.state,
        verifiedProcessStopped: c.verifiedProcessStopped === true,
        groupCancelled: g.cancelled,
        cancelledRunSequence: c.cancelledRunSequence ?? c.runSequence,
        observedSequence,
      }) === "ignoreStoppedObservation" || this.cancellationPending(c)
    );
  }
  private cancellationSuperseded(c: Child, observedEpoch?: number): boolean {
    return (
      c.verifiedProcessStopped === true ||
      this.cancellationPending(c) ||
      (observedEpoch !== undefined &&
        (this.observationEpochs?.get(c.childId) ?? 0) !== observedEpoch)
    );
  }
  private async consumeOwnForceStopProof(
    g: Group,
    c: Child,
    manifest: TuiWorkerManifest,
  ): Promise<boolean> {
    if (this.owner !== g.owner || c.reaped) return false;
    if (
      manifest.ownerSessionId !== g.owner ||
      manifest.groupId !== g.id ||
      manifest.taskId !== c.taskId ||
      manifest.childId !== c.childId ||
      manifest.attempt !== (c.attempt ?? 1) ||
      manifest.sessionFile !== join(c.directory, "session.jsonl")
    )
      throw new Error("Worker stop receipt manifest does not match the current child attempt");
    const proof = this.tmux.readForceStopProof(manifest);
    if (!proof) return false;
    const sameProofIdentity = (candidate: NonNullable<Child["forceStopProof"]>) =>
      candidate.workerEpoch === manifest.workerEpoch &&
      candidate.paneId === manifest.placement?.paneId &&
      candidate.panePid === manifest.panePid &&
      candidate.processToken === manifest.paneProcessToken &&
      candidate.processBootId === manifest.processBootId &&
      candidate.processPidNamespace === manifest.processPidNamespace;
    if (c.forceStopProof && !sameProofIdentity(c.forceStopProof))
      throw new Error("Saved worker stop proof belongs to a different child attempt");
    const wasActive = active(c);
    const recorded = lifecycleControlTransition(lifecycleControlState(c, g), {
      type: "verifiedForceStop",
      identityVerified: true,
      processDead: true,
      cancelGroup: g.cancelled,
      publishCancellation: wasActive,
      ...(c.runSequence === undefined ? {} : { lastSequence: c.runSequence }),
    });
    if (recorded.decision !== "forceStopPublished")
      throw new Error("Verified worker stop receipt was not accepted by lifecycle policy");
    applyLifecycleControl(recorded, c, g);
    c.forceStopProof = proof;
    c.observationError = undefined;
    if (wasActive) {
      c.error = undefined;
      this.discardPromptsAfterStart(c);
    }
    this.save(g);
    if (c.spec.assignedGoal) await this.reconcileVerifiedStoppedGoal(g, c, proof);
    return true;
  }
  private goalPromptCompactionBlockCode(c: Child): string | undefined {
    const head = c.promptsAfterStart?.[0];
    return c.spec.assignedGoal && head
      ? `GOAL_COMPACT_BLOCKED:${c.childId}:${c.attempt ?? 1}:${head.id} `
      : undefined;
  }
  private recordObservationError(c: Child, error?: string): void {
    const code = this.goalPromptCompactionBlockCode(c);
    // This native-generated delivery gate survives refresh and Main restart.
    // A different queue head or child attempt never inherits the old gate.
    if (!code || !c.observationError?.startsWith(code)) c.observationError = error;
  }
  private async observe(g: Group, c: Child, observationOnly = false): Promise<void> {
    const observationEpoch = this.observationEpochs?.get(c.childId) ?? 0;
    const cancellationSuperseded = () => this.cancellationSuperseded(c, observationEpoch);
    if (cancellationSuperseded()) return;
    c.stalledJobs = [];
    // Revoke cached acceptance BEFORE awaiting any observation. A disconnect,
    // non-ok response or missing manifest must never leave a prior pass current.
    this.invalidateVerification(
      c,
      c.reaped ? "interrupted" : "unavailable",
      c.reaped
        ? "Worker reaped. Evidence is historical"
        : "Fresh worker verification observation pending/unavailable",
    );
    const observationTurn = this.verificationObservationTurns.get(c);
    // Retry even if the worker settled, died, or was reaped since observation.
    if (!observationOnly && c.pendingActivitySequence !== undefined)
      this.notifyActivity(g, c, c.pendingActivitySequence);
    // A skipped chain step never launched. Its placeholder launch record is
    // not an old failed attempt to recover on a later observation.
    if (
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "observe",
          facts: {
            reaped: c.reaped,
            pending: c.state === "pending",
            skippedUnstarted: c.state === "skipped" && !c.started,
          },
        },
      )
    )
      return;
    if (this.failingLaunches.has(c)) {
      const failurePolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "observeFailure",
          facts: {
            failing: true,
            canRetry: !observationOnly || this.ownsObserverLease(g.owner),
          },
        },
      );
      if (failurePolicy.accepted && failurePolicy.decision === "retryFailure") {
        const reason = c.error?.split("\n")[0] || "Launch stop is pending";
        const failure = await this.failLaunch(c, new Error(reason));
        if (cancellationSuperseded()) return;
        c.error = failure.slice(0, 1000);
      }
      return;
    }
    let dispatch: InitialDispatch | undefined;
    try {
      dispatch = this.confirmLaunch(g, c, false, observationOnly);
    } catch (error) {
      this.recordObservationError(c, String(error).slice(0, 300));
    }
    try {
      if (
        (!observationOnly || this.ownsObserverLease(g.owner)) &&
        (await this.expireLaunch(g, c, observationOnly))
      )
        return;
    } catch (error) {
      this.recordObservationError(c, String(error).slice(0, 300));
      return;
    }
    if (cancellationSuperseded()) return;
    let m: TuiWorkerManifest | undefined;
    try {
      m = this.manifest(c);
    } catch {
      this.invalidateVerification(c, "unavailable", "Worker manifest unavailable");
      return;
    }
    if (!m) {
      if (observationOnly && !this.ownsObserverLease(g.owner)) return;
      try {
        const launchEpoch = c.launch?.rec === "launching" ? c.launch.epoch : undefined;
        const currentEpoch = parentEpoch();
        const processAlive =
          launchEpoch && launchEpoch !== currentEpoch
            ? await processIsAlive(Number(launchEpoch.split(":")[0]), launchEpoch)
            : undefined;
        if (cancellationSuperseded()) return;
        const missingManifestPolicy = nativeLaunchPolicy(
          {},
          {
            type: "authorize",
            action: "observeMissingManifest",
            facts: {
              launchRecord: c.launch?.rec,
              launchEpoch,
              currentEpoch,
              processAlive,
            },
          },
        );
        if (missingManifestPolicy.decision === "keepUncommitted") return;
        await this.tmux.stopUncommittedStartup(c.directory);
        if (cancellationSuperseded()) return;
        this.confirmLaunch(g, c, true, observationOnly);
      } catch (error) {
        this.recordObservationError(c, String(error).slice(0, 300));
      }
      return;
    }
    try {
      if (await this.consumeOwnForceStopProof(g, c, m)) return;
      if (cancellationSuperseded()) return;
      try {
        const tombstone = readPrivateJson(
          new TuiWorkerStore(c.directory).path("reaped.json"),
        ) as any;
        if (tombstone.workerEpoch !== m.workerEpoch || tombstone.paneId !== m.placement?.paneId)
          throw new Error("Reap tombstone identity mismatch");
        const tombstoneState = lifecycleTransition(
          { kind: "child", status: c.state, reaped: c.reaped, exited: c.exited },
          { type: "markReaped", cleanupComplete: true },
        );
        if (tombstoneState.kind !== "child") throw new Error("Invalid reap tombstone state");
        c.reaped = tombstoneState.reaped === true;
        // The report remains independently retained after pane cleanup.
        const wasActive = active(c);
        const retainedSettled = wasActive && this.settleFromRetained(g, c);
        c.state = observationDecision(
          { kind: "child", status: c.state },
          { type: "reaped", active: wasActive, retainedSettled },
        ).state.status;
        if (wasActive && c.state === "lost") c.error = "Reaped worker has no retained settlement";
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      // A finished worker that exited keeps its saved report and state; nothing is left to ask.
      if (c.exited) return;
      const result = await callTuiWorker(
        m,
        { operation: "status" },
        { timeoutMs: OBSERVATION_TIMEOUT_MS },
      );
      if (await this.consumeOwnForceStopProof(g, c, m)) return;
      if (cancellationSuperseded()) return;
      if (!result.ok) {
        this.recordObservationError(c, result.code);
        if (!observationOnly) this.failFromSettledError(g, c);
        return;
      }
      if (isRetainedWorkerStatus(result)) {
        this.invalidateVerification(c, "unavailable", "Worker stopped. Verification is retained");
        await this.workerGone(g, c, observationOnly);
        return;
      }
      this.recordObservationError(c);
      c.error = undefined;
      const state = result.data as any;
      if (
        state.workerEpoch !== m.workerEpoch ||
        state.childId !== c.childId ||
        state.taskId !== c.taskId ||
        state.attempt !== (c.attempt ?? 1)
      )
        throw new Error("Worker status identity mismatch");
      if (this.observationSuperseded(g, c, state.sequence)) return;
      const acceptanceRevision = c.spec.acceptanceRevision ?? 1;
      const observedAcceptanceRevision = state.acceptanceRevision ?? 1;
      if (observedAcceptanceRevision !== acceptanceRevision) {
        this.recordObservationError(c, "Worker acceptance scope revision is stale");
        this.invalidateVerification(c, "stale", "Acceptance scope revision changed");
        return;
      }
      await this.rebindStaleGuidance(m, state.guidance?.scope);
      if (cancellationSuperseded() || this.observationSuperseded(g, c, state.sequence)) return;
      const outcomeCurrent =
        state.outcomeScopeRevision === acceptanceRevision ||
        (state.acceptanceRevision === undefined &&
          state.outcomeScopeRevision === undefined &&
          acceptanceRevision === 1);
      c.lastOutcome =
        outcomeCurrent && state.lastOutcome
          ? taskOutcome(
              this.retainedArtifact(c, state.lastOutcome, "outcome"),
              c.spec.acceptance ?? [],
            )
          : undefined;
      c.reportOutcome =
        outcomeCurrent && state.reportOutcome
          ? taskOutcome(
              this.retainedArtifact(c, state.reportOutcome, "outcome"),
              c.spec.acceptance ?? [],
            )
          : c.lastOutcome;
      c.terminalOutcomeArtifact =
        c.reportOutcome || c.lastOutcome ? (state.reportOutcome ?? state.lastOutcome) : undefined;
      // Use this authenticated snapshot's current verdict before deciding
      // whether a delivered claim failed; a prior cached status may be stale.
      this.observeVerification(g, c, m, state, observationTurn);
      c.stalledJobs = state.stalledJobs ?? [];
      const stallIdentity = c
        .stalledJobs!.map((job) => `${job.job_id}:${job.stall?.identity}`)
        .sort()
        .join(",");
      if (!observationOnly && stallIdentity && c.stalledJobsNotified !== stallIdentity) {
        if (
          this.notify?.({
            kind: "notification",
            id: `${g.id}:${c.childId}:stalled-jobs:${stallIdentity}`,
            child_id: c.childId,
            job_id: g.id,
            displayName: this.canonicalTitle(c),
            state: "waiting-on-stalled-jobs",
            wake_parent: true,
            stalled_jobs: c.stalledJobs,
            message:
              "Worker is waiting only on stalled background jobs. " +
              "No work has been stopped. Inspect the jobs and steer the worker if needed.",
          })
        )
          c.stalledJobsNotified = stallIdentity;
      }
      c.needsAttention = !!(
        c.stalledJobs.length ||
        state.idleDecision?.workerEpoch === m.workerEpoch ||
        state.interactions?.some((interaction: any) => interaction.workerEpoch === m.workerEpoch)
      );
      if (
        !observationOnly &&
        state.idleDecision?.requestId &&
        state.idleDecision.workerEpoch === m.workerEpoch &&
        state.idleDecision.model &&
        c.idleDecisionNotified !== state.idleDecision.requestId
      ) {
        const data = state.idleDecision;
        const update: QuietUpdate = {
          kind: "notification",
          id: `${g.id}:${c.childId}:idle:${data.requestId}`,
          child_id: c.childId,
          displayName: this.canonicalTitle(c),
          admission_control: {
            kind: "idle-decision",
            request_id: data.requestId,
            worker_epoch: m.workerEpoch,
          },
          message:
            `Idle context warning for ${data.model}: idle ${data.idleMinutes}m, ` +
            `context ${data.contextPercent}%. Resolve with subagent operation=idle_decision ` +
            `child_id=${c.childId} request_id=${data.requestId} ` +
            `worker_epoch=${m.workerEpoch} choice=ignore|compact|cancel.`,
          requires_guidance: true,
          through_sequence: state.sequence,
        };
        if (this.notify?.(update)) c.idleDecisionNotified = data.requestId;
      }
      if (state.active) {
        c.state = observationDecision(
          { kind: "child", status: c.state },
          { type: "liveActivity" },
        ).state.status;
        c.runSequence = state.sequence;
      } else if (state.lastReport) {
        const report = this.retainedArtifact(c, state.lastReport, "report");
        c.report = state.lastReport;
        c.requiresCompaction =
          Number.isFinite(report.contextTokens) &&
          Number.isFinite(report.contextWindow) &&
          report.contextTokens >= report.contextWindow * 0.8;
        // Pi settlement is an idle turn boundary, not necessarily task completion.
        // Tool-only outcomes are legitimate, but an unreported yield/wait must
        // not advance a chain, wake the parent as complete, or claim activity.
        c.error = settledReportError(report);
        if (verificationFailedForDelivery(c))
          c.error =
            `Runtime verification ${state.verification?.status ?? "unavailable"}. ` +
            `Delivered claim is not accepted`;
        c.state = observationDecision(
          { kind: "child", status: c.state },
          {
            type: "liveReport",
            error: !!c.error,
            stopReason: report.assistant?.stopReason,
            cancelled: g.cancelled,
            waiting: {
              verificationRequired: !!c.spec.verification?.length,
              outcomeState: outcomeState(c),
              waitingOnJobs: state.waitingOnJobs,
              activeJobs: state.activeJobs,
              verificationStatus: state.verification?.status,
              hasOutcome: !!c.lastOutcome,
            },
            assignedGoalIncomplete: false,
            parentCancelledIdle: false,
          },
        ).state.status;
        // Settlement is reported through the replay cursor below, never a text injection.
      }
      if (!state.active && !g.cancelled && m.assignedGoal) {
        if (
          state.assignedGoal?.entryId != null &&
          state.assignedGoal.entryId !== m.assignedGoal.entryId
        )
          throw new Error("Managed Goal observation changed assignment");
        c.assignedGoalStatus = state.assignedGoal?.status ?? null;
        if (state.assignedGoal?.status !== "complete")
          c.state = observationDecision(
            { kind: "child", status: c.state },
            {
              type: "liveReport",
              error: false,
              cancelled: false,
              waiting: false,
              assignedGoalIncomplete: true,
              parentCancelledIdle: false,
            },
          ).state.status;
      }
      // Current-turn state is authoritative even after a replay gap. Only
      // newer events may supersede this snapshot (a human can act mid-poll).
      if (!state.lastReport) {
        c.report = undefined;
        c.requiresCompaction = false;
      }
      if (!state.active && state.parentCancelledIdle === true) {
        c.state = observationDecision(
          { kind: "child", status: c.state },
          {
            type: "liveReport",
            error: false,
            cancelled: false,
            waiting: false,
            assignedGoalIncomplete: false,
            parentCancelledIdle: true,
          },
        ).state.status;
        if (!g.cancelled && this.discardPromptsAfterStart(c) && !observationOnly) this.save(g);
      }
      // Ancestor observation never consumes/reroutes notifications or dispatches work.
      if (observationOnly || cancellationSuperseded()) return;
      await this.sendPromptsAfterStart(g, c, m);
      if (cancellationSuperseded()) return;
      if (state.active) this.notifyActivity(g, c, state.sequence);
      const events = await callTuiWorker(
        m,
        { operation: "events", afterSequence: c.notifiedSequence },
        { timeoutMs: OBSERVATION_TIMEOUT_MS },
      );
      if (cancellationSuperseded()) return;
      if (events.ok) {
        for (const event of (events.data as any)?.events ?? []) {
          if (event.workerEpoch !== m.workerEpoch) continue;
          if (event.kind === "idle_decision_cancelled" || event.kind === "idle_decision_resolved") {
            const update: QuietUpdate = {
              kind: "notification",
              id: `${g.id}:${c.childId}:idle-resolved:${event.data?.requestId}`,
              child_id: c.childId,
              displayName: this.canonicalTitle(c),
              admission_control: {
                kind: "idle-decision-resolved",
                request_id: event.data?.requestId,
                worker_epoch: m.workerEpoch,
              },
              message: `Idle context decision request ${event.data?.requestId} ${
                event.kind === "idle_decision_resolved"
                  ? "was resolved"
                  : "was cancelled or expired"
              }.`,
              requires_guidance: false,
              through_sequence: event.sequence,
            };
            this.notify?.(update);
          }
          if (event.kind === "running" && event.sequence > state.sequence) {
            c.state = observationDecision(
              { kind: "child", status: c.state },
              { type: "liveActivity" },
            ).state.status;
            c.runSequence = event.sequence;
            c.lastOutcome = undefined;
            c.report = undefined;
            c.requiresCompaction = false;
            this.invalidateVerification(
              c,
              "interrupted",
              "New worker activity superseded verification observation",
            );
            this.notifyActivity(g, c, event.sequence);
          }
          let turnEndNote: QuietUpdate | undefined;
          if (event.kind === "notification" || event.kind === "outcome") {
            const artifact = event.data?.artifact;
            if (typeof artifact === "string" && artifact.startsWith(`${c.directory}/`)) {
              const data = readPrivateJson(artifact) as any;
              if (event.kind === "outcome" && event.sequence > state.sequence) {
                c.lastOutcome = taskOutcome(data, c.spec.acceptance ?? []);
                this.invalidateVerification(
                  c,
                  "interrupted",
                  "New worker report superseded verification observation",
                );
              }
              if (event.kind === "outcome" && c.spec.verification?.length) {
                c.notifiedSequence = Math.max(c.notifiedSequence, event.sequence);
                continue;
              }
              const update: QuietUpdate =
                event.kind === "outcome"
                  ? {
                      kind: "subagent",
                      id: `${g.id}:${c.childId}:${event.sequence}`,
                      child_id: c.childId,
                      displayName: this.canonicalTitle(c),
                      state: data.state,
                      outcomes: [
                        {
                          child: g.children.indexOf(c) + 1,
                          task_id: c.taskId,
                          attempt: c.attempt ?? 1,
                          state: data.state,
                        },
                      ],
                      through_sequence: event.sequence,
                    }
                  : {
                      kind: "notification",
                      id: `${g.id}:${c.childId}:${event.sequence}`,
                      child_id: c.childId,
                      displayName: this.canonicalTitle(c),
                      message: String(data.message ?? ""),
                      requires_guidance: data.requires_guidance === true,
                      ...(data.wake_parent === true ? { wake_parent: true } : {}),
                      through_sequence: event.sequence,
                    };
              if (this.notify && !this.notify(update)) break;
              if (event.kind === "notification") turnEndNote = update;
            }
          }
          // A quiet note that ends the worker's turn is its report, so it wakes the parent.
          // A foreground parent gets the report from its own call instead.
          const reports = this.turnEndNotes.observe(
            c,
            m.workerEpoch,
            event,
            Date.now(),
            turnEndNote,
          );
          if (g.background || g.guidanceYielded) {
            // Child-wide wake coalescing keeps one item. Carry the turn-end text in its
            // completion instead of letting that completion replace the report.
            if (
              reports.length &&
              this.finishedRun(c) &&
              !activeGoal(c) &&
              !c.spec.verification?.length
            )
              this.notifyTerminal(g, c, reports);
            else for (const report of reports) this.notify?.(report);
          }
          // Completion is emitted from the current terminal snapshot below,
          // not historical settled events (which may precede a newer human turn).
          c.notifiedSequence = Math.max(c.notifiedSequence, event.sequence);
        }
        const overdue = this.turnEndNotes.expired(c, m.workerEpoch, Date.now());
        if (g.background || g.guidanceYielded) for (const report of overdue) this.notify?.(report);
      }
      // Only a missing receipt allows a resend. A queued prompt is already owned by the worker.
      const resendPolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "resendInitialPrompt",
          facts: {
            parentCancelledIdle: state.parentCancelledIdle === true,
            launchRecord: c.launch?.rec,
            dispatchNone: dispatch === "none",
            readyForPrompts: state.readyForPrompts,
            canceled: g.cancelled,
          },
        },
      );
      if (resendPolicy.decision === "resendPrompt" && !cancellationSuperseded())
        await this.startPrompt(g, c, m);
    } catch (error) {
      if (cancellationSuperseded()) return;
      if (c.state === "cancelled") {
        try {
          if ((await this.tmux.inspect(m)).dead) await this.workerGone(g, c, observationOnly);
        } catch {
          /* Retain the cancelled state when process-death evidence is unavailable. */
        }
        return;
      }
      this.invalidateVerification(
        c,
        "unavailable",
        "Fresh worker verification observation failed. Retained evidence is historical",
      );
      this.recordObservationError(c, `Worker unavailable: ${String(error).slice(0, 300)}`);
      try {
        if ((await this.tmux.inspect(m)).dead) await this.workerGone(g, c, observationOnly);
      } catch {
        /* Retain the causal error and the separate observation failure. */
      }
      if (!observationOnly && !cancellationSuperseded()) this.failFromSettledError(g, c);
      // Parent/observer failure alone never marks a live TUI lost.
    }
  }
  /** The worker's process is provably gone, so its saved state is final and a failed
   * observation no longer means it might still run. */
  private async workerGone(g: Group, c: Child, observationOnly = false): Promise<void> {
    const admission = () =>
      lifecycleControlDecision({
        type: "observationAdmission",
        childStatus: c.state,
        verifiedProcessStopped: c.verifiedProcessStopped === true,
        processDead: true,
      });
    if (admission() !== "observeProcessDeath" || this.cancellationPending(c)) return;
    c.stalledJobs = [];
    let cleanupError: string | undefined;
    if (!observationOnly || this.ownsObserverLease(g.owner)) {
      try {
        const manifest = this.manifest(c);
        if (manifest) await this.tmux.cancelDeadJobs(manifest);
      } catch (error) {
        cleanupError = String(error).slice(0, 300);
      }
    }
    if (admission() !== "observeProcessDeath" || this.cancellationPending(c)) return;
    this.confirmLaunch(g, c, true, observationOnly);
    const wasActive = active(c);
    // A worker that settled and saved its report before it ended finished its work.
    // One that was still waiting can't be woken any more, so it is lost. A coordinator's
    // goal decides whether it is done, so a stopped coordinator stays lost here.
    const retainedSettled =
      wasActive && !c.spec.assignedGoal && this.settleFromRetained(g, c, true);
    const gone = observationDecision(
      { kind: "child", status: c.state },
      {
        type: "workerGone",
        active: wasActive,
        assignedGoal: !!c.spec.assignedGoal,
        retainedSettled,
        retainedWaiting: c.state === "waiting",
      },
    );
    c.state = gone.state.status;
    if (wasActive && c.state === "lost") c.error = "Pi exited before reporting settlement";
    this.recordObservationError(c, cleanupError);
    if (gone.exited) {
      const finalized = lifecycleTransition(
        { kind: "child", status: c.state, reaped: c.reaped, exited: c.exited },
        { type: "markExited", processProof: true },
      );
      if (finalized.kind !== "child") throw new Error("Invalid child exit finalization");
      c.exited = finalized.exited === true;
    }
  }
  /** Starts the next attempt of a task whose current attempt can no longer run. That attempt's
   * worktree lease passes to the new one. */
  private async launchSuccessor(
    owner: string,
    g: Group,
    c: Child,
    signal: AbortSignal | undefined,
    resume: ResumeFrom,
  ) {
    // An automatic reap of this stopped attempt may have started while resume checked it.
    // Let it end first. Resume continues a reaped attempt as well (#901). A stuck reap must not
    // hold resume forever, so the wait is bounded.
    const reap = this.childReaps.get(c.childId);
    if (reap) {
      await withDeadline(reap, this.successorReapWaitMs, {
        what: `Cleanup of worker ${c.childId}`,
        action: "It goes on in the background. Try the resume again shortly.",
        signal,
        cancelled: "Resume cancelled while the stopped attempt was being reaped. Nothing started.",
      });
      // A finished reap may evict the group. Its stopped attempt must stay visible.
      if (!this.groups.has(g.id)) this.loadRetainedGroup(g.id);
    }
    if (
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "successor",
          facts: {
            resuming: this.resuming.has(c.taskId) || this.reapingChildren.has(c.childId),
            currentAttempt: this.isCurrentTaskAttempt(owner, g, c),
          },
        },
      )
    )
      throw new Error(this.successorRefusal(owner, c));
    this.resuming.add(c.taskId);
    try {
      const leasePolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "successorLease",
          facts: { hasWorktree: !!c.spec.worktree, reaped: c.reaped },
        },
      );
      if (leasePolicy.decision === "releaseWorktree")
        await releaseWorktree(owner, c.taskId, c.childId);
      this.resolvedTask(c);
      return await this.launch(
        {
          ...c.spec,
          displayName: this.canonicalTitle(c),
          background: true,
        },
        owner,
        c.spec.cwd,
        signal,
        undefined,
        { ...resume, stoppedAttempts: this.stoppedAttempts(owner, c.taskId) },
      );
    } finally {
      this.resuming.delete(c.taskId);
    }
  }
  /** Says why a new attempt was refused and how to reach the attempt that blocks it. */
  private successorRefusal(owner: string, c: Child): string {
    if (this.resuming.has(c.taskId))
      return `Task ${c.taskId} is already resuming. Check it with subagent operation=status.`;
    if (this.reapingChildren.has(c.childId))
      return `Worker ${c.childId} is being reaped. Resume its task again once the reap ends.`;
    const { latest, ambiguous } = this.latestTaskAttempt(owner, c);
    if (ambiguous || !latest || latest.childId === c.childId)
      return `Task ${c.taskId} has no single latest attempt. Resume is refused.`;
    return (
      `Task ${c.taskId} already has attempt ${latest.attempt} as child ${latest.childId} ` +
      `in job ${latest.groupId}. Use that child_id with subagent operation=status or prompt, ` +
      `or resume by task_id.`
    );
  }
  /** Attempts of a task that can no longer run: reaped, ended, or never started. */
  private stoppedAttempts(owner: string, taskId: string): AttemptIdentity[] {
    const rows: AttemptIdentity[] = [];
    for (const group of this.groups.values()) {
      if (group.owner !== owner) continue;
      for (const child of group.children) {
        if (child.taskId !== taskId || active(child)) continue;
        if (!child.reaped && !child.exited && !this.launchHadNoEffect(child)) continue;
        rows.push({
          ownerSessionId: owner,
          taskId,
          childId: child.childId,
          attempt: child.attempt,
        });
      }
    }
    return rows;
  }
  /**
   * Resumes an attempt that failed before it wrote its manifest. Its launch gate was never
   * released, so no Pi ran. It starts again from the session it resumed, or from its task.
   */
  private async relaunchUnstarted(
    owner: string,
    g: Group,
    c: Child,
    params: any,
    signal?: AbortSignal,
  ) {
    if (c.spec?.assignedGoal?.backend === "pi-auto")
      throw new Error(
        "Pi Auto bootstrap effects must be reconciled through its saved Goal before retry",
      );
    if (
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "relaunchUnstarted",
          facts: { noEffect: this.launchHadNoEffect(c) },
        },
      )
    )
      throw new Error(
        "Worker has no manifest, and it can't be proven that it never started.\n" +
          "Start a new task instead.",
      );
    // Prompts held for it while it was pending go out with the new attempt.
    const messages = [c.resumeMessage, ...(c.heldPrompts ?? []), params.message].filter(Boolean);
    return await this.launchSuccessor(owner, g, c, signal, {
      child: c,
      sessionFile: c.resumeSessionFile,
      compact: params.compact === true && c.resumeSessionFile !== undefined,
      message: messages.length ? messages.join("\n\n") : undefined,
    });
  }
  private notifyActivity(g: Group, c: Child, sequence: number): void {
    // group/child IDs identify this worker attempt; task IDs may span attempts.
    sequence = Math.max(sequence, c.pendingActivitySequence ?? 0);
    const accepted = this.notify?.({
      kind: "subagent",
      id: `${g.id}:${c.childId}:activity`,
      job_id: g.id,
      child_id: c.childId,
      activity: true,
      through_sequence: sequence,
    });
    if (!accepted) {
      // Quiet-state holds volatile suppression immediately. Keep a second,
      // durable retry obligation so a process restart cannot lose it.
      c.pendingActivitySequence = sequence;
      this.save(g);
    } else if (c.pendingActivitySequence !== undefined) {
      delete c.pendingActivitySequence;
      this.save(g);
    }
  }
  /** Keeps a prompt for a worker that hasn't started, to send with its task. */
  private holdPrompt(g: Group, c: Child, message: string | undefined, stale: boolean) {
    if (!message?.trim())
      throw new Error("A prompt for a worker that hasn't started needs a message");
    if ((c.heldPrompts?.length ?? 0) >= MAX_HELD_PROMPTS)
      throw new Error("Too many prompts are waiting for this worker to start");
    c.heldPrompts = [...(c.heldPrompts ?? []), message.slice(0, 64 * 1024)];
    this.save(g);
    return withStaleNote(
      response(
        this.text(g) + "\nThe worker hasn't started yet. It gets this prompt with its task.",
        {
          operation: "prompt",
          group: this.publicGroup(g),
          job_id: g.id,
          child_id: c.childId,
          prompt_receipt: "held",
        },
      ),
      stale,
    );
  }
  private holdPromptAfterStart(
    g: Group,
    c: Child,
    operation: "prompt" | "resume",
    message: string,
    stale: boolean,
    unconfirmed?: { id: string; note: string },
  ) {
    if (!message.trim() || Buffer.byteLength(message) > TUI_WORKER_MAX_MESSAGE_BYTES)
      throw new Error("Invalid bounded startup prompt");
    if ((c.promptsAfterStart?.length ?? 0) >= MAX_HELD_PROMPTS)
      throw new Error("Too many prompts are waiting for the initial task");
    const prompt = { id: unconfirmed?.id ?? randomBytes(12).toString("hex"), message };
    c.promptsAfterStart = [...(c.promptsAfterStart ?? []), prompt];
    this.save(g);
    return withStaleNote(
      response(unconfirmed?.note ?? "The prompt is held for delivery after the initial task.", {
        operation,
        group: this.publicGroup(g),
        job_id: g.id,
        child_id: c.childId,
        prompt_receipt: "held",
        prompt_request_id: `after-start:${c.childId}:${prompt.id}`,
      }),
      stale,
    );
  }
  /** A prompt whose reply was lost is checked against the worker's durable receipt. Undefined
   * means the worker never recorded it, so sending it again with the same ID cannot copy it. */
  private async recordedPromptReceipt(
    c: Child,
    m: TuiWorkerManifest,
    requestId: string,
  ): Promise<TuiWorkerResponse | "uncertain" | undefined> {
    try {
      const lookup = await lookupTuiWorkerReceipt(m, requestId, { timeoutMs: 2000 });
      const data = lookup.data as { found?: unknown; receipt?: TuiWorkerResponse } | undefined;
      if (lookup.ok && data?.found === false) return undefined;
      if (lookup.ok && data?.found === true && data.receipt) return data.receipt;
    } catch {
      // An unreachable worker leaves its saved receipts on disk.
    }
    try {
      const key = `model:${requestId}`;
      const state = new TuiWorkerStore(c.directory).readState(false);
      const saved = state.receipts[key];
      if (saved?.response) return saved.response;
      if (saved || workerReceiptWasPruned(state, key)) return "uncertain";
      return undefined;
    } catch {
      return "uncertain";
    }
  }
  private async sendPromptsAfterStart(g: Group, c: Child, m: TuiWorkerManifest): Promise<void> {
    const wrapperPolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "sendPromptsAfterStartWrapper",
        facts: { started: c.started, hasPendingPrompts: !!c.promptsAfterStart?.length },
      },
    );
    if (!wrapperPolicy.accepted || wrapperPolicy.decision !== "joinFlight") return;
    const blocked = this.goalPromptCompactionBlockCode(c);
    if (blocked && c.observationError?.startsWith(blocked))
      throw new Error(c.observationError.slice(blocked.length));
    const pending = this.promptsAfterStartFlights.get(c);
    if (pending) return pending;
    const flight = this.sendPromptsAfterStartOnce(g, c, m);
    this.promptsAfterStartFlights.set(c, flight);
    try {
      await flight;
    } finally {
      if (this.promptsAfterStartFlights.get(c) === flight) this.promptsAfterStartFlights.delete(c);
    }
  }
  private async prepareManagedGoalPrompt(
    g: Group,
    c: Child,
    m: TuiWorkerManifest,
    signal?: AbortSignal,
  ): Promise<void> {
    const assignment = c.spec.assignedGoal!;
    const owner = g.owner,
      generation = this.generation,
      observationEpoch = this.observationEpochs.get(c.childId) ?? 0,
      spec = JSON.stringify(c.spec),
      manifest = JSON.stringify(m),
      ref = this.goalChild(g, c),
      report = c.report,
      queuedPrompt = c.promptsAfterStart?.[0];
    const sameAttempt = () => {
      try {
        return (
          this.lifecycleContext(owner) &&
          this.generation === generation &&
          this.groups.get(g.id) === g &&
          g.children.includes(c) &&
          !c.reaped &&
          !c.exited &&
          !this.cancellationSuperseded(c, observationEpoch) &&
          JSON.stringify(c.spec) === spec &&
          JSON.stringify(this.manifest(c)) === manifest &&
          m.ownerSessionId === owner &&
          m.groupId === g.id &&
          m.attempt === c.attempt
        );
      } catch {
        return false;
      }
    };
    const recheck = () => {
      if (
        !sameAttempt() ||
        !this.lifecycleContext(owner, signal) ||
        this.observationSuperseded(g, c) ||
        g.cancelled ||
        g.reaping ||
        this.reapingChildren.has(c.childId) ||
        c.pendingAcceptanceAmendment ||
        !this.launchReady(assignment) ||
        (g.launchMode === "pi-auto-controller"
          ? this.disposition() !== "full" || assignment.backend !== "pi-auto"
          : this.disposition() !== (g.launchMode === "guard-only" ? "guard-only" : "native"))
      )
        throw new Error("Goal prompt authority changed. No new prompt was sent");
      const current = this.goalManifest(owner, ref, assignment.entryId);
      if (current.g !== g || current.c !== c || JSON.stringify(current.m) !== manifest)
        throw new Error("Goal prompt worker identity changed. No new prompt was sent");
    };
    const observeActive = async () => {
      recheck();
      const goal = await this.goalRequest(
        owner,
        ref,
        assignment.entryId,
        { operation: "observe" },
        30_000,
        signal,
      );
      recheck();
      if (
        lifecycleControlDecision({ type: "goalPromptStatus", active: goal.status === "active" }) ===
        "goalPromptRejected"
      )
        throw new Error("Goal execution is paused or final. No new prompt was sent");
    };
    await observeActive();
    // A held prompt may already have consumed the same measured warning.
    if (c.requiresCompaction !== true) return;
    try {
      const compacted = await callTuiWorker(
        m,
        { operation: "compact" },
        {
          timeoutMs: 300_000,
          signal,
          ...(queuedPrompt
            ? { requestId: `goal-prompt-compact:${c.childId}:${queuedPrompt.id}` }
            : {}),
        },
      );
      if (!compacted.ok || compacted.receipt !== "applied")
        throw new Error(
          `Compaction receipt was not successful. ${
            !compacted.ok ? compacted.message : compacted.receipt
          }`,
        );
    } catch (error) {
      let discarded = 0;
      // A held request may already have a receipt after a lost acknowledgment.
      // Only the unchanged attempt's definitely unsent queue can be discarded.
      if (sameAttempt() && c.promptsAfterStart?.length) {
        try {
          const state = new TuiWorkerStore(c.directory).readState(false);
          if (
            c.promptsAfterStart.every((prompt) => {
              const key = `model:after-start:${c.childId}:${prompt.id}`;
              return !state.receipts[key] && !workerReceiptWasPruned(state, key);
            })
          ) {
            discarded = this.discardPromptsAfterStart(c);
            this.save(g);
          }
        } catch {
          // Unverifiable delivery evidence must never authorize deleting prompts.
        }
      }
      const queue = discarded
        ? `${discarded} queued ${discarded === 1 ? "prompt was" : "prompts were"} not sent. `
        : "";
      const message =
        "Goal compaction was not confirmed. No new prompt was sent. " +
        queue +
        "Inspect compaction and use explicit lifecycle controls before reissuing. " +
        String(error);
      if (sameAttempt()) {
        const blocked = this.goalPromptCompactionBlockCode(c);
        if (blocked) {
          // Uncertain queued delivery cannot be discarded or automatically retried.
          c.observationError = blocked + message;
          this.save(g);
        }
      }
      throw new Error(message, { cause: error });
    }
    await observeActive();
    // Consume this measured warning, not the retained report or cumulative usage.
    if (c.report === report) c.requiresCompaction = false;
  }
  private async sendPromptsAfterStartOnce(g: Group, c: Child, m: TuiWorkerManifest): Promise<void> {
    while (c.promptsAfterStart?.length) {
      if (
        !nativeLaunchAuthorized(
          {},
          {
            type: "authorize",
            action: "sendPromptsAfterStart",
            facts: {
              closed: this.closed || this.reapReserved,
              canceled:
                g.cancelled || g.reaping || c.state === "cancelled" || c.launch?.rec === "failed",
              reaped: c.reaped,
              exited: c.exited,
              ready: this.launchReady(c.spec.assignedGoal),
              disposition: this.disposition(),
              launchMode: g.launchMode,
              piAutoController:
                g.launchMode === "pi-auto-controller" &&
                c.spec.assignedGoal?.backend === "pi-auto" &&
                this.piAutoControllerReady(),
            },
          },
        )
      )
        return;
      const prompt = c.promptsAfterStart[0];
      if (c.spec.assignedGoal && c.requiresCompaction === true) {
        const prior = await lookupTuiWorkerReceipt(m, `after-start:${c.childId}:${prompt.id}`, {
          timeoutMs: 2000,
        });
        const data = prior.data as { found?: boolean } | undefined;
        if (!prior.ok || typeof data?.found !== "boolean")
          throw new Error("Queued Goal prompt receipt is unavailable. Inspect before reissuing");
        // Existing receipts replay delivery evidence, never dispatch new input.
        if (!data.found) {
          const state = new TuiWorkerStore(c.directory).readState(false);
          if (workerReceiptWasPruned(state, `model:after-start:${c.childId}:${prompt.id}`))
            throw new Error("Queued Goal prompt delivery is uncertain. Inspect before reissuing");
          await this.prepareManagedGoalPrompt(g, c, m);
        }
        if (c.promptsAfterStart?.[0]?.id !== prompt.id || this.observationSuperseded(g, c)) return;
      }
      const queued = await callTuiWorker(
        m,
        { operation: "prompt", mode: "steer", message: prompt.message },
        { requestId: `after-start:${c.childId}:${prompt.id}`, enqueueAck: true },
      );
      const receiptPolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "afterStartPromptResult",
          facts: {
            queuedOk: queued.ok,
            closed: this.closed,
            promptMatches: c.promptsAfterStart?.[0]?.id === prompt.id,
            canceled: g.cancelled,
            reaping: g.reaping,
            reaped: c.reaped,
            exited: c.exited,
          },
        },
      );
      if (receiptPolicy.decision === "failPrompt")
        throw new Error(`Startup prompt was not queued. ${queued.code ?? "unavailable"}`);
      if (receiptPolicy.decision === "return") return;
      c.promptsAfterStart.shift();
      if (!c.promptsAfterStart.length) delete c.promptsAfterStart;
      if (receiptPolicy.decision === "consumePromptRunning")
        publishLifecycleControl(c, g, { type: "publishPrompt", running: true });
      this.save(g);
      this.notifyActivity(g, c, queued.sequence);
    }
  }
  private confirmLaunch(
    g: Group,
    c: Child,
    processGone = false,
    observationOnly = false,
  ): InitialDispatch | undefined {
    if (!c.launch) return;
    const legacy = c.launch.rec === "failed" && !c.launch.started && !c.launch.noEffect;
    if (
      !legacy &&
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "confirm",
          facts: {
            launching: c.launch.rec === "launching",
            failing: this.failingLaunches.has(c),
          },
        },
      )
    )
      return;
    if (legacy && this.failingLaunches.has(c)) return;
    let dispatch: InitialDispatch;
    try {
      dispatch = readInitialDispatch(c.directory, c.childId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "none";
      throw error;
    }
    const evidence = { epoch: parentEpoch(), dispatch, processAlive: !processGone };
    let launch = c.launch;
    const confirmPolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "confirmPath",
        facts: {
          legacy,
          dispatchDispatched: dispatch === "dispatched",
          processGone,
          epochDifferent: launch.epoch !== evidence.epoch,
        },
      },
    );
    if (confirmPolicy.decision === "recoverLegacy")
      launch = recoverLegacyLaunch(launch, dispatch, processGone, evidence.epoch);
    else if (confirmPolicy.decision === "confirmDispatch")
      launch = doConfirm({ launch, failing: false }, evidence).launch;
    else if (confirmPolicy.decision === "adopt") {
      const store = new TuiWorkerStore(c.directory);
      if (
        (!observationOnly || this.ownsObserverLease(g.owner)) &&
        existsSync(store.path("launch-intent.json"))
      )
        writeFileSync(store.path("launch-abort"), "abort\n", { mode: 0o600 });
      launch = doAdopt({ launch, failing: false }, evidence).launch;
    }
    const confirmOutcome = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "confirmRecordOutcome",
        facts: { sameRecord: launch === c.launch, nextLaunch: launch },
      },
    );
    if (confirmOutcome.decision === "retain") return dispatch;
    setLaunchRecord(c, launch);
    if (confirmOutcome.decision === "unstartedFailure") {
      c.state = observationDecision(
        { kind: "child", status: c.state },
        { type: "unstartedLaunchPublished", policyStatus: confirmOutcome.childState },
      ).state.status;
      if (c.state !== "cancelled")
        c.error = "The previous launch ended without dispatching its prompt";
      if (!observationOnly) this.save(g);
      return dispatch;
    }
    const sequence = new TuiWorkerStore(c.directory).readState(false).sequence;
    delete c.heldPrompts;
    c.state = observationDecision(
      { kind: "child", status: c.state },
      { type: "initialLaunchPublished", confirmed: true },
    ).state.status;
    if (!observationOnly) {
      this.save(g);
      // Initial activity is reported after dispatch, not at queue time.
      this.notifyActivity(g, c, sequence);
    }
    return dispatch;
  }
  private resolvedTask(c: Child): string {
    if (c.resolvedTask !== undefined) return c.resolvedTask;
    const group = [...this.groups.values()].find((item) => item.children.includes(c));
    let task = c.spec.task;
    if (group?.mode === "chain") {
      const index = group.children.indexOf(c);
      const previous = index > 0 ? group.children[index - 1].report : undefined;
      const text = previous ? messageText((readPrivateJson(previous) as any).assistant) : "";
      task = task.replaceAll("{previous}", text);
    }
    if (Buffer.byteLength(task) > TUI_WORKER_MAX_MESSAGE_BYTES)
      throw new Error("Resolved task exceeds the worker prompt limit");
    c.resolvedTask = task;
    return task;
  }
  private async startPrompt(g: Group, c: Child, m: TuiWorkerManifest): Promise<void> {
    if (this.observationSuperseded(g, c)) return;
    const promptPolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "startPrompt",
        facts: {
          closed: this.closed || this.reapReserved,
          canceled: g.cancelled,
          ready: this.launchReady(c.spec.assignedGoal),
          disposition: this.disposition(),
          launchMode: g.launchMode,
          assignedGoal: !!c.spec.assignedGoal,
          piAutoController:
            g.launchMode === "pi-auto-controller" &&
            c.spec.assignedGoal?.backend === "pi-auto" &&
            this.piAutoControllerReady(),
          compactBeforePrompt: c.compactBeforePrompt,
        },
      },
    );
    if (!promptPolicy.accepted) return;
    if (!c.launch) restoreLaunchRecord(c, parentEpoch(), Date.now() + LAUNCH_DEADLINE_MS, true);
    const modePolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "startPromptMode",
        facts: { launchMode: g.launchMode },
      },
    );
    if (modePolicy.decision === "sendMode") await this.sendMode(g, c, m);
    if (this.observationSuperseded(g, c)) return;
    if (promptPolicy.decision === "goal") {
      // The same managed worker owns the task. Its authenticated Goal engine,
      // not an additional generic task prompt, performs the initial dispatch.
      setLaunchRecord(c, { rec: "started", confirmedBy: "goal" });
      publishLifecycleControl(c, g, { type: "publishGoalStart" });
      this.save(g);
      return;
    }
    this.resolvedTask(c);
    this.save(g);
    if (promptPolicy.decision === "compact") {
      const compacted = await callTuiWorker(
        m,
        { operation: "compact" },
        { requestId: `resume-compact:${c.childId}`, timeoutMs: 300_000 },
      );
      if (this.observationSuperseded(g, c)) return;
      if (!compacted.ok)
        throw new Error(`Resume compaction not confirmed: ${compacted.code}: ${compacted.message}`);
    }
    const task = c.resumeSessionFile
      ? `Continue the retained session, not a new assignment. ` +
        `Latest parent instruction: ${c.resumeMessage ?? "Continue from the saved checkpoint."}`
      : this.resolvedTask(c) +
        (c.resumeMessage ? `\n\nLatest parent instruction: ${c.resumeMessage}` : "");
    const prompt =
      `Task: ${task}\n\nAcceptance criteria: ${JSON.stringify(c.spec.acceptance ?? [])}\n` +
      heldPromptText(c) +
      `Report useful findings with notify_parent and your outcome with task_outcome. ` +
      `A delivered outcome runs configured verification before completion. ` +
      `Failures are reported back for correction. ` +
      `You may call verify to start configured checks explicitly. ` +
      `It does not itself claim delivery. The parent handles pane cleanup.`;
    if (this.observationSuperseded(g, c)) return;
    const accepted = await callTuiWorker(
      m,
      { operation: "prompt", mode: "steer", message: prompt },
      { requestId: `initial:${c.childId}`, enqueueAck: true },
    );
    if (this.observationSuperseded(g, c)) return;
    const receiptPolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "initialPromptReceipt",
        facts: { receiptAccepted: accepted.ok, receipt: accepted.receipt },
      },
    );
    if (receiptPolicy.decision === "receiptFailure")
      throw new Error(`Initial prompt not confirmed: ${accepted.code}`);
    if (receiptPolicy.decision === "receiptUndecided")
      throw new Error("Initial prompt dispatch is undecided");
    this.save(g);
  }
  lifecycleContext(owner?: string, signal?: AbortSignal, checkReservation = true): boolean {
    return publicationStep(
      { kind: "context", owner: this.owner, closed: this.closed, reapReserved: this.reapReserved },
      {
        type: "context",
        expectedOwner: owner,
        aborted: signal?.aborted === true,
        checkReservation,
      },
    ).accepted;
  }
  private lifecycleFlight(event: PublicationEvent<Promise<void>>): void {
    const result = publicationStep(
      { kind: "flights", refresh: this.refreshFlight, reaps: [...this.reapFlights] },
      event,
    );
    if (!result.accepted || result.state.kind !== "flights") return;
    this.refreshFlight = result.state.refresh;
    this.reapFlights = new Set(result.state.reaps);
  }
  private publication(c: Child): Publication {
    return {
      kind: "publication",
      delivered: c.terminalNotification,
      retry: c.terminalNotificationRetry,
      failure: c.terminalNotificationFailure,
    };
  }
  private applyPublication(c: Child, state: Publication): void {
    if (state.delivered !== undefined) c.terminalNotification = state.delivered;
    c.terminalNotificationRetry = state.retry;
    c.terminalNotificationFailure = state.failure;
  }
  /** A refresh the caller needs. It fails with a plain error instead of waiting forever. */
  private boundedRefresh(owner: string, what: string, target?: Group): Promise<void> {
    return withDeadline(this.refresh(owner, target), BOUNDED_REFRESH_MS, {
      what,
      action: "Another worker operation holds the queue. Check subagent operation=list and retry.",
    });
  }
  async refresh(owner: string, reapTarget?: Group): Promise<void> {
    // A timer tick (or an impatient caller) joins the in-flight pass instead of
    // appending another full-group scan to the serialized mutation queue.
    // Targeted reap and Goal readiness refreshes never join an unrelated scan.
    const admission = publicationStep(
      { kind: "flights", refresh: this.refreshFlight, reaps: [...this.reapFlights] },
      { type: "inspectRefresh" },
    );
    if (!reapTarget && !admission.accepted) return this.refreshFlight;
    const autoReap: Group[] = [];
    const autoReapChildren: { group: Group; child: Child }[] = [];
    const flight = Promise.resolve().then(async () => {
      if (this.closed || this.reapReserved) return;
      this.resolveReapingCompletions(owner);
      if (
        !publicationStep(
          { kind: "refresh", closed: this.closed, owner },
          {
            type: "scanGroup",
            owner,
            reaping: false,
          },
        ).accepted
      )
        return;
      await Promise.all(
        [...(reapTarget ? [reapTarget] : this.groups.values())].map((g) =>
          this.refreshGroup(g, async () => {
            const scanState = { kind: "refresh" as const, closed: false, owner };
            if (
              !publicationStep(scanState, {
                type: "scanGroup",
                owner: g.owner,
                reaping: g.reaping === true,
              }).accepted
            )
              return;
            if (g.children.every((c) => c.reaped === true && !active(c))) {
              for (const c of g.children) {
                if (!this.cancellationSuperseded(c) && c.pendingActivitySequence !== undefined)
                  this.notifyActivity(g, c, c.pendingActivitySequence);
                this.notifyTerminal(g, c);
              }
              this.save(g);
              return;
            }
            const lease = publicationStep(scanState, {
              type: "foregroundLease",
              background: g.background,
              cancelled: g.cancelled,
              parentOwnerToken: g.parentOwnerToken,
              currentParentToken: g.background
                ? g.parentOwnerToken
                : this.processToken(process.pid),
            });
            if (lease.accepted && lease.cancelForeground) await this.cancelGroup(g);
            if (
              !this.reapReserved &&
              g.children.some((c) => c.state === "pending") &&
              !g.cancelled
            ) {
              const caller = await this.tmux.resolveCaller();
              if (
                caller.socketPath === g.caller.socketPath &&
                caller.serverEpoch === g.caller.serverEpoch
              )
                g.caller = caller;
            }
            for (const c of g.children) {
              if (this.childLaunches.has(c) || this.cancellationSuperseded(c)) continue;
              if (c.reaped || c.state === "pending" || (c.state === "skipped" && !c.started)) {
                if (c.pendingActivitySequence !== undefined)
                  this.notifyActivity(g, c, c.pendingActivitySequence);
                continue;
              }
              await this.observe(g, c);
            }
            for (const c of g.children)
              if (!c.reaped && !this.childLaunches.has(c) && !this.cancellationSuperseded(c))
                await this.exitFinishedWorker(g, c);
            let launchReady = false;
            let launchDisposition: Disposition | undefined;
            if (!this.reapReserved && !g.cancelled) {
              const controllerGroup =
                g.launchMode === "pi-auto-controller" &&
                g.children.length === 1 &&
                g.children[0]?.spec.assignedGoal?.backend === "pi-auto";
              launchReady = controllerGroup
                ? this.launchReady(g.children[0]?.spec.assignedGoal)
                : this.ready();
              if (launchReady) launchDisposition = this.disposition();
            }
            const groupLaunchPolicy = nativeLaunchPolicy(
              {},
              {
                type: "authorize",
                action: "scheduleGroup",
                facts: {
                  reapReserved: this.reapReserved,
                  canceled: g.cancelled,
                  ready: launchReady,
                  disposition: launchDisposition,
                  launchMode: g.launchMode,
                  piAutoController:
                    g.launchMode === "pi-auto-controller" &&
                    g.children.length === 1 &&
                    g.children[0]?.spec.assignedGoal?.backend === "pi-auto" &&
                    this.piAutoControllerReady(),
                },
              },
            );
            if (groupLaunchPolicy.decision === "scheduleGroup") {
              let running = g.children.filter(
                (c) => c.state === "running" || c.state === "launching" || c.state === "waiting",
              ).length;
              const launches: Promise<void>[] = [];
              for (const [index, c] of g.children.entries()) {
                const candidatePolicy = nativeLaunchPolicy(
                  {},
                  {
                    type: "scheduleCandidate",
                    facts: {
                      closed: this.closed || this.reapReserved,
                      candidatePending: c.state === "pending",
                      runningCount: running,
                    },
                  },
                );
                if (!candidatePolicy.accepted || candidatePolicy.decision === "continue") continue;
                let chainReady = true;
                let priorActive = false;
                if (g.mode === "chain" && index > 0) {
                  const prior = g.children[index - 1];
                  priorActive = active(prior);
                  if (!priorActive && prior.spec.verification?.length) {
                    let priorManifest: TuiWorkerManifest | undefined;
                    try {
                      priorManifest = this.manifest(prior);
                    } catch {
                      this.invalidateVerification(
                        prior,
                        "unavailable",
                        "Prior worker manifest unavailable",
                      );
                    }
                    this.currentVerification(prior, priorManifest);
                  }
                  chainReady =
                    prior.state === "completed" &&
                    (!prior.spec.verification?.length ||
                      (prior.verification as any)?.status === "passed");
                }
                const chainPolicy = nativeLaunchPolicy(
                  {},
                  {
                    type: "scheduleChain",
                    facts: {
                      chain: g.mode === "chain" && index > 0,
                      priorActive,
                      priorSatisfied: chainReady,
                    },
                  },
                );
                if (!chainPolicy.accepted || chainPolicy.decision === "break") break;
                if (chainPolicy.decision === "skipChild") {
                  c.state = observationDecision(
                    { kind: "child", status: c.state },
                    { type: "skipLaunch" },
                  ).state.status;
                  continue;
                }
                await this.serial(async () => {
                  if (
                    this.closed ||
                    this.reapReserved ||
                    g.cancelled ||
                    g.reaping ||
                    c.state !== "pending" ||
                    this.cancellationPending(c)
                  )
                    return;
                  c.state = observationDecision(
                    { kind: "child", status: c.state },
                    { type: "beginLaunch" },
                  ).state.status;
                  setLaunchRecord(
                    c,
                    doBegin(parentEpoch(), Date.now() + LAUNCH_DEADLINE_MS).launch,
                  );
                  const launchAllowed = () =>
                    c.launch?.rec === "launching" &&
                    c.state !== "cancelled" &&
                    !g.cancelled &&
                    !this.cancellationPending(c);
                  this.save(g);
                  running++;
                  const flight = Promise.resolve()
                    .then(async () => {
                      let launchRequested = false;
                      try {
                        if (!launchAllowed())
                          throw new LaunchFailedBeforeProcess("Launch cancelled");
                        const existing = g.children
                          .map((child) => this.manifest(child))
                          .find(Boolean);
                        const contract = this.workerLaunchContract(c.spec.assignedGoal);
                        const contractPolicy = nativeLaunchPolicy(
                          {},
                          {
                            type: "authorize",
                            action: "launchContract",
                            facts: {
                              contractLaunchMode: contract.launchMode,
                              launchMode: g.launchMode,
                            },
                          },
                        );
                        if (contractPolicy.decision === "rejectContract")
                          throw new Error(
                            "Current launcher does not match retained group authority",
                          );
                        // Disk executable paths never authorize new launches.
                        g.launcher = contract.launcher;
                        const roleModel = this.resolveRoleModel(c.spec.model);
                        this.resolvedTask(c);
                        this.save(g);
                        launchRequested = true;
                        const manifest = await this.tmux.launch({
                          launchAllowed,
                          directory: c.directory,
                          ownerSessionId: owner,
                          taskId: c.taskId,
                          groupId: g.id,
                          childId: c.childId,
                          attempt: c.attempt ?? 1,
                          caller: g.caller,
                          cwd: c.spec.cwd,
                          activityCwd: c.spec.worktreeInfo?.path ?? c.spec.cwd,
                          worktreeRoot: c.spec.worktreeInfo?.path,
                          foreground: !g.background,
                          groupWindowId: existing?.placement?.windowId,
                          windowName:
                            g.windowName ??
                            subagentTmuxName(g.children[0].spec.task, g.children[0].spec.name),
                          paneTitle: c.spec.tmuxAlias ?? subagentTmuxName(c.spec.task, c.spec.name),
                          displayName:
                            c.spec.displayName ??
                            canonicalSubagentName(c.spec.task, undefined, c.spec.name),
                          nameWindow: g.renameWindowWithFirstChild === true && c === g.children[0],
                          parentDisposition: this.disposition(),
                          launcher: g.launcher,
                          launchMode: g.launchMode,
                          model: roleModel,
                          routingEnvironment: this.routingEnvironment(roleModel),
                          tools: c.spec.tools,
                          systemPrompt: c.spec.systemPrompt,
                          acceptance: c.spec.acceptance,
                          acceptanceRevision: c.spec.acceptanceRevision ?? 1,
                          verification: c.spec.verification,
                          cleanupWorktreesOnReap: c.spec.cleanupWorktreesOnReap === true,
                          automaticWorktrees: c.spec.automaticWorktrees === true,
                          piAutoRepositories:
                            c.spec.assignedGoal?.backend === "pi-auto"
                              ? c.spec.assignedGoal.repos
                              : undefined,
                          piAutoOriginBindings: c.spec.hostGoalOrigins,
                          piAutoStateDirectory: c.spec.piAutoStateDirectory,
                          piAutoResumeDraftId: c.spec.piAutoResumeDraftId,
                          piAutoPriorResourceRecordPath: c.spec.piAutoPriorResourceRecordPath,
                          piAutoPriorManifestPath: c.spec.piAutoPriorManifestPath,
                          piAutoResumeRepositoryBindings: c.spec.piAutoResumeRepositoryBindings,
                          worktreeIdentity: c.spec.worktreeInfo?.identity,
                          resumeSessionFile: c.resumeSessionFile,
                          operatorCapabilityHash: createHash("sha256")
                            .update(c.operatorCapability)
                            .digest("hex"),
                          assignedGoal: c.spec.assignedGoal,
                        });
                        if (!manifest.activityCwd)
                          throw new Error("Worker launch-time checkout identity unavailable");
                        await this.serial(async () => {
                          c.activityCwd = manifest.activityCwd;
                          this.save(g);
                        });
                        if (!launchAllowed()) throw new Error("Launch reservation ended");
                        await this.tmux.waitReady(manifest, workerReadyTimeoutMs(manifest));
                        if (!launchAllowed()) throw new Error("Launch reservation ended");
                        await this.startPrompt(g, c, manifest);
                      } catch (error) {
                        if (c.state === "cancelled") {
                          const manifest = this.manifest(c);
                          if (manifest) await this.tmux.stopFailedStartup(manifest);
                          else await this.tmux.stopUncommittedStartup(c.directory);
                        } else if (!this.cancellationPending(c)) {
                          const failure = launchRequested
                            ? error
                            : new LaunchFailedBeforeProcess(error);
                          c.error = (await this.failLaunch(c, failure)).slice(0, 1000);
                        }
                      }
                      await this.serial(async () => {
                        this.notifyTerminal(g, c);
                        this.save(g);
                      });
                    })
                    .finally(() => {
                      if (this.childLaunches.get(c) === flight) this.childLaunches.delete(c);
                    });
                  this.childLaunches.set(c, flight);
                  launches.push(flight);
                });
                if (g.mode === "chain") break;
              }
              await Promise.all(launches);
            }
            for (const c of g.children) this.notifyTerminal(g, c);
            this.save(g);
            if (
              !g.children.some((c) => this.autoReapRefused(c)) &&
              (await this.goalAttemptReapsOnItsOwn(owner, g))
            )
              autoReap.push(g);
            else
              for (const c of g.children)
                if (!this.autoReapRefused(c) && this.reapsOnItsOwn(owner, g, c))
                  autoReapChildren.push({ group: g, child: c });
          }),
        ),
      );
      if (
        !reapTarget &&
        [...this.groups.values()].some(
          (group) => group.owner === owner && group.children.some((child) => child.reaped !== true),
        )
      )
        await this.observeDescendants(owner, false);
      this.evictRetainedGroups(owner);
    });
    // Target-only cleanup and readiness refreshes are not the shared scheduler refresh.
    this.lifecycleFlight({ type: reapTarget ? "beginReap" : "beginRefresh", flight });
    try {
      await flight;
    } finally {
      this.lifecycleFlight({ type: reapTarget ? "endReap" : "endRefresh", flight });
    }
    if (this.closed) return;
    // Reap cleanup runs outside refresh so list and other read-only observations stay responsive.
    // Track these flights so shutdown still waits for their durable completion.
    const startReap = (flight: Promise<void>) => {
      this.lifecycleFlight({ type: "beginReap", flight });
      void flight.finally(() => this.lifecycleFlight({ type: "endReap", flight })).catch(() => {});
    };
    for (const { group, child } of autoReapChildren) {
      const flight = this.reapSettledChild(owner, group, child);
      if (cleansWorktree(child)) startReap(flight);
      else await flight.catch(() => undefined);
    }
    for (const g of autoReap) {
      const flight = this.reapGroup(g, owner, [], { automaticReap: true }).catch((error) => {
        const child = g.children[0];
        if (child) this.notifyAutomaticReapRefusal(g, child, error);
      });
      if (g.children.some(cleansWorktree)) startReap(flight);
      else await flight;
    }
  }
  /** Only observations of the same group join. Slow workers never hold the global queue. */
  private refreshGroup(g: Group, run: () => Promise<void>): Promise<void> {
    return this.groupRefreshes.get(g) ?? this.groupSerial(g, run);
  }
  private groupSerial(g: Group, run: () => Promise<void>): Promise<void> {
    const flight = (this.groupRefreshes.get(g) ?? Promise.resolve())
      .catch(() => undefined)
      .then(run)
      .finally(() => {
        if (this.groupRefreshes.get(g) === flight) this.groupRefreshes.delete(g);
      });
    this.groupRefreshes.set(g, flight);
    return flight;
  }
  private async expireLaunch(g: Group, c: Child, observationOnly = false): Promise<boolean> {
    if (
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "expire",
          facts: {
            launching: c.launch?.rec === "launching",
            deadlinePassed: c.launch?.rec === "launching" && Date.now() >= c.launch.deadline,
          },
        },
      )
    )
      return false;
    const epoch = c.launch.epoch;
    const current = parentEpoch();
    const timeoutPolicy = nativeLaunchPolicy(
      {},
      {
        type: "authorize",
        action: "timeoutPath",
        facts: {
          launching: true,
          epochCurrent: epoch === current,
          validPreviousEpoch: /^[1-9][0-9]*:[0-9]+$/.test(epoch),
        },
      },
    );
    if (!timeoutPolicy.accepted || timeoutPolicy.decision === "defer") return false;
    if (timeoutPolicy.decision === "recover") {
      const parentPolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "timeoutParentResult",
          facts: { parentProcessAlive: await processIsAlive(Number(epoch.split(":")[0]), epoch) },
        },
      );
      if (parentPolicy.decision === "defer") return false;
      const manifest = this.manifest(c);
      const hasManifestProcess = !!manifest?.panePid && !!manifest.paneProcessToken;
      const manifestProcessAlive = hasManifestProcess
        ? await processIsAlive(manifest.panePid!, manifest.paneProcessToken!)
        : false;
      const manifestPolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "timeoutManifestResult",
          facts: {
            manifestPresent: !!manifest,
            manifestProcessKnown: hasManifestProcess,
            manifestProcessAlive,
          },
        },
      );
      let stopped = false;
      try {
        if (manifestPolicy.decision === "stopUncommitted") {
          await this.tmux.stopUncommittedStartup(c.directory);
          stopped = true;
          this.confirmLaunch(g, c, true, observationOnly);
        } else if (manifestPolicy.decision === "inspectPane" && manifest) {
          const inspection = await this.tmux.inspect(manifest);
          const inspectionPolicy = nativeLaunchPolicy(
            {},
            {
              type: "authorize",
              action: "timeoutInspectResult",
              facts: { paneDead: inspection.dead },
            },
          );
          if (inspectionPolicy.decision === "defer") return false;
          stopped = true;
          await this.workerGone(g, c, observationOnly);
        }
      } catch (error) {
        if (!stopped) {
          c.observationError = String(error).slice(0, 300);
          return false;
        }
        setLaunchRecord(c, { rec: "failed", started: false, noEffect: false });
        c.state = observationDecision(
          { kind: "child", status: c.state },
          { type: "launchFailurePublished", stopped: true },
        ).state.status;
        c.error = "The launch was stopped. Its first prompt could not be read.";
      }
      if (stopped) {
        this.save(g);
        return true;
      }
    }
    c.error = await this.failLaunch(c, new Error("Launch deadline passed"));
    this.save(g);
    return true;
  }
  /** Keep an unconfirmed launch tracked until its process has ended. */
  private async failLaunch(c: Child, error: unknown): Promise<string> {
    const reason = error instanceof Error ? error.message : String(error);
    if (
      !nativeLaunchAuthorized(
        {},
        {
          type: "authorize",
          action: "fail",
          facts: { launching: c.launch?.rec === "launching" },
        },
      )
    )
      return reason;
    let stopped = false;
    try {
      const m = this.manifest(c);
      const epoch = parentEpoch();
      const needsLiveProcess = !this.failingLaunches.has(c) && c.launch.epoch !== epoch;
      const processAlive =
        needsLiveProcess && m?.panePid && m.paneProcessToken
          ? await processIsAlive(m.panePid, m.paneProcessToken)
          : false;
      const evidence = {
        epoch,
        dispatch: "none" as InitialDispatch,
        processAlive: !!processAlive,
      };
      const failureStatePolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "failState",
          facts: { alreadyFailing: this.failingLaunches.has(c) },
        },
      );
      const failing =
        failureStatePolicy.decision === "alreadyFailing"
          ? { launch: c.launch, failing: true }
          : doFail({ launch: c.launch, failing: false }, evidence);
      this.failingLaunches.add(c);
      const stopPolicy = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "failurePath",
          facts: {
            manifestPresent: !!m,
            beforeProcessFailure: error instanceof LaunchFailedBeforeProcess,
          },
        },
      );
      if (stopPolicy.decision === "manifestStop" && m) {
        const store = new TuiWorkerStore(c.directory);
        if (!existsSync(store.path("launch-ready")))
          writeFileSync(store.path("launch-abort"), "abort\n", { mode: 0o600 });
        await this.tmux.stopFailedStartup(m);
      } else if (stopPolicy.decision === "uncommittedStop") {
        await this.tmux.stopUncommittedStartup(c.directory);
      }
      stopped = true;
      // The worker can dispatch while it stops. Only this read decides what it did.
      const dispatch =
        error instanceof LaunchFailedBeforeProcess
          ? "none"
          : readInitialDispatch(c.directory, c.childId);
      setLaunchRecord(
        c,
        doStopFailed(failing, { ...evidence, dispatch, processAlive: false }).launch,
      );
      this.failingLaunches.delete(c);
      c.state = observationDecision(
        { kind: "child", status: c.state },
        { type: "launchFailurePublished", stopped: true },
      ).state.status;
      return `${reason}\nThe worker was stopped.`;
    } catch (stopError) {
      if (stopped) {
        setLaunchRecord(c, { rec: "failed", started: false, noEffect: false });
        this.failingLaunches.delete(c);
        c.state = observationDecision(
          { kind: "child", status: c.state },
          { type: "launchFailurePublished", stopped: true },
        ).state.status;
        return `${reason}\nThe launch was stopped. Its first prompt could not be read.`;
      }
      c.state = observationDecision(
        { kind: "child", status: c.state },
        { type: "launchFailurePublished", stopped: false },
      ).state.status;
      return `${reason}\nThe worker could not be stopped. ${String(stopError)}`;
    }
  }
  /** A delivered, ended child is cleaned up independently of its siblings and outcome. */
  private reapsOnItsOwn(owner: string, g: Group, c: Child): boolean {
    if (
      lifecycleDecision({
        type: "settledReapCandidate",
        background: g.background,
        groupReaping: g.reaping === true,
        reapReserved:
          this.reapReserved || this.reapingChildren.has(c.childId) || this.resuming.has(c.taskId),
        childReaped: c.reaped === true,
        status: c.state,
      }) !== true
    )
      return false;
    if (
      lifecycleDecision({
        type: "settledReapNotificationProof",
        notificationCurrent: c.terminalNotification === terminalToken(c),
      }) !== true
    )
      return false;
    let neverLaunched: boolean;
    let completionDelivered: boolean;
    try {
      neverLaunched =
        this.launchHadNoEffect(c) ||
        (c.spec?.assignedGoal?.backend !== "pi-auto" &&
          !c.started &&
          !c.launch &&
          !this.manifest(c));
      if (
        lifecycleDecision({
          type: "settledReapProcessProof",
          exited: c.exited === true,
          neverLaunched,
        }) !== true
      )
        return false;
      completionDelivered = this.completionDelivered?.(terminalNotificationId(g, c)) === true;
    } catch {
      return false;
    }
    if (
      lifecycleDecision({
        type: "settledReapDeliveryProof",
        completionDelivered,
      }) !== true
    )
      return false;
    return true;
  }
  private async canAutoReapDescendants(owner: string, g: Group, c: Child): Promise<boolean> {
    let nested: Group[];
    try {
      nested = this.descendantGroups(owner, [{ ...g, children: [c] }]);
    } catch {
      return false;
    }
    if (!nested.length) return false;
    const ancestors = [{ ...g, children: [c] }, ...nested];
    const descendants: Extract<LifecycleEvent, { type: "autoReapDescendants" }>["descendants"] = [];
    for (const group of nested) {
      const ownerChild = ancestors
        .flatMap((ancestor) => ancestor.children.map((child) => ({ ancestor, child })))
        .find(({ child }) => child.workerSessionId === group.owner);
      let ownerProcessGone: boolean | "unknown" = "unknown";
      if (ownerChild && typeof group.owner === "string") {
        try {
          ownerProcessGone = await this.processEvidence(ownerChild.child);
        } catch {
          ownerProcessGone = "unknown";
        }
      }
      let leaseAvailable = false;
      if (typeof group.owner === "string") {
        try {
          const release = this.observerLease(group.owner, ownerProcessGone === true);
          if (release) {
            leaseAvailable = true;
            release();
          }
        } catch {
          leaseAvailable = false;
        }
      }
      descendants.push({
        ownerProcessGone,
        settled: group.children.every((descendant) => STOPPED_CHILD_STATES.has(descendant.state)),
        leaseAvailable,
      });
    }
    return lifecycleDecision({ type: "autoReapDescendants", descendants }) === true;
  }
  private finishGroupReap(g: Group): LifecycleState {
    const finalized = lifecycleTransition(
      { kind: "group", reaping: g.reaping === true },
      {
        type: "finishGroupReap",
        childrenReaped: g.children.map((child) => child.reaped === true),
      },
    );
    if (finalized.kind !== "group") throw new Error("Invalid group reap finalization");
    if (finalized.reaping) g.reaping = true;
    else delete g.reaping;
    return finalized;
  }
  /**
   * Automatic reap refusals by child, keyed by the child's state when refused. Until that state
   * changes, refresh doesn't retry the reap or wake the parent again (#659). An explicit reap
   * still runs.
   */
  private refusedAutoReaps = new Map<string, string>();
  private autoReapState(c: Child): string {
    return JSON.stringify([c.state, c.attempt ?? 1, c.runSequence ?? null, c.reaped === true]);
  }
  private autoReapRefused(c: Child): boolean {
    const state = this.autoReapState(c);
    return this.refusedAutoReaps.get(c.childId) === state || c.autoReapRefusalState === state;
  }
  private notifyAutomaticReapRefusal(g: Group, c: Child, error: unknown, silent = false): void {
    if (this.autoReapRefused(c)) return;
    const state = this.autoReapState(c);
    this.refusedAutoReaps.set(c.childId, state);
    c.autoReapRefusalState = state;
    const reason = (error instanceof Error ? error.message : String(error)).replace(
      /\n?Full worktree cleanup failure report: .+$/,
      "",
    );
    const notice = nativeReapRefusalNotice({
      type: "reapRefusalNotice",
      id: terminalNotificationId(g, c),
      jobId: g.id,
      childId: c.childId,
      displayName: this.canonicalTitle(c),
      state: c.state,
      reason,
      workerReaped: c.reaped === true,
    });
    let notified = silent;
    try {
      if (!silent) notified = !!notice && this.notify?.(notice) === true;
    } catch {
      notified = false;
    }
    if (notice && !notified) {
      try {
        this.reportTerminalFailure?.(
          `Automatic reap was refused for ${g.id}/${c.childId}. ${reason}`,
        );
      } catch {
        /* The unreaped worker remains available for explicit repair. */
      }
    }
    try {
      if (g.owner === this.owner) this.save(g);
    } catch {
      /* The in-memory fence still avoids repeated attempts in this manager. */
    }
  }
  private async reapSettledChild(owner: string, g: Group, c: Child): Promise<void> {
    if (this.autoReapRefused(c)) return;
    let reserved = false;
    let endReap = () => {};
    const reapEnded = new Promise<void>((resolve) => (endReap = resolve));
    await this.serial(async () => {
      if (
        lifecycleDecision(
          {
            type: "reapFlightOwner",
            closed: this.closed,
            ownerMatches: this.owner === owner,
          },
          { kind: "group", reaping: g.reaping === true },
        ) !== true ||
        !this.reapsOnItsOwn(owner, g, c)
      )
        return;
      this.reapingChildren.add(c.childId);
      reserved = true;
      this.save(g);
      this.childReaps.set(c.childId, reapEnded);
    });
    if (!reserved) return;
    try {
      if (!this.descendantsReaped(owner, { ...g, children: [c] })) {
        if (!(await this.canAutoReapDescendants(owner, g, c))) return;
        const nested = this.descendantGroups(owner, [{ ...g, children: [c] }]);
        const reaped = await this.reapStoppedDescendants(nested, {
          requireAll: true,
          automatic: true,
        });
        if (!reaped || !this.descendantsReaped(owner, { ...g, children: [c] })) return;
      }
      let completionDelivered = false;
      try {
        completionDelivered = this.completionDelivered?.(terminalNotificationId(g, c)) === true;
      } catch {
        return;
      }
      if (
        lifecycleDecision({
          type: "autoReap",
          completionDelivered,
          descendantsReaped: this.descendantsReaped(owner, { ...g, children: [c] }),
        }) !== true
      )
        return;
      await this.reapChild(g, c, { automatic: true });
    } catch (error) {
      // Descendant cleanup failures need the same idle retry fence as this child's reap.
      this.notifyAutomaticReapRefusal(g, c, error);
    } finally {
      try {
        await this.serial(async () => {
          this.reapingChildren.delete(c.childId);
          if (g.children.every((child) => child.reaped)) g.retainedAt ??= new Date().toISOString();
          this.save(g);
          this.evictRetainedGroups(owner);
        });
      } finally {
        if (this.childReaps.get(c.childId) === reapEnded) this.childReaps.delete(c.childId);
        endReap();
      }
    }
  }
  private descendantReapEvidence(
    owner: string,
    g: Group,
    freshInventory = false,
  ): boolean[][] | "unknown" {
    try {
      return this.descendantGroups(owner, [g], undefined, false, freshInventory).map((group) =>
        group.children.map((child) => child.reaped === true),
      );
    } catch {
      return "unknown";
    }
  }
  private descendantsReaped(owner: string, g: Group): boolean {
    return (
      lifecycleDecision({
        type: "descendantsReaped",
        groups: this.descendantReapEvidence(owner, g),
      }) === true
    );
  }
  /** Finished background workers reap automatically. Waiting workers still own active work. */
  private reapsAfterExit(g: Group, c: Child): boolean {
    if (
      lifecycleDecision({
        type: "reapAfterExitCandidate",
        background: g.background,
        childReaped: c.reaped === true,
        status: c.state,
      }) !== true
    )
      return false;
    return this.descendantsReaped(g.owner, { ...g, children: [c] });
  }
  /** Assignment waits retain reap safety, but final answers still finish a run. */
  private finishedRun(c: Child): boolean {
    const candidate = goalEvidenceDecision({
      type: "finishedRun",
      status: c.state,
      hasReport: !!c.report,
      verificationStatus: (c.verification as any)?.status,
    });
    if (candidate !== "readReport") return candidate === true;
    try {
      const report = this.retainedArtifact(c, c.report, "report");
      return (
        goalEvidenceDecision({
          type: "finishedReport",
          stopReason: report.assistant?.stopReason,
          hasOutcome: c.lastOutcome !== undefined,
        }) === true
      );
    } catch {
      return false;
    }
  }
  /** A waiting child whose last run finished, when cleanup of finished Goals allows it. */
  private idleFinishedWaiter(c: Child, allowed?: boolean): boolean {
    if (
      goalEvidenceDecision({
        type: "idleFinishedWaiter",
        allowed: allowed === true,
        status: c.state,
      }) !== true
    )
      return false;
    return this.finishedRun(c);
  }
  /**
   * The parent completed this coordinator's Goal itself, for example after a
   * handover. Its own record then never says complete, so trust the parent's.
   */
  private parentCompletedGoal(group: Group, child: Child): boolean {
    const assignment = child.spec.assignedGoal as ManagedGoalAssignment | undefined;
    if (!assignment?.entryId) return false;
    return (
      goalEvidenceDecision({
        type: "parentCompleted",
        evidence: this.goalEvidence(group, child, assignment.entryId),
      }) === true
    );
  }
  /** The Goal is complete by the coordinator's own record or the parent's. */
  private goalDone(group: Group, child: Child): boolean {
    const facts = {
      type: "goalDone" as const,
      assigned: !!child.spec.assignedGoal,
      status: child.assignedGoalStatus,
    };
    if (goalEvidenceDecision({ ...facts, parentCompleted: false }) === true) return true;
    return (
      goalEvidenceDecision({
        ...facts,
        parentCompleted: this.parentCompletedGoal(group, child),
      }) === true
    );
  }
  /** A finished coordinator may cancel idle descendants without delivery authority. */
  private async finishedCoordinatorOwner(owner: string): Promise<boolean> {
    if (await this.finishedGoalOwner(owner)) return true;
    for (const group of this.groups.values())
      for (const child of group.children) {
        if (
          goalEvidenceDecision({
            type: "ownerCandidate",
            owner,
            workerSessionId: child.workerSessionId,
            assigned: !!child.spec.assignedGoal,
            reaped: child.reaped === true,
            kind: "coordinator",
          }) !== true
        )
          continue;
        await this.observe(group, child, true);
        if (
          goalEvidenceDecision({
            type: "finishedCoordinator",
            attention: !!child.needsAttention,
            observationError: !!child.observationError,
            finishedRun: true,
          }) !== true
        )
          continue;
        if (!this.finishedRun(child)) continue;
        return true;
      }
    return false;
  }
  /** The coordinator that owns this session stopped before its Goal finished: it was paused,
   * blocked, cancelled, failed or died. Every attempt bound to the session must have stopped, so
   * a resumed attempt that still runs keeps its workers. */
  private async stoppedGoalOwner(owner: string): Promise<boolean> {
    let stopped = false;
    for (const group of this.groups.values())
      for (const child of group.children) {
        if (
          goalEvidenceDecision({
            type: "ownerCandidate",
            owner,
            workerSessionId: child.workerSessionId,
            assigned: !!child.spec.assignedGoal,
            reaped: child.reaped === true,
            kind: "goal",
          }) !== true
        )
          continue;
        await this.observe(group, child, true);
        if (
          goalEvidenceDecision({
            type: "stoppedGoalEvidence",
            goalDone: this.goalDone(group, child),
            coordinatorStopped: this.stoppedCoordinator(child),
          }) !== true
        )
          return false;
        stopped = true;
      }
    return stopped;
  }
  /** A coordinator that ended, or idles under a Goal that stopped before it finished, runs no
   * more turns on its own. */
  private stoppedCoordinator(child: Child): boolean {
    return (
      goalEvidenceDecision({
        type: "stoppedCoordinator",
        status: child.state,
        observationError: !!child.observationError,
        goalStatus: child.assignedGoalStatus,
      }) === true
    );
  }
  /** Stops a running descendant's turn and its background jobs. */
  /**
   * Cancelling a worker also stops the workers it launched, so a cancelled coordinator
   * leaves nothing running behind it (#665). Returns the workers that could not be stopped.
   */
  private async stopDescendantWorkers(groups: Group[], signal?: AbortSignal): Promise<string[]> {
    const left: string[] = [];
    for (const group of groups)
      for (const c of group.children) {
        if (c.reaped || c.state === "pending") continue;
        const name = `${this.canonicalTitle(c)} (${c.childId})`;
        if (signal?.aborted) {
          left.push(name);
          continue;
        }
        try {
          const manifest = this.manifest(c);
          if (!manifest || (await this.tmux.inspect(manifest)).dead) continue;
          await this.abortDescendant(manifest).catch(() => undefined);
          const stopped = await this.cancelIdleDescendant(manifest, true);
          if (!stopped.ok) left.push(name);
        } catch {
          left.push(name);
        }
      }
    return left;
  }
  /** An ancestor nudges a running descendant worker (#923). Its own parent still owns it. */
  private async promptDescendant(g: Group, params: any, signal?: AbortSignal) {
    const c = g.children.find(
      (child) => child.childId === params.child_id || child.taskId === params.task_id,
    );
    if (!c) throw new Error("Descendant prompt requires an exact child_id or task_id");
    if (
      this.disposition() !== (g.launchMode === "guard-only" ? "guard-only" : "native") ||
      !this.ready()
    )
      throw new Error("Current authority does not permit native child prompts");
    const m = c.reaped || c.state === "pending" ? undefined : this.manifest(c);
    if (!m || (await this.tmux.inspect(m)).dead)
      throw new Error(`Descendant worker is not running. Ask its parent ${g.owner} to resume it`);
    const result = await callTuiWorker(
      m,
      {
        operation: "prompt",
        mode: params.control_mode ?? "steer",
        message: params.message ?? "Continue from the saved task context.",
      },
      { enqueueAck: true, signal },
    );
    if (!result.ok) throw new Error(`Worker prompt failed: ${result.code}: ${result.message}`);
    return response(
      result.receipt === "queued" ? "Prompt queued for delivery." : "Prompt delivered.",
      {
        operation: "prompt",
        job_id: g.id,
        child_id: c.childId,
        descendant: true,
        prompt_receipt: result.receipt,
        prompt_request_id: result.requestId,
      },
    );
  }
  private async abortDescendant(manifest: TuiWorkerManifest): Promise<void> {
    const aborted = await callTuiWorker(
      manifest,
      { operation: "cancel" },
      { timeoutMs: TUI_WORKER_CANCEL_TIMEOUT_MS },
    );
    if (!aborted.ok)
      throw new Error(aborted.message || "Descendant cancellation was not confirmed");
  }
  /** Records the parent's cancellation once the worker is idle. An aborted turn takes a moment
   * to unwind, so with retry the worker gets a short while to go idle. */
  private async cancelIdleDescendant(manifest: TuiWorkerManifest, retry: boolean) {
    const cancel = () =>
      callTuiWorker(
        manifest,
        { operation: "cancel", idleOnly: true },
        { timeoutMs: TUI_WORKER_CANCEL_TIMEOUT_MS },
      );
    if (!retry) return await cancel();
    const deadline = Date.now() + GOAL_EXIT_TIMEOUT_MS;
    for (;;) {
      const result = await cancel();
      if (
        goalEvidenceDecision({
          type: "retryIdleCancel",
          ok: result.ok,
          code: result.code,
          now: Date.now(),
          deadline,
        }) !== true
      )
        return result;
      await pause(GOAL_STOP_RETRY_MS);
    }
  }
  private async finishedGoalOwner(owner: string): Promise<boolean> {
    for (const group of this.groups.values())
      for (const child of group.children) {
        if (
          goalEvidenceDecision({
            type: "ownerCandidate",
            owner,
            workerSessionId: child.workerSessionId,
            assigned: !!child.spec.assignedGoal,
            reaped: child.reaped === true,
            kind: "goal",
          }) !== true
        )
          continue;
        try {
          await this.observe(group, child, true);
          if (!this.finishedRun(child)) continue;
          const evidence = goalEvidenceDecision({
            type: "finishedGoalEvidence",
            finishedRun: true,
            parentCompleted: this.parentCompletedGoal(group, child),
            observationError: !!child.observationError,
            assigned: !!child.spec.assignedGoal,
            status: child.assignedGoalStatus,
          });
          if (evidence === true) return true;
          if (evidence !== "queryGoal") continue;
          const ref = this.goalChild(group, child);
          const goal = await this.goalRequest(group.owner, ref, child.spec.assignedGoal.entryId, {
            operation: "observe",
          });
          if (
            goalEvidenceDecision({
              type: "finishedGoalResponse",
              expectedGoalId: child.spec.assignedGoal.entryId,
              goalId: goal.goalId,
              status: goal.status,
              executionStopped: goal.executionStopped,
            }) === true
          )
            return true;
        } catch {
          return false;
        }
      }
    return false;
  }
  private failedTerminalNotification(g: Group, c: Child, token: string, error: string): void {
    const result = publicationStep(this.publication(c), {
      type: "published",
      token,
      accepted: false,
      error,
      now: Date.now(),
    });
    if (!result.accepted || result.state.kind !== "publication") return;
    this.applyPublication(c, result.state);
    if (result.effect !== "saveFailure") return;
    const attempts = result.state.failure!.attempts;
    this.save(g);
    try {
      this.reportTerminalFailure?.(
        `Parent notification failed for ${g.id}/${c.childId} after ${attempts} attempts. ${error}`,
      );
    } catch {
      // The retained failure remains visible through status and output.
    }
  }
  private notifyTerminal(g: Group, c: Child, reports: QuietUpdate[] = []): void {
    if (
      !publicationStep(this.publication(c), {
        type: "eligible",
        reaped: c.reaped === true,
        finished: this.finishedRun(c),
        activeGoal: activeGoal(c),
      }).accepted
    )
      return;
    if (c.spec?.verification?.length) {
      let manifest: TuiWorkerManifest | undefined;
      try {
        manifest = this.manifest(c);
      } catch {
        this.invalidateVerification(
          c,
          "unavailable",
          "Worker manifest unavailable at terminal notification",
        );
      }
      this.currentVerification(c, manifest);
    }
    const notification = publicationStep(this.publication(c), {
      type: "notificationState",
      status: c.state,
      verificationRequired: !!c.spec?.verification?.length,
      deliveredClaim: hasDeliveredClaim(c),
      verificationStatus: (c.verification as any)?.status,
    });
    if (!notification.accepted) return;
    const notificationState = notification.notificationStatus!;
    const token = terminalToken(c);
    const preparation = publicationStep(this.publication(c), {
      type: "prepare",
      token,
      now: Date.now(),
      // Eligibility was checked before observing verification, matching publication ordering.
      reaped: false,
      finished: true,
      activeGoal: false,
      background: g.background,
      guidanceYielded: g.guidanceYielded === true,
    });
    if (!preparation.accepted || preparation.state.kind !== "publication") return;
    this.applyPublication(c, preparation.state);
    if (preparation.effect !== "notify") return;
    let accepted = false;
    let error = "Parent did not accept the notification";
    const summary = [...reports.map((report) => report.message), noticeSummary(c)]
      .filter(Boolean)
      .join("\n\n");
    try {
      accepted =
        this.notify?.({
          kind: "subagent",
          id: terminalNotificationId(g, c),
          job_id: g.id,
          child_id: c.childId,
          displayName: this.canonicalTitle(c),
          state: notificationState,
          ...(summary ? { message: summary } : {}),
          completion: true,
          ...(this.reapsAfterExit(g, c) ? { auto_reap: true } : {}),
          through_sequence: Math.max(
            ...reports.map((report) => report.through_sequence ?? 0),
            c.cancelledRunSequence ?? 0,
            Number(c.report?.match(/report-(\d+)-[a-f0-9]{16}\.json$/)?.[1]) || 0,
            c.runSequence ?? 0,
          ),
        }) === true;
    } catch (cause) {
      error = String(cause).slice(0, 300);
    }
    if (accepted) {
      const result = publicationStep(this.publication(c), {
        type: "published",
        token,
        accepted: true,
        error: "",
        now: Date.now(),
      });
      if (result.accepted && result.state.kind === "publication")
        this.applyPublication(c, result.state);
    } else {
      this.failedTerminalNotification(g, c, token, error);
    }
  }
  async launch(
    params: any,
    owner: string,
    cwd: string,
    signal?: AbortSignal,
    update?: (value: any) => void,
    resume?: ResumeFrom,
    assignedGoal?: ManagedGoalAssignment,
    piAutoContinuity?: {
      stateDirectory: string;
      resumeDraftId: string;
      repositoryBindings: PiAutoRepositoryBinding[];
      priorResourceRecordPath: string;
      priorManifestPath: string;
    },
    hostGoalOrigins?: import("../workflows/delegated-goals.ts").GoalOriginBinding[],
    freshWorktreeOnResume = false,
    effectBoundary?: () => void,
  ) {
    if (assignedGoal) validateManagedGoalAssignment(assignedGoal);
    const forms = [
      typeof params.task === "string" && params.task.trim(),
      Array.isArray(params.tasks) && params.tasks.length,
      Array.isArray(params.chain) && params.chain.length,
    ].filter(Boolean);
    if (forms.length !== 1) throw new Error("Provide exactly one task/tasks/chain form");
    const specs: Spec[] = (params.tasks ?? params.chain ?? [params]).map((s: any) => {
      if (typeof s.task !== "string" || !s.task.trim() || Buffer.byteLength(s.task) > 48 * 1024)
        throw new Error("Invalid bounded subagent task");
      if (
        s.systemPrompt !== undefined &&
        (typeof s.systemPrompt !== "string" || Buffer.byteLength(s.systemPrompt) > 64 * 1024)
      )
        throw new Error("Invalid system prompt");
      if (
        s.model !== undefined &&
        (typeof s.model !== "string" || Buffer.byteLength(s.model) > 512)
      )
        throw new Error("Invalid model");
      if (
        s.tools !== undefined &&
        (!Array.isArray(s.tools) ||
          s.tools.length > 64 ||
          s.tools.some(
            (tool: any) => typeof tool !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(tool),
          ))
      )
        throw new Error("Invalid tool selection");
      return {
        ...(assignedGoal ? { assignedGoal } : {}),
        ...(hostGoalOrigins ? { hostGoalOrigins: structuredClone(hostGoalOrigins) } : {}),
        ...(piAutoContinuity
          ? {
              piAutoStateDirectory: piAutoContinuity.stateDirectory,
              piAutoResumeDraftId: piAutoContinuity.resumeDraftId,
              piAutoPriorResourceRecordPath: piAutoContinuity.priorResourceRecordPath,
              piAutoPriorManifestPath: piAutoContinuity.priorManifestPath,
              piAutoResumeRepositoryBindings: piAutoContinuity.repositoryBindings,
            }
          : {}),
        name: validateSubagentName(s.name),
        displayName: canonicalSubagentName(s.task, s.displayName, s.name),
        task: s.task,
        cwd: resolve(s.cwd ?? cwd),
        model: s.model,
        tools: s.tools,
        systemPrompt: s.systemPrompt,
        acceptance: validateAcceptance(s.acceptance),
        acceptanceRevision: Number.isSafeInteger(s.acceptanceRevision) ? s.acceptanceRevision : 1,
        ...(s.verification !== undefined
          ? { verification: validateVerification(s.verification) }
          : {}),
        cleanupWorktreesOnReap: s.cleanupWorktreesOnReap === true,
        automaticWorktrees: s.automaticWorktrees === true,
        worktree: worktreeOption(s.worktree),
        ...(resume?.child.spec.worktreeInfo
          ? { worktreeInfo: resume.child.spec.worktreeInfo }
          : {}),
      };
    });
    if (specs.length > 8) throw new Error("At most eight subagent children are allowed");
    if (!this.lifecycleContext(undefined, signal)) {
      const message = `Subagent launch refused. ${this.launchStopCause(signal)}`;
      throw assignedGoal ? new DelegatedGoalNoEffectError(message) : new Error(message);
    }
    if (!this.launchReady(assignedGoal))
      throw assignedGoal
        ? new DelegatedGoalNoEffectError(
            "Parent authority is not active. Refusing native TUI launch",
          )
        : new Error("Parent authority is not active. Refusing native TUI launch");
    let contract:
      | ReturnType<typeof tuiWorkerLaunchContract>
      | ReturnType<typeof piAutoControllerLaunchContract>;
    try {
      contract = this.workerLaunchContract(assignedGoal);
    } catch (error) {
      // Nothing is written before this check, so a Goal launch had no effect.
      throw new DelegatedGoalNoEffectError(error instanceof Error ? error.message : String(error));
    }
    const enabled =
      contract.launchMode === "guard-only"
        ? this.liveOperatorMode(owner)
        : contract.launchMode === "pi-auto-controller"
          ? false
          : true;
    if (typeof enabled !== "boolean")
      throw assignedGoal
        ? new DelegatedGoalNoEffectError("Parent operator authority unavailable")
        : new Error("Parent operator authority unavailable");
    let caller: Awaited<ReturnType<TuiWorkerTmux["resolveCaller"]>>;
    try {
      caller = await this.tmux.resolveCaller();
    } catch (error) {
      if (!assignedGoal) throw error;
      throw new DelegatedGoalNoEffectError(error instanceof Error ? error.message : String(error));
    }
    const groupId = id("subagent-job");
    const g: Group = {
      renameWindowWithFirstChild:
        specs.length === 1 || (params.name === undefined && params.displayName === undefined),
      windowName: subagentTmuxName(
        specs[0].task,
        validateSubagentName(params.name) ?? specs[0].name,
      ),
      version: 1,
      id: groupId,
      owner,
      createdAt: new Date().toISOString(),
      mode: params.chain ? "chain" : params.tasks ? "parallel" : "single",
      background: params.background === true,
      cancelled: false,
      parentOwnerToken: this.processToken(process.pid)!,
      operatorEnabled: enabled,
      ...contract,
      caller,
      children: specs.map((spec) => ({
        childId: id("subagent-child"),
        taskId: resume?.child.taskId ?? id("subagent-task"),
        attempt: resume ? this.nextTaskAttempt(owner, resume.child) : 1,
        ...(resume
          ? {
              ...(resume.child.acceptanceAmendments
                ? { acceptanceAmendments: structuredClone(resume.child.acceptanceAmendments) }
                : {}),
              ...(resume.child.historicalReports
                ? { historicalReports: [...resume.child.historicalReports] }
                : {}),
              ...(resume.sessionFile ? { resumeSessionFile: resume.sessionFile } : {}),
              compactBeforePrompt: resume.compact,
              resumeMessage: resume.message,
              resolvedTask: resume.child.resolvedTask,
              ...(this.launchHadNoEffect(resume.child)
                ? { heldPrompts: resume.child.promptsAfterStart?.map((prompt) => prompt.message) }
                : {}),
            }
          : {}),
        directory: join(this.root, "workers", randomBytes(12).toString("hex")),
        spec,
        state: observationDecision({ kind: "child", status: "pending" }, { type: "prepareLaunch" })
          .state.status,
        operatorCapability: randomBytes(32).toString("hex"),
        launch: { rec: "failed", started: false, noEffect: false },
        started: false,
        notifiedSequence: 0,
        terminalNotification: "",
      })),
    };
    // Validate the exact allocated paths before worktrees or a durable child assignment exist.
    try {
      for (const child of g.children)
        validateWorkerPaths(
          join(child.directory, "control.sock"),
          join(child.directory, "session.jsonl"),
        );
    } catch (error) {
      if (!assignedGoal) throw error;
      throw new DelegatedGoalNoEffectError(error instanceof Error ? error.message : String(error));
    }
    let launchEffectStarted = false;
    const noteLaunchEffect = () => {
      if (launchEffectStarted) return;
      launchEffectStarted = true;
      effectBoundary?.();
    };
    // Launch commits don't wait behind the shared refresh queue, so a slow worker's refresh can't
    // hold a new launch (#896). The commit itself is synchronous once the worktrees exist.
    await this.launchSerial(async () => {
      if (!this.lifecycleContext(undefined, signal)) {
        const message = `Launch cancelled before commit. ${this.launchStopCause(signal)}`;
        throw assignedGoal ? new DelegatedGoalNoEffectError(message) : new Error(message);
      }
      if (
        !publicationStep(
          {
            kind: "context",
            owner: this.owner,
            closed: this.closed,
            reapReserved: this.reapReserved,
          },
          {
            type: "groupLimit",
            owner,
            groups: [...this.groups.values()].map((group) => ({
              owner: group.owner,
              statuses: group.children.map((child) => child.state),
            })),
            limit: this.groupLimit,
          },
        ).accepted
      )
        throw assignedGoal
          ? new DelegatedGoalNoEffectError(
              `Subagent concurrency limit reached (${this.groupLimit})`,
            )
          : new Error(`Subagent concurrency limit reached (${this.groupLimit})`);
      const occupiedAliases = [...this.groups.values()].flatMap((group) =>
        group.children
          .map((child) => child.spec.tmuxAlias)
          .filter((alias): alias is string => !!alias),
      );
      for (const child of g.children) {
        child.spec.tmuxAlias = subagentTmuxAlias(child.spec.displayName!, occupiedAliases);
        occupiedAliases.push(child.spec.tmuxAlias);
      }
      const groupName =
        params.displayName !== undefined || params.name !== undefined
          ? canonicalSubagentName(specs[0].task, params.displayName, params.name)
          : specs[0].displayName!;
      g.windowName =
        groupName === specs[0].displayName
          ? specs[0].tmuxAlias
          : subagentTmuxAlias(
              groupName,
              [...this.groups.values()]
                .map((group) => group.windowName)
                .filter((name): name is string => !!name),
            );
      try {
        await provisionWorktrees(
          g.children,
          owner,
          signal,
          () => this.lifecycleContext(owner) && this.ready(),
          !!resume && !freshWorktreeOnResume,
          workerWorktreeContext(owner),
          resume?.child.childId,
          async (path, supervisors) => {
            // Earlier attempts of a resumed task that can no longer run don't hold its worktree.
            const exempt = [...supervisors, ...(resume?.stoppedAttempts ?? [])];
            const conflict = await this.worktreeReuseActivity(path, exempt);
            if (conflict) return conflict;
            return new HeadlessForegroundManager(
              this.root,
              this.disposition,
              () => false,
              this.groupLimit,
            ).worktreeReuseActivity(path, supervisors);
          },
          noteLaunchEffect,
        );
        if (!this.lifecycleContext(owner, signal))
          throw new Error(`Launch cancelled before commit. ${this.launchStopCause(signal)}`);
        noteLaunchEffect();
        for (const child of g.children) this.initializeWorkerStore(child.directory);
        this.groups.set(g.id, g);
        this.save(g);
      } catch (error) {
        this.groups.delete(g.id);
        for (const child of g.children)
          if (child.spec.worktree) await releaseWorktree(owner, child.taskId, child.childId);
        if (assignedGoal && !launchEffectStarted) {
          const message = error instanceof Error ? error.message : String(error);
          throw new DelegatedGoalNoEffectError(message);
        }
        throw error;
      }
    });
    this.backgroundRefresh(owner);
    if (g.background)
      return response(this.text(g), {
        operation: "start",
        group: this.publicGroup(g),
        job_id: g.id,
      });
    this.foregroundWaits.add(g.id);
    const abortForeground = () => {
      const abort = lifecycleControlTransition(lifecycleControlState(undefined, g), {
        type: "abortForeground",
        background: g.background,
        closed: this.closed,
      });
      if (abort.decision === "abortForeground") {
        applyLifecycleControl(abort, undefined, g);
        this.save(g);
        void this.cancelGroup(g).catch((error) =>
          this.reportBackgroundFailure(`Cancelling foreground worker group ${g.id}`, error),
        );
      }
    };
    signal?.addEventListener("abort", abortForeground, { once: true });
    if (signal?.aborted) abortForeground();
    try {
      while (!g.background && g.children.some(active)) {
        if (
          pendingGuidance(
            owner,
            g.children.map((child) => child.childId),
          )
        ) {
          g.guidanceYielded = true;
          this.save(g);
          return response(
            `${this.text(g)}\n` +
              `Coordinator guidance is waiting. Use guidance list. Workers remain live.`,
            {
              operation: "start",
              job_id: g.id,
              group: this.publicGroup(g),
              guidance_waiting: true,
            },
          );
        }
        const continuation = lifecycleControlStep(lifecycleControlState(undefined, g), {
          type: "foregroundContinuation",
          closed: this.closed,
          aborted: signal?.aborted === true,
        });
        if (!continuation.accepted) throw new Error("Foreground subagent controller closed");
        if (continuation.decision === "cancelForeground") {
          await this.cancelGroup(g);
          throw new Error("Foreground subagent cancelled");
        }
        try {
          update?.(response(this.text(g), { group: this.publicGroup(g), job_id: g.id }));
        } catch {
          /* Rendering cannot abandon a live foreground execution. */
        }
        await pause(200);
      }
      return response(this.text(g, !g.background), {
        operation: g.background ? "start" : "result",
        job_id: g.id,
        group: this.publicGroup(g),
        failed:
          !g.background &&
          g.children.some(
            (child) =>
              ["failed", "lost"].includes(child.state) || verificationFailedForDelivery(child),
          ),
      });
    } finally {
      signal?.removeEventListener("abort", abortForeground);
      this.foregroundWaits.delete(g.id);
    }
  }
  private goalChild(group: Group, child: Child): DelegatedGoalChild {
    return {
      taskId: child.taskId,
      childId: child.childId,
      jobId: group.id,
      attempt: child.attempt,
      model: child.spec.model,
      ...(child.spec.assignedGoal?.backend === "pi-auto"
        ? {
            backend: "pi-auto" as const,
            piAutoWorkerBin: child.spec.assignedGoal.piAutoWorkerBin,
            repos: child.spec.assignedGoal.repos,
          }
        : {}),
    };
  }
  private loadRetainedGoal(owner: string, child: DelegatedGoalChild): void {
    this.loadRetainedTarget(owner, { job_id: child.jobId });
    this.loadRetainedTaskHistory(owner, child.taskId);
  }
  ownsGoalGroup(owner: string, child: DelegatedGoalChild) {
    return this.retainedView(owner, () => {
      this.loadRetainedGoal(owner, child);
      return !!this.owned(owner, child.jobId);
    });
  }
  goalDetails(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { c, m } = this.goalManifest(owner, child, entryId, true);
    return {
      spec: structuredClone(c.spec),
      sessionFile: m.sessionFile,
      sessionId: c.workerSessionId ?? workerSessionId(m.sessionFile) ?? "",
      ownerSessionId: owner,
      taskId: c.taskId,
      childId: c.childId,
      attempt: c.attempt,
      reaped: c.reaped === true,
    };
  }
  goalManifest(owner: string, child: DelegatedGoalChild, entryId: string, retained = false) {
    if (!this.lifecycleContext(owner, undefined, false))
      throw new Error("Managed Goal owner context changed");
    return this.retainedView(owner, () => {
      this.loadRetainedGoal(owner, child);
      const g = this.owned(owner, child.jobId),
        c = g?.children.find((c) => c.childId === child.childId);
      if (
        !g ||
        !c ||
        c.taskId !== child.taskId ||
        c.attempt !== child.attempt ||
        (c.reaped && !retained)
      )
        throw new Error("Managed Goal task/attempt changed");
      if (!this.isCurrentTaskAttempt(owner, g, c, true, this.goalRecordsAttempt(g, c, entryId)))
        throw new Error("Managed Goal has a successor attempt");
      const m = this.manifest(c);
      if (
        !m?.assignedGoal ||
        m.assignedGoal.entryId !== entryId ||
        (child.backend ?? "native") !== (m.assignedGoal.backend ?? "native") ||
        child.piAutoWorkerBin !== m.assignedGoal.piAutoWorkerBin ||
        JSON.stringify(child.repos ?? []) !== JSON.stringify(m.assignedGoal.repos ?? [])
      )
        throw new Error("Managed Goal assignment or repository scope changed");
      return { g, c, m };
    });
  }
  async goalIsLive(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { c, m } = this.goalManifest(owner, child, entryId, true);
    return !c.reaped && !(await this.tmux.inspect(m)).dead;
  }
  /** The newest coordinator attempt assigned to this Goal, recorded or not. Reaped attempts
   * and launches that never ran a Pi are left out. */
  findGoalLaunch(owner: string, entryId: string): DelegatedGoalChild | null {
    if (!this.lifecycleContext(owner, undefined, false))
      throw new Error("Managed Goal owner context changed");
    // Loading retained groups puts them in the live map.
    this.loadRetainedGroups(owner);
    const attempts = [...this.groups.values()].flatMap((group) =>
      group.owner !== owner
        ? []
        : group.children
            .filter(
              (child) =>
                child.spec.assignedGoal?.entryId === entryId &&
                !child.reaped &&
                !child.launchNoEffect,
            )
            .map((child) => ({ group, child })),
    );
    const newest = attempts.sort(
      (a, b) =>
        a.group.createdAt.localeCompare(b.group.createdAt) || a.child.attempt - b.child.attempt,
    );
    const last = newest.at(-1);
    return last ? this.goalChild(last.group, last.child) : null;
  }
  private async reconcileVerifiedStoppedGoal(
    g: Group,
    c: Child,
    proof: NonNullable<Child["forceStopProof"]>,
  ): Promise<void> {
    const assignment = c.spec.assignedGoal;
    if (!assignment) return;
    const manifest = this.manifest(c);
    if (
      !manifest ||
      manifest.ownerSessionId !== g.owner ||
      manifest.groupId !== g.id ||
      manifest.taskId !== c.taskId ||
      manifest.childId !== c.childId ||
      manifest.attempt !== c.attempt ||
      manifest.workerEpoch !== proof.workerEpoch ||
      manifest.placement?.paneId !== proof.paneId ||
      manifest.panePid !== proof.panePid ||
      manifest.paneProcessToken !== proof.processToken ||
      manifest.processBootId !== proof.processBootId ||
      manifest.processPidNamespace !== proof.processPidNamespace
    )
      throw new Error("Verified Goal stop proof does not match the retained worker identity");
    const service = (globalThis as any).__paeWorkflowsV1;
    if (typeof service?.reconcileVerifiedStoppedGoal !== "function")
      throw new Error("Parent Goal reducer is unavailable. Verified stop is retained for retry");
    await service.reconcileVerifiedStoppedGoal(
      {
        entryId: assignment.entryId,
        taskId: c.taskId,
        childId: c.childId,
        jobId: g.id,
        attempt: c.attempt,
      },
      {
        sessionId: g.owner,
        entryId: assignment.entryId,
        taskId: c.taskId,
        childId: c.childId,
        jobId: g.id,
        attempt: c.attempt,
        ...proof,
      },
    );
    c.assignedGoalStatus = "paused";
  }
  async goalRequest(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    request: Record<string, unknown>,
    timeoutMs = 30_000,
    signal?: AbortSignal,
  ): Promise<ChildGoalSnapshot> {
    const { m } = this.goalManifest(owner, child, entryId),
      binding = managedGoalBinding(m);
    return (await requestGoalWorker(
      binding.path,
      {
        token: binding.token,
        identity: binding.identity,
        request,
      },
      timeoutMs,
      signal,
    )) as ChildGoalSnapshot;
  }
  goalIdentity(owner: string, child: DelegatedGoalChild, entryId: string) {
    return managedGoalBinding(this.goalManifest(owner, child, entryId).m).identity;
  }
  async verifyGoalStopped(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { c, m } = this.goalManifest(owner, child, entryId, true);
    if (child.backend === "pi-auto") await this.piAuto.verifyVmStopped(owner, child, entryId, m);
    await this.verifyGoalHostStopped(owner, child, entryId, c, m);
  }
  /** Model cancellation precedes VM teardown. This internal phase is never VM stop proof. */
  async verifyGoalHostStopped(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    c: Child,
    m: TuiWorkerManifest,
  ) {
    if (c.reaped) {
      const tombstone = readPrivateJson(new TuiWorkerStore(c.directory).path("reaped.json")) as any;
      if (tombstone.workerEpoch !== m.workerEpoch || tombstone.paneId !== m.placement?.paneId)
        throw new Error("Managed Goal stop proof changed");
      return;
    }
    if (
      lifecycleControlDecision({ type: "goalStop", stopped: (await this.tmux.inspect(m)).dead }) ===
      "verifyStopped"
    )
      return;
    const [status, goal] = await Promise.all([
      callTuiWorker(m, { operation: "status" }, { timeoutMs: 5000 }),
      this.goalRequest(owner, child, entryId, { operation: "observe" }, 5000),
    ]);
    if (
      goalEvidenceDecision({
        type: "goalStopProof",
        statusOk: status.ok,
        workerActive: (status.data as any)?.active,
        goalStatus: goal.status,
        executionStopped: goal.executionStopped,
      }) !== true
    )
      throw new ManagedGoalStopPendingError();
  }
  /** Ends a stopped coordinator's process so nothing idles while its Goal is paused or done.
   * Its records stay, so a later resume starts a fresh attempt and reap still cleans up. */
  async exitGoalWorker(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { m } = this.goalManifest(owner, child, entryId, true);
    if (
      lifecycleControlDecision({
        type: "goalStop",
        stopped: (await this.tmux.inspect(m)).dead,
      }) === "verifyStopped"
    )
      return;
    await this.verifyGoalStopped(owner, child, entryId);
    await this.exitIdleWorker(m);
  }
  /** Ask an idle worker to end its process, then wait until its pane is gone. */
  private async exitIdleWorker(m: TuiWorkerManifest) {
    const exited = await callTuiWorker(m, { operation: "exit" }, { timeoutMs: 5000 });
    if (!exited.ok) throw new Error(exited.message || "Worker exit was refused");
    await waitForGoalStop(async () => {
      if (!(await this.tmux.inspect(m)).dead) throw new ManagedGoalStopPendingError();
    }, GOAL_EXIT_TIMEOUT_MS);
  }
  /** A cancelled coordinator has nothing left to do, so its process ends too. Its records stay
   * for resume and reap. A worker too old to exit keeps idling as before. */
  private async exitCancelledCoordinator(m: TuiWorkerManifest) {
    try {
      await this.exitIdleWorker(m);
    } catch (error) {
      if (!/Unknown worker operation/.test(String(error))) throw error;
    }
  }
  /** Ends the Pi of a worker the parent cancelled. A worker that refuses or doesn't answer is
   * stopped through its verified process identity. Its dead pane is removed by reap, or on its
   * own once the parent got the notice. Returns why the process still runs, if it does.
   * A coordinator's cancel already ended its Pi together with its Goal. */
  private async stopCancelledWorker(g: Group, c: Child): Promise<string | undefined> {
    if (c.state !== "cancelled" || c.reaped || c.exited || c.spec.assignedGoal) return;
    try {
      const m = this.manifest(c);
      if (!m) return;
      if (!(await this.tmux.inspect(m)).dead) {
        // Reap runs configured checks on the live worker, so such a worker keeps its Pi until
        // reap, as a finished one does.
        if (c.spec.verification?.length)
          return "It has configured checks, so its Pi stays until reap";
        try {
          await this.exitIdleWorker(m);
        } catch {
          const stopProof = await this.tmux.forceStopUnresponsive(m);
          const recorded = lifecycleControlTransition(lifecycleControlState(c, g), {
            type: "verifiedForceStop",
            identityVerified: true,
            processDead: true,
            cancelGroup: false,
            publishCancellation: false,
            ...(c.runSequence === undefined ? {} : { lastSequence: c.runSequence }),
          });
          if (recorded.decision !== "forceStopPublished")
            throw new Error("Verified worker stop was not accepted by lifecycle policy");
          applyLifecycleControl(recorded, c, g);
          c.forceStopProof = stopProof;
        }
      }
      stopWorkerLeftovers(c.childId);
      publishLifecycleControl(c, g, { type: "publishExit", exited: true });
      this.save(g);
      return;
    } catch (error) {
      return String(error instanceof Error ? error.message : error).slice(0, 300);
    }
  }
  /** A resumed Goal runs again in this worker, so a stop's cancelled mark no longer applies. */
  goalResumed(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { g, c } = this.goalManifest(owner, child, entryId, true);
    if (
      publishLifecycleControl(c, g, {
        type: "goalResume",
        cancelled: g.cancelled,
        childCancelled: c.state === "cancelled",
      }) === "keepGoalState"
    )
      return;
    this.save(g);
  }
  /** Stop the coordinator model so settle can reply before the pi-auto wrapper exits.
   * The managed handle must still shut down the backend and verify its receipt afterward.
   */
  async stopGoal(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { g, c, m } = this.goalManifest(owner, child, entryId, true);
    const alreadyStopped = c.reaped || (await this.tmux.inspect(m)).dead;
    if (
      lifecycleControlDecision({ type: "goalStop", stopped: alreadyStopped }) === "verifyStopped"
    ) {
      await this.verifyGoalHostStopped(owner, child, entryId, c, m);
      return;
    }
    try {
      const cancelled = await callTuiWorker(
        m,
        { operation: "cancel" },
        { timeoutMs: TUI_WORKER_CANCEL_TIMEOUT_MS },
      );
      if (
        lifecycleControlDecision({
          type: "goalCancelResult",
          accepted: cancelled.ok,
        }) !== "goalCancelConfirmed"
      )
        throw new Error(cancelled.message || "Managed Goal cancellation was not confirmed");
    } catch (error) {
      c.error = error instanceof Error ? error.message : String(error);
      publishLifecycleControl(c, g, { type: "goalCancelFailure" });
      this.save(g);
      throw error;
    }
    await waitForGoalStop(
      () => this.verifyGoalHostStopped(owner, child, entryId, c, m),
      this.goalStopTimeoutMs,
    );
    const goal = await this.goalRequest(owner, child, entryId, { operation: "observe" }, 1000);
    publishLifecycleControl(c, g, { type: "goalStopResult", status: goal.status });
    this.save(g);
  }
  async preflightGoalLaunch(
    owner: string,
    cwd: string,
    retainedIntegrationWorktree = false,
  ): Promise<boolean> {
    if (!this.lifecycleContext(owner) || !this.ready())
      throw new Error("Ordinary subagent manager is not ready for Goal launch");
    if (!this.processToken(process.pid)) throw new Error("Parent process identity is unavailable");
    const contract = tuiWorkerLaunchContract(this.disposition());
    if (contract.launchMode === "guard-only" && typeof this.liveOperatorMode(owner) !== "boolean")
      throw new Error("Parent operator authority unavailable");
    const capacity = publicationStep(
      {
        kind: "context",
        owner: this.owner,
        closed: this.closed,
        reapReserved: this.reapReserved,
      },
      {
        type: "groupLimit",
        owner,
        groups: [...this.groups.values()].map((group) => ({
          owner: group.owner,
          statuses: group.children.map((child) => child.state),
        })),
        limit: this.groupLimit,
      },
    );
    if (!capacity.accepted)
      throw new Error(`Subagent concurrency limit reached (${this.groupLimit})`);
    await this.tmux.resolveCaller();
    try {
      const repo = (await worktreeGit(["rev-parse", "--show-toplevel"], cwd)).trim();
      if (!repo) throw new Error("Git did not identify the Goal checkout");
      const status = retainedIntegrationWorktree
        ? ""
        : await worktreeGit(
            ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
            repo,
          );
      if (status)
        throw new Error(
          "Goal integration checkout is dirty. Review or explicitly resolve source changes " +
            "before starting the coordinator",
        );
      return true;
    } catch (error) {
      if (/not a git repository|outside repository/i.test(String(error))) {
        if (retainedIntegrationWorktree)
          throw new Error("Retained Goal integration worktree is no longer Git-backed");
        return false;
      }
      throw error;
    }
  }
  async launchGoal(
    owner: string,
    cwd: string,
    spec: Omit<Spec, "cwd">,
    assignment: ManagedGoalAssignment,
    previous?: DelegatedGoalChild,
    legacySession?: string,
    gitCheckout?: boolean,
    hostGoalOrigins?: import("../workflows/delegated-goals.ts").GoalOriginBinding[],
    resumePreparation?: import("../workflows/delegated-goals.ts").DelegatedGoalResumePreparation,
  ): Promise<DelegatedGoalChild> {
    validateManagedGoalAssignment(assignment);
    if (assignment.backend === "pi-auto" && spec.worktree !== undefined && spec.worktree !== false)
      throw new DelegatedGoalNoEffectError(
        "Pi Auto Goal uses its explicit repository scope, not an additional host worktree",
      );
    if (
      previous &&
      ((previous.backend ?? "native") !== (assignment.backend ?? "native") ||
        previous.piAutoWorkerBin !== assignment.piAutoWorkerBin ||
        JSON.stringify(previous.repos ?? []) !== JSON.stringify(assignment.repos ?? []))
    )
      throw new DelegatedGoalNoEffectError("Retained Goal backend identity changed");
    if (this.disposition() === "full" && assignment.backend !== "pi-auto")
      throw new DelegatedGoalNoEffectError(NATIVE_GOAL_SUPERVISED_ERROR);
    if (
      !this.launchReady(assignment) ||
      (!["native", "guard-only"].includes(this.disposition()) &&
        !(assignment.backend === "pi-auto" && this.disposition() === "full"))
    )
      throw new DelegatedGoalNoEffectError("Ordinary delegation authority unavailable");
    if (!previous) {
      // Resolve caller placement before allocating an attempt, for both backends.
      try {
        await this.tmux.resolveCaller();
      } catch (cause) {
        const refusal = new DelegatedGoalNoEffectError(
          "The saved Goal could not start because its Pi tmux pane is unavailable. " +
            "No coordinator or VM was started. Reopen Pi in its tmux session, then retry Start.",
        );
        Object.defineProperty(refusal, "cause", { value: cause });
        throw refusal;
      }
    }
    let launchGitCheckout = false;
    if (assignment.backend !== "pi-auto") {
      try {
        await worktreeGit(["rev-parse", "--show-toplevel"], cwd);
        launchGitCheckout = true;
      } catch (error) {
        if (!/not a git repository|outside repository/i.test(String(error)))
          throw new DelegatedGoalNoEffectError(String(error));
      }
      if (gitCheckout !== undefined && launchGitCheckout !== gitCheckout)
        throw new DelegatedGoalNoEffectError("Goal checkout type changed during launch preflight");
    }
    let effectStarted = false;
    let createWorktreeForResume = false;
    let coordinatorSpec: any;
    let resumed: ResumeFrom | undefined;
    if (assignment.backend === "pi-auto" && !hostGoalOrigins)
      throw new DelegatedGoalNoEffectError("Pi Auto Goal lifetime origins are unavailable");
    const piAutoContinuity = resumePreparation?.piAutoContinuity;
    try {
      let retainedWorktreeInfo: WorktreeInfo | undefined;
      if (previous) {
        this.loadRetainedGoal(owner, previous);
        const existing = this.owned(owner, previous.jobId);
        if (existing) {
          const { g, c, m } = this.goalManifest(owner, previous, assignment.entryId, true);
          retainedWorktreeInfo = c.spec.worktreeInfo;
          await waitForGoalStop(
            () => this.verifyGoalStopped(owner, previous, assignment.entryId),
            this.goalStopTimeoutMs,
          );
          const previousProcessDead = c.reaped || (await this.tmux.inspect(m)).dead;
          if (assignment.backend === "pi-auto") {
            const workerAlive =
              lifecycleControlDecision({
                type: "goalPriorAttempt",
                reaped: c.reaped,
                processDead: previousProcessDead,
              }) === "reuseGoalWorker";
            const finalizedPiAuto = !piAutoContinuity;
            if (workerAlive && finalizedPiAuto) {
              effectStarted = true;
              await this.piAuto.stopPiAutoGoalAttempt(owner, previous, assignment.entryId);
            } else if (workerAlive) {
              if (g.launchMode === "guard-only") await this.sendMode(g, c, m);
              publishLifecycleControl(c, g, {
                type: "goalResume",
                cancelled: g.cancelled,
                childCancelled: c.state === "cancelled",
                restart: true,
              });
              this.save(g);
              return previous;
            }
            legacySession = m.sessionFile;
          } else {
            let ownedIntegrationWorktree = false;
            if (
              gitCheckout &&
              retainedWorktreeInfo !== undefined &&
              retainedWorktreeInfo.borrowed !== true
            ) {
              const record = await verifyOwnedIntegrationWorktree(
                owner,
                {
                  ownerSessionId: owner,
                  taskId: previous.taskId,
                  childId: previous.childId,
                },
                retainedWorktreeInfo,
              );
              ownedIntegrationWorktree = !record.released;
            }
            const resumeDecision = lifecycleStep(undefined, {
              type: "coordinatorResume",
              gitCheckout: gitCheckout === true,
              priorProcessDead: previousProcessDead,
              ownedIntegrationWorktree,
            });
            if (resumeDecision.accepted && resumeDecision.decision === "reuse") {
              effectStarted = true;
              if (g.launchMode === "guard-only") await this.sendMode(g, c, m);
              publishLifecycleControl(c, g, {
                type: "goalResume",
                cancelled: g.cancelled,
                childCancelled: c.state === "cancelled",
                restart: true,
              });
              this.save(g);
              return previous;
            }
            if (
              resumeDecision.accepted &&
              resumeDecision.decision === "stop-and-relaunch" &&
              !previousProcessDead
            ) {
              effectStarted = true;
              await this.exitGoalWorker(owner, previous, assignment.entryId);
              await this.boundedRefresh(owner, "Refreshing workers after the Goal worker exited");
            }
            await releaseWorktree(owner, previous.taskId, previous.childId);
            legacySession = m.sessionFile;
          }
        }
        if (!legacySession || (!existing && this.byChild(owner, previous.taskId)))
          throw new Error("Legacy Goal resume requires exact stopped retained-session proof");
      }
      if (assignment.backend === "pi-auto") {
        coordinatorSpec = { ...spec, automaticWorktrees: false };
        resumed = previous
          ? {
              child: {
                taskId: previous.taskId,
                attempt: previous.attempt,
                spec: { ...spec, cwd },
              } as Child,
              sessionFile: legacySession!,
              compact: false,
            }
          : undefined;
      } else {
        const worktreePlan = lifecycleStep(undefined, {
          type: "coordinatorWorktree",
          gitCheckout: gitCheckout === true,
          retainedWorktree: retainedWorktreeInfo !== undefined,
          borrowedWorktree: retainedWorktreeInfo?.borrowed === true,
        });
        createWorktreeForResume = worktreePlan.accepted && worktreePlan.decision === "create";
        const coordinatorWorktree =
          worktreePlan.accepted && worktreePlan.decision === "create"
            ? {}
            : worktreePlan.accepted && worktreePlan.decision === "reuse"
              ? retainedWorktreeInfo
              : undefined;
        coordinatorSpec = {
          ...spec,
          ...(coordinatorWorktree !== undefined
            ? {
                worktree: worktreePlan.accepted && worktreePlan.decision === "reuse" ? true : {},
                ...(worktreePlan.accepted && worktreePlan.decision === "reuse"
                  ? { worktreeInfo: coordinatorWorktree }
                  : {}),
              }
            : {}),
        };
        if (
          gitCheckout === true &&
          worktreePlan.accepted &&
          worktreePlan.decision === "create" &&
          (await ownedWorktrees(owner)).some((record) => record.taskId === previous?.taskId)
        )
          throw new Error(
            "The prior Goal worktree identity is recorded but unavailable. Refusing to replace it",
          );
        resumed = previous
          ? {
              child: {
                taskId: previous.taskId,
                childId: previous.childId,
                attempt: previous.attempt,
                spec: { ...coordinatorSpec, cwd },
              } as Child,
              sessionFile: legacySession!,
              compact: false,
              stoppedAttempts: [
                {
                  ownerSessionId: owner,
                  taskId: previous.taskId,
                  childId: previous.childId,
                  attempt: previous.attempt,
                },
                ...this.stoppedAttempts(owner, previous.taskId),
              ],
            }
          : undefined;
      }
    } catch (error) {
      if (effectStarted) throw error;
      if (isDelegatedGoalNoEffectError(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new DelegatedGoalNoEffectError(message);
    }
    let jobId: string | undefined;
    const allocatedAttempt = () => {
      if (!jobId) return undefined;
      let group = this.owned(owner, jobId);
      if (!group) {
        // Refresh can evict a stopped successor before launch readiness fails.
        // Reload only the exact allocated job. Never resolve through the prior task.
        this.loadRetainedTarget(owner, { job_id: jobId });
        group = this.owned(owner, jobId);
      }
      const child = group?.children[0];
      return group && child ? { group, child } : undefined;
    };
    const failAttempt = async (error: unknown): Promise<never> => {
      if (
        isDelegatedGoalNoEffectError(error) &&
        (assignment.backend !== "pi-auto" || (!effectStarted && !jobId))
      )
        throw error;
      const { group, child } = allocatedAttempt() ?? {};
      if (!group || !child) {
        if (assignment.backend === "pi-auto")
          throw new Error(
            "Pi Auto bootstrap allocation outcome requires reconciliation: " +
              (error instanceof Error ? error.message : String(error)),
            { cause: error },
          );
        if (!effectStarted) {
          const message = error instanceof Error ? error.message : String(error);
          throw new DelegatedGoalNoEffectError(message);
        }
        throw error;
      }
      const message = child.error ?? (error instanceof Error ? error.message : String(error));
      if (child.state === "failed" && this.launchHadNoEffect(child) && !effectStarted) {
        child.launchNoEffect = true;
        this.save(group);
        throw new DelegatedGoalNoEffectError(message);
      }
      throw new DelegatedGoalLaunchFailure(message, this.goalChild(group, child));
    };
    let result: any;
    try {
      result = await this.launch(
        { ...coordinatorSpec, background: true },
        owner,
        cwd,
        undefined,
        (value) => {
          const updatedJobId = value?.details?.job_id;
          if (typeof updatedJobId === "string") jobId = updatedJobId;
        },
        resumed,
        assignment,
        piAutoContinuity,
        hostGoalOrigins,
        createWorktreeForResume,
        () => {
          effectStarted = true;
        },
      );
    } catch (error) {
      return await failAttempt(error);
    }
    const responseJobId = (result.details as any).job_id;
    if (typeof responseJobId === "string") jobId = responseJobId;
    try {
      if (!jobId) throw new Error("Managed Goal launch did not return a job identity");
      // The shared scan may predate this allocation. Join only this attempt's group so
      // readiness neither misses its launch nor waits for unrelated workers (#1009).
      await this.boundedRefresh(
        owner,
        "Refreshing workers after the Goal worker launched",
        allocatedAttempt()?.group,
      );
      const { group, child } = allocatedAttempt() ?? {};
      if (
        goalEvidenceDecision({
          type: "goalLaunchProof",
          groupPresent: !!group,
          childPresent: !!child,
          childStatus: child?.state,
        }) !== true
      )
        throw new Error(child?.error ?? "Managed Goal launch unavailable");
      const manifest = this.manifest(child);
      if (!manifest) throw new Error("Managed Goal worker did not become ready");
      await this.tmux.waitReady(manifest, workerReadyTimeoutMs(manifest));
      return {
        taskId: child.taskId,
        childId: child.childId,
        jobId: group.id,
        attempt: child.attempt,
        model: child.spec.model,
        backend: assignment.backend ?? "native",
        piAutoWorkerBin: assignment.piAutoWorkerBin,
        repos: assignment.repos,
      };
    } catch (error) {
      return await failAttempt(error);
    }
  }
  /** A cancelled run takes a moment to go idle, so settle is retried briefly. */
  private async settleCancelledGoal(
    owner: string,
    ref: DelegatedGoalChild,
    c: Child,
    goal: ChildGoalSnapshot,
    signal?: AbortSignal,
  ) {
    const deadline = Date.now() + GOAL_SETTLE_TIMEOUT_MS;
    for (;;) {
      try {
        await this.goalRequest(
          owner,
          ref,
          c.spec.assignedGoal!.entryId,
          {
            operation: "settle",
            expectedGoalId: goal.goalId,
            expectedActivationId: goal.activationId,
          },
          this.cancelTimeoutMs,
          signal,
        );
        return;
      } catch (error) {
        if (goalEvidenceDecision({ type: "retryGoalSettle", now: Date.now(), deadline }) !== true)
          throw error;
        await pause(GOAL_STOP_RETRY_MS);
      }
    }
  }
  /** A finished worker needs a saved report unless cancelled. Once its completion is published,
   * after a grace period for follow-ups its process ends. A Goal coordinator does
   * the same once its Goal is complete, paused or taken over by a newer attempt. Its records stay:
   * result still reads the saved report, prompt or resume starts a new attempt from its
   * session, and reap cleans up as usual. */
  private async exitFinishedWorker(g: Group, c: Child) {
    if (!this.finishedWorkerCanExit(g, c)) return;
    const token = terminalToken(c);
    const grace = publishLifecycleControl(c, g, {
      type: "exitGrace",
      token,
      now: Date.now(),
      graceMs: finishedWorkerGraceMs(),
    });
    if (grace === "stampExitGrace") {
      this.save(g);
      return;
    }
    if (grace === "waitExitGrace") return;
    let m: TuiWorkerManifest | undefined;
    try {
      m = this.manifest(c);
    } catch {
      return;
    }
    if (!m) return;
    publishLifecycleControl(c, g, { type: "publishExitAttempt", token: terminalToken(c) });
    try {
      const processDecision = lifecycleControlDecision({
        type: "finishedWorkerProcess",
        processDead: (await this.tmux.inspect(m)).dead,
      });
      if (processDecision === "exitWorker") await this.exitIdleWorker(m);
      publishLifecycleControl(c, g, { type: "publishExit", exited: true });
    } catch {
      // A busy or older worker keeps running until reap, as before.
    }
    this.save(g);
  }
  private finishedWorkerCanExit(g: Group, c: Child): boolean {
    if (
      lifecycleControlDecision({
        type: "finishedWorkerExitCandidate",
        active: active(c),
        reaped: c.reaped,
        exited: c.exited,
        reaping: g.reaping,
      }) !== "collectExitEvidence"
    )
      return false;
    return (
      lifecycleControlDecision({
        type: "finishedWorkerExit",
        active: active(c),
        reaped: c.reaped,
        exited: c.exited,
        reaping: g.reaping,
        isGoal: !!c.spec.assignedGoal,
        goalLeftAttempt: !c.spec.assignedGoal || this.goalLeftAttempt(g, c),
        needsAttention: !!c.needsAttention || !!c.observationError,
        hasPendingPrompts: !!c.promptsAfterStart?.length,
        cancelled: c.state === "cancelled",
        hasReport: c.report !== undefined,
        notificationCurrent: c.terminalNotification === terminalToken(c),
        exitAttemptCurrent: c.exitAttempt === terminalToken(c),
      }) === "exitEligible"
    );
  }
  private discardPromptsAfterStart(c: Child): number {
    if (!c.started) return 0;
    const discarded = c.promptsAfterStart?.length ?? 0;
    delete c.promptsAfterStart;
    return discarded;
  }
  /** Pending cancellation is not proof that a retained or resumed checkout was never used. */
  private unusedCancelledChild(c: Child): boolean {
    if (
      c.state !== "cancelled" ||
      c.started ||
      c.attempt !== 1 ||
      c.activityCwd ||
      c.workerSessionId ||
      c.resumeSessionFile ||
      (c.launch && (c.launch.rec !== "failed" || c.launch.started)) ||
      this.manifest(c)
    )
      return false;
    if (!existsSync(c.directory)) return true;
    const directory = lstatSync(c.directory);
    return (
      directory.isDirectory() &&
      !directory.isSymbolicLink() &&
      realpathSync(c.directory) === c.directory &&
      readdirSync(c.directory).length === 0
    );
  }
  private async cleanupCancelledPendingWorktree(g: Group, c: Child): Promise<void> {
    const info = c.spec.worktreeInfo;
    if (!info || info.borrowed || !this.unusedCancelledChild(c)) return;
    const record = (await ownedWorktrees(g.owner)).find((row) => row.taskId === c.taskId);
    if (
      !record ||
      record.childId !== c.childId ||
      record.path !== info.path ||
      record.branch !== info.branch ||
      record.baseCommit !== info.baseCommit ||
      record.state !== "ready" ||
      record.released ||
      record.borrowers?.length ||
      record.completion ||
      record.reap ||
      record.retain
    )
      return;
    const report = await this.reconcileWorktrees(g, c, { unusedRootBase: record.baseCommit });
    if (report.removed.includes(info.path)) await releaseWorktree(g.owner, c.taskId, c.childId);
  }
  private cancelGroup(g: Group, onlyChild?: Child): Promise<number> {
    const targets = onlyChild ? [onlyChild] : g.children;
    // An automatic reap stops these workers anyway. Cancel joins it. A cancel during a group reap
    // still goes ahead, because it interrupts verification the reap may be waiting for.
    if (targets.some((c) => this.childReaps.has(c.childId)))
      return this.afterReaps(g, targets, "The cancel", false).then(() => 0);
    // A second cancel of the same workers joins the one in flight. Cancel is idempotent.
    const running = targets.map((child) => this.cancellingChildren.get(child.childId));
    if (running.every((flight) => flight !== undefined && flight === running[0]))
      return running[0]!;
    if (running.some((flight) => flight !== undefined))
      return Promise.all(running.filter(Boolean)).then(() => this.cancelGroup(g, onlyChild));
    for (const child of targets)
      this.observationEpochs.set(
        child.childId,
        (this.observationEpochs.get(child.childId) ?? 0) + 1,
      );
    const flight = this.cancelGroupBody(g, onlyChild).finally(() => {
      for (const child of targets)
        if (this.cancellingChildren.get(child.childId) === flight)
          this.cancellingChildren.delete(child.childId);
    });
    for (const child of targets) this.cancellingChildren.set(child.childId, flight);
    return flight;
  }
  private async cancelGroupBody(g: Group, onlyChild?: Child): Promise<number> {
    if (!onlyChild)
      applyLifecycleControl(
        lifecycleControlTransition(lifecycleControlState(undefined, g), {
          type: "publishGroupCancellation",
          cancelled: true,
        }),
        undefined,
        g,
      );
    delete g.cancelError;
    this.save(g);
    const failures: string[] = [];
    let discarded = 0;
    for (const c of onlyChild ? [onlyChild] : g.children) {
      const cancelResult = lifecycleControlTransition(lifecycleControlState(c, g), {
        type: "cancelChild",
        pending: c.state === "pending",
        reaped: c.reaped,
        launching: c.launch?.rec === "launching",
      });
      applyLifecycleControl(cancelResult, c, g);
      const cancelDecision = cancelResult.decision;
      if (cancelDecision === "cancelPending") {
        discarded += this.discardPromptsAfterStart(c);
        this.save(g);
        try {
          await this.cleanupCancelledPendingWorktree(g, c);
        } catch (error) {
          this.recordObservationError(c, String(error).slice(0, 300));
        }
        this.save(g);
        continue;
      }
      if (cancelDecision === "discardReaped") {
        discarded += this.discardPromptsAfterStart(c);
        this.save(g);
        continue;
      }
      try {
        if (cancelDecision === "failLaunching") {
          const launch = this.childLaunches.get(c);
          if (launch) {
            const deadline = c.launch?.rec === "launching" ? c.launch.deadline : Date.now();
            await settlesWithin(
              launch.catch(() => undefined),
              Math.max(0, deadline - Date.now()),
            );
          }
          c.error = await this.failLaunch(c, new Error("Launch cancelled"));
          const launchResult = lifecycleControlTransition(lifecycleControlState(c, g), {
            type: "cancelLaunchResult",
            launchFailed: (c.launch as LaunchRecord)?.rec === "failed",
          });
          applyLifecycleControl(launchResult, c, g);
          if (launchResult.decision !== "cancelLaunchSettled") throw new Error(c.error);
          delete c.error;
          discarded += this.discardPromptsAfterStart(c);
          this.save(g);
          continue;
        }
        const m = this.manifest(c);
        if (!m)
          throw new Error("Worker manifest unavailable. Owned-job cancellation is unconfirmed.");
        if ((await this.tmux.inspect(m)).dead) {
          // A gone worker runs nothing more. Its Goal stop is proven by the same
          // inspection, so only jobs it left running can still need cancelling.
          await this.tmux.cancelDeadJobs(m);
          publishLifecycleControl(c, g, {
            type: "publishCancellation",
            cancelled: true,
            ...(c.runSequence === undefined ? {} : { lastSequence: c.runSequence }),
          });
          delete c.error;
          discarded += this.discardPromptsAfterStart(c);
          this.save(g);
          continue;
        }
        let goal: ChildGoalSnapshot | undefined;
        const ref = this.goalChild(g, c);
        const bounded = deadlineSignal(
          this.cancelTimeoutMs,
          `The cancel request to worker ${c.childId}`,
          "The worker is stopped by force instead.",
        );
        let forceStopRequired = false;
        let cancellationSequence: number | undefined;
        const existingCancel = c.cleanupRequests?.cancel;
        const cancelOperationKey = `cancel:${c.childId}:${m.workerEpoch}:${c.attempt ?? 1}`;
        const reuseCancel =
          existingCancel?.workerEpoch === m.workerEpoch &&
          existingCancel.attempt === (c.attempt ?? 1) &&
          !existingCancel.settled;
        const logicalCancelRequestId = reuseCancel
          ? existingCancel!.logicalRequestId
          : `native-cancel:${c.childId}:${m.workerEpoch}:${randomBytes(12).toString("hex")}`;
        const cleanupRequests = { ...c.cleanupRequests };
        const cancelControl = {
          operationKey: cancelOperationKey,
          logicalRequestId: logicalCancelRequestId,
          requestId: reuseCancel ? existingCancel!.requestId : logicalCancelRequestId,
          workerEpoch: m.workerEpoch,
          attempt: c.attempt ?? 1,
          settled: false,
        };
        cleanupRequests.cancel = cancelControl;
        c.cleanupRequests = cleanupRequests;
        this.save(g);
        // Cancels of one worker join, so this flow alone owns its cancel record.
        const persistCancelRequestId = (requestId: string) => {
          cancelControl.requestId = requestId;
          this.save(g);
        };
        const settleCancelRequest = () => {
          cancelControl.settled = true;
          this.save(g);
        };
        let cancelResponse: Awaited<ReturnType<typeof callTuiWorker>> | undefined;
        try {
          cancelResponse = await callTuiWorker(
            m,
            { operation: "cancel" },
            {
              timeoutMs: this.cancelTimeoutMs,
              signal: bounded.signal,
              requestId: cancelControl.requestId,
              onRequestId: persistCancelRequestId,
            },
          );
          const stopped = cancelResponse;
          if (
            lifecycleControlDecision({
              type: "goalCancelResult",
              accepted: stopped.ok,
            }) !== "goalCancelConfirmed"
          )
            throw new Error(stopped.message || "Worker cancellation was not confirmed");
          if (stopped.ok) cancellationSequence = stopped.sequence;
          if (c.spec.assignedGoal) {
            try {
              goal = await this.goalRequest(
                g.owner,
                ref,
                c.spec.assignedGoal.entryId,
                { operation: "observe" },
                this.cancelTimeoutMs,
                bounded.signal,
              );
              if (goal.status === "active")
                await this.goalRequest(
                  g.owner,
                  ref,
                  c.spec.assignedGoal.entryId,
                  {
                    operation: "pause",
                    expectedGoalId: goal.goalId,
                    expectedActivationId: goal.activationId,
                  },
                  this.cancelTimeoutMs,
                  bounded.signal,
                );
              await this.settleCancelledGoal(g.owner, ref, c, goal, bounded.signal);
            } catch (error) {
              forceStopRequired = timedOutLifecycleRequest(error, bounded.signal);
              throw error;
            }
          }
        } catch (error) {
          if (
            cancelResponse?.receipt === "failed" &&
            !["ambiguous", "stale"].includes(cancelResponse.code ?? "")
          )
            settleCancelRequest();
          if (!forceStopRequired && !timedOutLifecycleRequest(error, bounded.signal)) throw error;
          bounded.dispose();
          const stopProof = await this.tmux.forceStopUnresponsive(m);
          const forceStop = lifecycleControlTransition(lifecycleControlState(c, g), {
            type: "verifiedForceStop",
            identityVerified: true,
            processDead: true,
            cancelGroup: !onlyChild,
            ...(c.runSequence === undefined ? {} : { lastSequence: c.runSequence }),
          });
          if (forceStop.decision !== "forceStopPublished")
            throw new Error("Verified worker stop was not accepted by lifecycle policy");
          applyLifecycleControl(forceStop, c, g);
          c.forceStopProof = stopProof;
          this.save(g);
          settleCancelRequest();
          if (c.spec.assignedGoal) await this.reconcileVerifiedStoppedGoal(g, c, stopProof);
          delete c.error;
          discarded += this.discardPromptsAfterStart(c);
          this.save(g);
          continue;
        } finally {
          bounded.dispose();
        }
        if (c.spec.assignedGoal) await this.exitCancelledCoordinator(m);
        publishLifecycleControl(c, g, {
          type: "publishCancellation",
          cancelled: true,
          ...(cancellationSequence === undefined ? {} : { lastSequence: cancellationSequence }),
        });
        settleCancelRequest();
        delete c.error;
        discarded += this.discardPromptsAfterStart(c);
        this.save(g);
      } catch (error) {
        c.error = error instanceof Error ? error.message : String(error);
        failures.push(`${c.childId}: ${c.error}`);
        this.save(g);
      }
    }
    if (failures.length) {
      g.cancelError = failures.join("\n");
      this.save(g);
      const noun = discarded === 1 ? "prompt" : "prompts";
      throw new Error(
        `Worker cancellation incomplete\n${failures.join("\n")}` +
          `\nDiscarded ${discarded} unsent ${noun}.`,
      );
    }
    this.save(g);
    return discarded;
  }
  async promote(owner: string, jobId: string): Promise<void> {
    const group = this.owned(owner, jobId);
    if (!group) throw new Error("Unknown TUI subagent");
    await this.groupSerial(group, () => this.promoteGroup(owner, jobId));
  }
  private async promoteGroup(owner: string, jobId: string): Promise<void> {
    const caller = await this.tmux.resolveCaller();
    const g = await this.serial(async () => {
      if (!this.lifecycleContext(owner))
        throw new Error("Subagent promotion authority unavailable");
      const g = this.owned(owner, jobId);
      if (!g) throw new Error("Unknown TUI subagent");
      if (caller.socketPath !== g.caller.socketPath || caller.serverEpoch !== g.caller.serverEpoch)
        throw new Error("Promotion requires the original tmux server");
      g.caller = caller;
      g.background = true;
      g.promotionPending = true;
      this.save(g);
      return g;
    }, "Promoting the worker");
    const manifests = g.children
      .filter((c) => !c.reaped)
      .map((c) => this.manifest(c))
      .filter(Boolean) as TuiWorkerManifest[];
    if (manifests.length) await this.tmux.promote(manifests, caller);
    await this.serial(async () => {
      g.promotionPending = false;
      this.save(g);
    });
  }
  async promoteForeground(owner: string): Promise<number> {
    const ids = [...this.foregroundWaits].filter((key) => this.groups.get(key)?.owner === owner);
    for (const key of ids) await this.promote(owner, key);
    return ids.length;
  }
  async operatorMode(owner: string, enabled: boolean): Promise<ModeDelivery | undefined> {
    if (this.disposition() !== "guard-only") return;
    if (this.liveOperatorMode(owner) !== enabled) return; // stale or forged bus event
    // Mode changes must not wait behind slow child launches or model work.
    // A separate serialized capability queue also orders initial inheritance.
    const targets: ModeTarget[] = [];
    for (const g of this.groups.values())
      if (g.owner === owner && g.launchMode === "guard-only") {
        g.operatorEnabled = enabled;
        this.save(g);
        for (const c of g.children) {
          const m = this.manifest(c);
          if (!m || c.reaped) continue;
          if (m.assignedGoal?.backend === "pi-auto") {
            if (!isPiAutoGoalManagedLaunch(m))
              throw new Error("Pi Auto managed launch binding is unverifiable");
            continue;
          }
          targets.push({
            childId: c.childId,
            send: () => this.sendMode(g, c, m),
            // Only the pane process's own identity proves a worker gone;
            // a retained "lost" state alone does not.
            stopped: async () =>
              !!m.panePid &&
              !!m.paneProcessToken &&
              !(await processIsAlive(m.panePid, m.paneProcessToken)),
          });
        }
      }
    return await deliverMode(targets);
  }
  private retainedView<T>(owner: string, read: () => T): T {
    try {
      return read();
    } finally {
      this.evictRetainedGroups(owner);
    }
  }
  taskRecord(owner: string, taskId: string): any | undefined {
    return this.retainedView(owner, () => {
      this.loadRetainedTaskHistory(owner, taskId);
      const found = this.byChild(owner, taskId);
      if (!found) return;
      const { group: g, child: c } = found;
      return {
        taskId: c.taskId,
        ownerSessionId: owner,
        childId: c.childId,
        groupId: g.id,
        attempt: c.attempt ?? 1,
        spec: c.spec,
        state: active(c) && c.state !== "waiting" ? "running" : "idle",
        executionStatus: c.state,
        reaped: c.reaped === true,
        groupChildren: g.children.map((child) => ({
          childId: child.childId,
          status: child.state,
          reaped: child.reaped === true,
        })),
        createdAt: g.createdAt,
        updatedAt: g.createdAt,
        checkpointed: (c.lastOutcome as any)?.state === "checkpointed",
        requiresCompaction: c.requiresCompaction,
        nextAction: (c.lastOutcome as any)?.next_action,
        latestSummary: (c.lastOutcome as any)?.summary,
        history: [...this.groups.values()]
          .filter((group) => group.owner === owner)
          .flatMap((group) =>
            group.children
              .filter((child) => child.taskId === taskId)
              .map((child) => ({
                attempt: child.attempt ?? 1,
                childId: child.childId,
                finishedAt: group.createdAt,
                outcome: (child.lastOutcome as any)?.state,
                execution: child.state,
              })),
          ),
      };
    });
  }
  /** Return retained native task snapshots without refresh, observation or writes. */
  readonlyTaskList(owner: string): any[] {
    if (this.owner !== owner) throw new Error("Native task snapshots belong to another Pi session");
    return this.retainedView(owner, () => {
      this.loadRetainedGroups(owner);
      return [...this.groups.values()]
        .filter((g) => g.owner === owner)
        .flatMap((g) =>
          g.children.map((c) => {
            const manifest = this.manifest(c);
            return {
              taskId: c.taskId,
              childId: c.childId,
              groupId: g.id,
              runtimeId: manifest?.runtimeId ?? null,
              attempt: c.attempt ?? 1,
              status: c.state,
              reaped: !!c.reaped,
              title: this.canonicalTitle(c),
              kind: "subagent",
              needsAttention: active(c) && c.needsAttention === true,
              ...(c.spec.verification?.length
                ? { checks: taskChecks(c.spec.verification, c.verification as any) }
                : {}),
              summary:
                typeof (c.lastOutcome as any)?.summary === "string"
                  ? (c.lastOutcome as any).summary.slice(0, 2000)
                  : undefined,
              lastUpdated: null,
              stale: true,
            };
          }),
        );
    });
  }
  /** Verify only the requested inventory page. Retention snapshots remain stale;
   * authenticated live status is the sole freshness authority. Never refresh,
   * observe, persist or control a worker from a read-only inventory request. */
  async readonlyTaskInventory(owner: string, rows: any[]): Promise<any[]> {
    if (this.owner !== owner || this.closed) throw new Error("Native inventory owner unavailable");
    if (rows.length > 50) throw new Error("Native inventory page exceeds read budget");
    const generation = this.generation;
    return await Promise.all(
      rows.map(async (row) => {
        row = { ...row, stale: true, lastUpdated: null }; // Never inherit caller/cached freshness.
        const found = this.byChild(owner, row.childId);
        if (!found || found.child.reaped) return row;
        const { child, group } = found;
        try {
          const pinned = this.manifest(child);
          if (
            !pinned ||
            pinned.ownerSessionId !== owner ||
            pinned.groupId !== group.id ||
            pinned.taskId !== row.taskId ||
            pinned.childId !== row.childId ||
            pinned.attempt !== row.attempt ||
            pinned.runtimeId !== row.runtimeId ||
            pinned.sessionFile !== join(child.directory, "session.jsonl")
          )
            return row;
          const status = validateLiveStatus(
            await callTuiWorker(pinned, { operation: "status" }, { timeoutMs: 200 }),
            pinned,
          );
          if (!status || status.phase === "closing") return row;
          const current = this.byChild(owner, row.childId),
            after = this.manifest(child);
          if (
            this.owner !== owner ||
            this.closed ||
            this.generation !== generation ||
            current?.child !== child ||
            current?.group !== group ||
            child.reaped ||
            !after ||
            JSON.stringify(after) !== JSON.stringify(pinned)
          )
            return row;
          // Do not bless a retained execution snapshot that disagrees with live state.
          if (
            status.active !== (active(child) && child.state !== "waiting") ||
            row.status !== child.state
          )
            return row;
          if (
            status.active
              ? child.state !== "running" || status.phase !== "running"
              : !["completed", "failed", "cancelled", "waiting"].includes(child.state) ||
                status.phase !== "settled" ||
                !child.report ||
                status.lastReport !== child.report
          )
            return row;
          return { ...row, stale: false, lastUpdated: new Date().toISOString() };
        } catch {
          return row;
        } // Missing, legacy, timed-out and rotated sources stay stale.
      }),
    );
  }
  readonlyIndependentSource(
    owner: string,
    input: { taskId: string; childId: string; attempt: number; runtimeId: string | null },
  ): any {
    if (this.owner !== owner) throw new Error("Independent source belongs to another session");
    const found = this.byChild(owner, input.childId);
    if (
      !found ||
      found.child.childId !== input.childId ||
      found.child.taskId !== input.taskId ||
      (found.child.attempt ?? 1) !== input.attempt
    )
      throw new Error("Source worker identity changed");
    const c = found.child,
      manifest = this.manifest(c);
    if ((manifest?.runtimeId ?? null) !== input.runtimeId)
      throw new Error("Source identity changed");
    // Opening copies a stable checkpoint; it neither controls nor resumes this worker.
    // Validate the same owner/attempt/runtime manifest used by live session reads.
    if (active(c) || !c.report) this.readonlyTaskSessionSource(owner, input);
    const report =
      c.report && !active(c) ? (this.retainedArtifact(c, c.report, "report") as any) : undefined;
    const file = join(c.directory, "session.jsonl");
    if ((report && report.sessionFile !== file) || (manifest && manifest.sessionFile !== file))
      throw new Error("Source session identity changed");
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o022 ||
      stat.size > 32 * 1024 * 1024
    )
      throw new Error("Source file unavailable");
    return {
      taskId: c.taskId,
      childId: c.childId,
      attempt: c.attempt ?? 1,
      runtimeId: manifest?.runtimeId ?? null,
      file,
      title: this.canonicalTitle(c),
      cwd: c.spec.cwd,
      leafId: typeof report?.leafId === "string" ? report.leafId : null,
      assistantDigest: report?.assistant
        ? createHash("sha256").update(JSON.stringify(report.assistant)).digest("hex")
        : null,
      report: report ? c.report : null,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
    };
  }
  readonlyHasTask(
    owner: string,
    input: { taskId: string; childId: string; attempt: number },
  ): boolean {
    if (this.owner !== owner) return false;
    return this.retainedView(owner, () => {
      this.loadRetainedTarget(owner, { child_id: input.childId });
      return [...this.groups.values()].some(
        (group) =>
          group.owner === owner &&
          group.children.some(
            (child) =>
              child.taskId === input.taskId &&
              child.childId === input.childId &&
              (child.attempt ?? 1) === input.attempt,
          ),
      );
    });
  }
  readonlyTaskSessionSource(
    owner: string,
    input: { taskId: string; childId: string; attempt: number; runtimeId?: string | null },
  ): any {
    if (this.owner !== owner) throw new Error("Session source belongs to another Pi session");
    return this.retainedView(owner, () => {
      this.loadRetainedTarget(owner, { child_id: input.childId });
      const found = this.byChild(owner, input.childId);
      if (
        !found ||
        found.child.taskId !== input.taskId ||
        (found.child.attempt ?? 1) !== input.attempt
      )
        throw new Error("Session source identity changed");
      const { group, child } = found,
        manifest = this.manifest(child);
      if (
        !manifest ||
        manifest.ownerSessionId !== owner ||
        manifest.groupId !== group.id ||
        manifest.taskId !== child.taskId ||
        manifest.childId !== child.childId ||
        manifest.attempt !== (child.attempt ?? 1) ||
        (input.runtimeId !== undefined && manifest.runtimeId !== input.runtimeId)
      )
        throw new Error("Session source manifest identity changed");
      const path = join(child.directory, "session.jsonl");
      if (manifest.sessionFile !== path) throw new Error("Invalid session source path");
      let retainedSessionFile: string | undefined;
      try {
        validateRetainedConversationFile(path);
        retainedSessionFile = path;
      } catch {
        /* Status identity remains useful without a trusted transcript. */
      }
      const state = new TuiWorkerStore(child.directory).readState(false);
      if (state.active !== active(child) && !["pending", "launching"].includes(child.state))
        throw new Error("Active session state identity is inconsistent");
      const status = active(child)
        ? "running"
        : child.state === "failed"
          ? "failed"
          : child.state === "cancelled"
            ? "cancelled"
            : child.state === "lost"
              ? "lost"
              : child.state === "completed"
                ? "completed"
                : group.cancelled
                  ? "cancelled"
                  : "lost";
      return {
        taskId: child.taskId,
        childId: child.childId,
        groupId: group.id,
        attempt: child.attempt ?? 1,
        runtimeId: manifest.runtimeId,
        reaped: child.reaped === true,
        ...(retainedSessionFile ? { sessionFile: retainedSessionFile } : {}),
        status,
        title: this.canonicalTitle(child),
        cwd: child.spec.cwd,
      };
    });
  }
  async readonlyTaskConversation(
    owner: string,
    input: {
      taskId: string;
      childId: string;
      attempt: number;
      runtimeId: string | null;
      cursor?: number;
    },
  ): Promise<any> {
    if (this.owner !== owner) throw new Error("Conversation belongs to another Pi session");
    const found = this.byChild(owner, input.childId);
    if (
      !found ||
      found.child.childId !== input.childId ||
      found.child.taskId !== input.taskId ||
      (found.child.attempt ?? 1) !== input.attempt
    )
      throw new Error("Conversation identity changed");
    const { child: c, group: g } = found;
    const manifest = this.manifest(c);
    if ((manifest?.runtimeId ?? null) !== input.runtimeId)
      throw new Error("Conversation runtime changed");
    const path = join(c.directory, "session.jsonl");
    if (manifest && manifest.sessionFile !== path) throw new Error("Invalid conversation path");
    let retained;
    try {
      retained = readRetainedConversation(path, input.cursor);
    } catch (error) {
      if (!sessionNotWrittenYet(c, g, error, path)) throw error;
      retained = { messages: [], truncated: false, lastUpdated: null };
    }
    let live: any = {};
    if (manifest && !c.reaped) {
      const pinned = structuredClone(manifest);
      try {
        const statusReply = await callTuiWorker(
          pinned,
          { operation: "status" },
          { timeoutMs: 1500 },
        );
        const state = validateLiveStatus(statusReply, pinned);
        if (state) {
          const afterSequence = Math.max(0, state.sequence - 24);
          const eventReply = await callTuiWorker(
            pinned,
            { operation: "events", afterSequence },
            { timeoutMs: 1500 },
          );
          const events = validateLiveEvents(eventReply, pinned, afterSequence);
          const current = this.manifest(c);
          if (
            !current ||
            current.ownerSessionId !== pinned.ownerSessionId ||
            current.taskId !== pinned.taskId ||
            current.runtimeId !== pinned.runtimeId ||
            current.groupId !== pinned.groupId ||
            current.childId !== pinned.childId ||
            current.attempt !== pinned.attempt ||
            current.workerEpoch !== pinned.workerEpoch ||
            current.sessionFile !== pinned.sessionFile ||
            current.controlSocket !== pinned.controlSocket
          )
            throw new Error("Live worker manifest changed");
          const running = state.active === true && state.phase === "running" && !state.idleDecision;
          live = {
            stale: false,
            liveSequence: state.sequence,
            ...(running ? { execution: "running", liveText: state.liveText } : {}),
            liveEvents: events
              .filter((event: any) =>
                ["conversation_tool_start", "conversation_tool_end"].includes(event.kind),
              )
              .map((event: any) => ({
                sequence: event.sequence,
                kind: event.kind === "conversation_tool_start" ? "tool_start" : "tool_end",
                toolCallId: event.data.toolCallId,
                name: event.data.name,
                ...(event.kind === "conversation_tool_start"
                  ? {
                      status: "running",
                      arguments: event.data.arguments,
                      toolArguments: validateToolPresentationArguments(
                        event.data.name,
                        event.data.toolArguments,
                      ),
                    }
                  : {
                      toolPresentation:
                        event.data.toolPresentation?.toolName === event.data.name
                          ? validateToolPresentation(event.data.toolPresentation)
                          : undefined,
                      status: event.data.status,
                      result: truncateUtf8(
                        typeof event.data.result === "string"
                          ? event.data.result
                          : event.data.resultFormat === "text" &&
                              event.data.result?.normalized === true &&
                              typeof event.data.result.preview === "string"
                            ? event.data.result.preview + "\n[truncated]"
                            : JSON.stringify(event.data.result),
                        2048,
                      ).text,
                      ...(event.data.resultFormat === "text" ? { resultFormat: "text" } : {}),
                    }),
              }))
              .slice(-12),
          };
        }
      } catch {
        live = {};
      } // Invalid, stale or old worker replies never become live UI state.
    }
    const execution =
      live.execution === "running"
        ? "running"
        : c.state === "completed"
          ? "completed"
          : c.state === "failed"
            ? "failed"
            : c.state === "cancelled"
              ? "cancelled"
              : c.state === "lost"
                ? "lost"
                : undefined;
    return {
      taskId: c.taskId,
      childId: c.childId,
      groupId: g.id,
      attempt: c.attempt ?? 1,
      runtimeId: manifest?.runtimeId ?? null,
      ...retained,
      ...live,
      stale: live.stale !== false,
      ...(execution ? { execution } : {}),
    };
  }
  readonlyTaskReport(owner: string, taskId: string, maxBytes = 48 * 1024): any {
    if (this.owner !== owner) throw new Error("Native task snapshots belong to another Pi session");
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 48 * 1024)
      throw new Error("Invalid report byte limit");
    return this.retainedView(owner, () => {
      this.loadRetainedTarget(owner, { task_id: taskId });
      const found = this.byChild(owner, taskId);
      if (!found) return undefined;
      const { group: g, child: c } = found;
      let text = "";
      let lastUpdated: string | null = null;
      if (c.report) {
        try {
          const reportPath = resolve(c.report);
          if (
            !reportPath.startsWith(`${resolve(c.directory)}/`) ||
            !/^report-[0-9]+-[a-f0-9]{16}\.json$/.test(
              reportPath.slice(reportPath.lastIndexOf("/") + 1),
            )
          )
            throw new Error("Invalid retained report identity");
          const artifact = readPrivateJson(reportPath) as any;
          // Reports retain session identity, assistant output and context metadata.
          // Return text content only: no session path, model metadata, tool calls, or diagnostics.
          if (
            typeof artifact?.timestamp === "string" &&
            Number.isFinite(Date.parse(artifact.timestamp))
          )
            lastUpdated = artifact.timestamp;
          const assistant = artifact?.assistant;
          text =
            typeof assistant?.content === "string"
              ? assistant.content
              : Array.isArray(assistant?.content)
                ? assistant.content
                    .filter((part: any) => part?.type === "text" && typeof part.text === "string")
                    .map((part: any) => part.text)
                    .join("\n")
                : "";
        } catch {}
      }
      if (!text.trim() && c.state === "completed") text = (c.lastOutcome as any)?.summary ?? "";
      text = text
        .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
        .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
      const bounded = truncateUtf8(text, maxBytes);
      text = bounded.text;
      const truncated = bounded.truncated;
      const manifest = this.manifest(c);
      return {
        taskId: c.taskId,
        childId: c.childId,
        groupId: g.id,
        runtimeId: manifest?.runtimeId ?? null,
        attempt: c.attempt ?? 1,
        text,
        truncated,
        lastUpdated,
        stale: true,
      };
    });
  }
  taskList(owner: string): any[] {
    return this.retainedView(owner, () => {
      this.loadRetainedGroups(owner);
      const tasks = new Map<string, any>();
      // Group IDs are not chronological. Keep each task's highest attempt.
      for (const g of this.groups.values())
        if (g.owner === owner)
          for (const c of g.children) {
            if ((tasks.get(c.taskId)?.attempt ?? 0) > (c.attempt ?? 1)) continue;
            tasks.set(c.taskId, {
              task_id: c.taskId,
              child_id: c.childId,
              group_id: g.id,
              attempt: c.attempt ?? 1,
              state: active(c) && c.state !== "waiting" ? "running" : "idle",
              reaped: c.reaped === true,
              group_children: g.children.map((child) => ({
                child_id: child.childId,
                status: child.state,
                reaped: child.reaped === true,
              })),
              title: this.canonicalTitle(c),
              outcome: (c.lastOutcome as any)?.state,
              execution: c.state,
              can_resume: !active(c),
              checkpointed: (c.lastOutcome as any)?.state === "checkpointed",
              requires_compaction: c.requiresCompaction,
              summary: (c.lastOutcome as any)?.summary,
              next_action: (c.lastOutcome as any)?.next_action,
              updated_at: g.createdAt,
            });
          }
      return [...tasks.values()].reverse().slice(0, 50);
    });
  }
  async jobs(owner: string, taskId: string, params: unknown): Promise<any> {
    if (this.closed) throw new Error("Native TUI controller is closing");
    this.loadRetainedTarget(owner, { task_id: taskId });
    const found = this.byChild(owner, taskId);
    if (!found) throw new Error("Task does not belong to this parent session");
    if (found.child.reaped)
      throw new Error(
        "Child TUI was reaped. Its independent jobs are not implicitly cancelled. " +
          "Re-adopt their panes in a live Pi to manage them.",
      );
    const manifest = this.manifest(found.child);
    if (!manifest)
      throw new Error("Child TUI has not launched. No local job controller is available.");
    const request = parseTuiWorkerJobParams(params);
    let result;
    try {
      result = await callTuiWorker(
        manifest,
        { operation: "jobs", params: request },
        { timeoutMs: 5000 },
      );
    } catch {
      throw new Error(
        "Child-local job control is unavailable. Jobs remain independent. " +
          "Reconnect the worker or re-adopt their panes in a live Pi.",
      );
    }
    if (!result.ok) throw new Error(`Child-local job control ${result.code}: ${result.message}`);
    return result.data;
  }
  /** Reserve delegation until the enclosing worker either seals or releases cleanup.
   * Every child reap uses its own authenticated cleanup boundary recursively. */
  async prepareReap(
    owner: string,
    preserve: (report: unknown) => Promise<void>,
    options: { force?: true; reason?: string; allowFinishedWaiters?: true } = {},
  ): Promise<() => void> {
    if (!this.lifecycleContext(owner)) throw new Error("Subagent cleanup authority unavailable");
    this.reapReserved = true;
    this.loadRetainedGroups(owner);
    try {
      // A launch in flight commits or backs out before cleanup takes its inventory.
      await this.launchQueue.catch(() => undefined);
      await this.refreshFlight?.catch(() => undefined);
      await Promise.allSettled([...this.groupRefreshes.values()]);
      await Promise.allSettled([...this.childLaunches.values()]);
      await (async () => {
        const inventory = new TuiNativeManager(
          this.root,
          this.disposition,
          () => false,
          this.groupLimit,
        );
        if (inventory.inventoryErrors.length)
          throw new Error(
            `Subagent inventory is unverifiable: ` +
              `${inventory.inventoryErrors.slice(0, 16).join(", ")}`,
          );
        const groups = [...this.groups.values()].filter((g) => g.owner === owner);
        for (const g of groups) {
          for (const c of g.children) await this.observe(g, c);
          this.save(g);
        }
        const childFacts = groups.flatMap((g) =>
          g.children.map((c) => ({
            group: g,
            child: c,
            status: c.state,
            finishedWaiter: this.idleFinishedWaiter(c, options.allowFinishedWaiters),
          })),
        );
        const blockers = childFacts
          .filter(
            ({ status, finishedWaiter }) =>
              lifecycleDecision({
                type: "reapChildAdmission",
                status,
                allowFinishedWaiter: finishedWaiter,
              }) !== true,
          )
          .map(({ group, child }) => `${group.id}/${child.childId} ${child.state}`);
        const admission = lifecycleDecision({
          type: "prepareReapAdmission",
          children: childFacts.map(({ status, finishedWaiter }) => ({ status, finishedWaiter })),
        });
        if (admission !== true)
          throw new Error(
            `Active descendant subagents block reap: ${blockers.slice(0, 32).join(", ")}`,
          );
        // Reports are retained before any pane is removed. Never treat a model
        // task_outcome as execution settlement; observe() checks live activity.
        await preserve({
          groups: groups.map((g) => this.publicGroup(g)),
          results: groups.flatMap((g) =>
            g.children.map((c) => ({
              job_id: g.id,
              child_id: c.childId,
              report: c.report ? readPrivateJson(c.report) : undefined,
            })),
          ),
        });
        for (const g of groups)
          for (const c of g.children) {
            await this.reapChild(g, c, options);
          }
      })();
      return () => {
        this.reapReserved = false;
      };
    } catch (error) {
      this.reapReserved = false;
      throw error;
    }
  }
  worktreeReapOwners(owner: string): string[] {
    if (this.owner !== owner || !this.reapReserved)
      throw new Error("Worktree cleanup requires the owning subagent reservation");
    this.loadRetainedGroups(owner);
    const owners = new Set<string>([owner]);
    this.descendantGroups(owner, undefined, owners, true);
    return [...owners];
  }
  /** Available only under child-local cleanup reservation. Reuse authenticated ancestry. */
  worktreeReapTargets(owner: string) {
    if (this.owner !== owner || !this.reapReserved)
      throw new Error("Worktree cleanup requires the owning subagent reservation");
    this.loadRetainedGroups(owner);
    const groups = [...this.groups.values()].filter((g) => g.owner === owner);
    const all = [...groups, ...this.descendantGroups(owner, groups, undefined, true)];
    return this.worktreeTargets(all);
  }
  /** Observe any known managed task whose effective checkout is the path being reaped. */
  async worktreeReapActivity(
    owner: string,
    path: string,
    justReaped?: { ownerSessionId: string; taskId: string; childId: string; attempt: number },
    extraGroups: readonly Group[] = [],
    idlePeers?: Set<string>,
    inventory?: GroupInventory,
  ): Promise<boolean> {
    if (idlePeers && !justReaped)
      throw new Error("Idle peer retention requires an authenticated worker reap");
    if ((!justReaped && this.owner !== owner) || (!this.reapReserved && !justReaped))
      throw new Error("Worktree cleanup requires the owning subagent reservation");
    if (justReaped) {
      if (inventory) this.discoverNewGroups(inventory);
      else inventory = this.refreshGroupIndex();
    }
    this.loadRetainedGroups(owner);
    let persistedIdentityMatches = false;
    if (justReaped) {
      for (const [id, indexedOwner] of this.groupIndex) {
        if (indexedOwner !== justReaped.ownerSessionId) continue;
        const group = this.readGroupFromDisk(id);
        if (
          group.children.some(
            (child) =>
              child.taskId === justReaped.taskId &&
              child.childId === justReaped.childId &&
              child.attempt === justReaped.attempt,
          )
        ) {
          persistedIdentityMatches = true;
          if (!this.groups.has(id)) {
            this.restoreGroup(group);
            this.groups.set(id, group);
            this.savedGroups.set(id, JSON.stringify(group));
          }
        }
      }
    }
    if (!isAbsolute(path) || this.inventoryErrors.length)
      throw new Error("Managed subagent activity inventory is unavailable");
    let targetPath: string;
    try {
      targetPath = physicalPath(path).path;
    } catch {
      throw new Error("Managed subagent target physical identity is unavailable");
    }
    if (justReaped && !persistedIdentityMatches)
      throw new Error("Recently reaped managed worker identity is unavailable");
    if (
      justReaped &&
      ![...this.groups.values()].some(
        (group) =>
          group.owner === justReaped.ownerSessionId &&
          group.children.some(
            (child) =>
              child.taskId === justReaped.taskId &&
              child.childId === justReaped.childId &&
              child.attempt === justReaped.attempt,
          ),
      )
    )
      throw new Error("Recently reaped managed worker identity is unavailable");
    return Boolean(
      await this.inspectWorktreeActivity(
        targetPath,
        justReaped ? [justReaped] : [],
        extraGroups,
        idlePeers,
        inventory,
      ),
    );
  }
  /**
   * Read-only activity gate for provisioning; exemptions are authenticated
   * supervisor attachments.
   */
  async worktreeReuseActivity(
    path: string,
    supervisors: AttemptIdentity[],
  ): Promise<WorktreeConflict | undefined> {
    const fresh = new TuiNativeManager(this.root, this.disposition, () => false, this.groupLimit);
    if (fresh.inventoryErrors.length)
      throw new Error("Managed subagent activity inventory is unavailable");
    return fresh.inspectWorktreeActivity(physicalPath(path).path, supervisors);
  }
  private async inspectWorktreeActivity(
    targetPath: string,
    supervisors: AttemptIdentity[],
    extraGroups: readonly Group[] = [],
    idlePeers?: Set<string>,
    inventory?: GroupInventory,
  ): Promise<WorktreeConflict | undefined> {
    const groups = new Map(
      [...this.groups.values(), ...extraGroups].map((group) => [group.id, group]),
    );
    // Only workers that use this worktree count. A worker in another worktree nested inside it
    // uses that one, and a worker elsewhere is never read or observed.
    const nested = (await ownedWorktrees())
      .map((record) => record.path)
      .filter((path) => path !== targetPath && pathWithin(targetPath, path));
    const usesTarget = (cwd: string) =>
      pathWithin(targetPath, cwd) && !nested.some((path) => pathWithin(path, cwd));
    for (const group of groups.values())
      for (const child of group.children) {
        if (child.activityCwd !== undefined && isAbsolute(child.activityCwd))
          if (!usesTarget(child.activityCwd)) continue;
        if (
          supervisors.some(
            (self) =>
              group.owner === self.ownerSessionId &&
              child.taskId === self.taskId &&
              child.childId === self.childId &&
              (self.attempt === undefined || child.attempt === self.attempt),
          )
        )
          continue;
        if (child.reaped === true && !active(child)) continue;
        // An attempt that never started never used any checkout.
        if (this.launchHadNoEffect(child)) continue;
        let manifest: TuiWorkerManifest | undefined;
        try {
          manifest = this.manifest(child);
        } catch {
          throw new Error(
            `Managed worker launch identity is unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        }
        if (
          manifest &&
          (manifest.ownerSessionId !== group.owner ||
            manifest.groupId !== group.id ||
            manifest.taskId !== child.taskId ||
            manifest.childId !== child.childId ||
            manifest.attempt !== (child.attempt ?? 1))
        )
          throw new Error(
            `Managed worker launch identity is unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        if (
          child.activityCwd !== undefined &&
          manifest &&
          manifest.activityCwd !== child.activityCwd
        )
          throw new Error(
            `Managed worker launch-time checkout identity changed for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        const inUse = () => {
          if (idlePeers)
            throw new Error(
              `Worktree ${targetPath} is used by ${child.state} worker ` +
                `${group.owner}/${group.id}/${child.childId}`,
            );
          return { jobId: group.id, childId: child.childId, name: this.canonicalTitle(child) };
        };
        // A launch already reserves its intended checkout. Do not wait for its endpoint or
        // initial prompt before keeping that worktree (#867).
        if (child.state === "pending" || child.state === "launching") {
          if (usesTarget(child.activityCwd ?? manifest?.activityCwd ?? pendingCheckout(child)))
            return inUse();
          continue;
        }
        let activityCwd = child.activityCwd ?? manifest?.activityCwd;
        // Pre-activityCwd initial launches still have Pi's original physical cwd
        // in their private session header. Never reinterpret a lexical symlink,
        // resumed session, arbitrary file, or missing header as launch evidence.
        if (
          !activityCwd &&
          manifest &&
          child.attempt === 1 &&
          !child.resumeSessionFile &&
          manifest.sessionFile === join(child.directory, "session.jsonl")
        ) {
          try {
            const originalCwd = readRetainedSessionCwd(manifest.sessionFile);
            if (originalCwd === resolve(child.spec.cwd)) activityCwd = originalCwd;
          } catch {
            /* Missing/invalid legacy evidence remains fail-closed below. */
          }
        }
        if (!activityCwd || !isAbsolute(activityCwd))
          throw new Error(
            `Managed worker launch-time checkout identity unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        if (child.activityCwd === undefined && manifest?.activityCwd) {
          child.activityCwd = activityCwd;
          await this.persistDeadOwnerGroup(group, [group], undefined, inventory);
        }
        // Attribute by recorded launch identity before touching a possibly
        // removed, unrelated historical checkout.
        if (!usesTarget(activityCwd)) continue;
        let physicalCwd: { path: string; exists: boolean };
        try {
          physicalCwd = physicalPath(activityCwd);
        } catch {
          throw new Error(
            `Managed worker physical checkout identity is unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        }
        // A removed checkout is not activity once this finished attempt is provably dead.
        // A redirected ancestor or unresolved symlink is still an identity failure.
        if (
          !physicalCwd.exists &&
          physicalCwd.path === activityCwd &&
          !active(child) &&
          (await this.processGone(child))
        )
          continue;
        if (!physicalCwd.exists || physicalCwd.path !== activityCwd)
          throw new Error(
            `Managed worker physical checkout identity is unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}`,
          );
        if (active(child)) return inUse();
        await this.observe(group, child, true);
        if (child.observationError)
          throw new Error(
            `Managed worker activity is unavailable for ` +
              `${group.owner}/${group.id}/${child.childId}: ${child.observationError}`,
          );
        if (
          idlePeers &&
          !active(child) &&
          child.reaped !== true &&
          (await this.processGone(child))
        ) {
          idlePeers.add(child.childId);
          continue;
        }
        if (child.reaped !== true || active(child)) return inUse();
      }
    return undefined;
  }
  private worktreeHead(path: string): string | null {
    let stat;
    try {
      stat = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path)
      throw new Error("Worktree path identity changed during activity observation");
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ) as NodeJS.ProcessEnv;
    const result = spawnSync("git", ["-C", path, "rev-parse", "--verify", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 4096,
      env,
    });
    if (result.error || result.status !== 0)
      throw new Error(`Worktree HEAD is unavailable for ${path}`);
    const head = result.stdout.trim().toLowerCase();
    if (!/^[a-f0-9]{40,64}$/.test(head)) throw new Error(`Worktree HEAD is invalid for ${path}`);
    return head;
  }
  worktreeTargets(all: Group[]) {
    const latest = new Map<
      string,
      { ownerSessionId: string; taskId: string; childId: string; reaped: boolean; attempt: number }
    >();
    for (const g of all)
      for (const c of g.children) {
        const key = `${g.owner}\0${c.taskId}`,
          prior = latest.get(key);
        if (!prior || prior.attempt < (c.attempt ?? 1))
          latest.set(key, {
            ownerSessionId: g.owner,
            taskId: c.taskId,
            childId: c.childId,
            reaped: c.reaped === true && !active(c),
            attempt: c.attempt ?? 1,
          });
      }
    return [...latest.values()];
  }
  hasOwnedGroups(owner: string): boolean {
    return (
      [...this.groups.values()].some((g) => g.owner === owner) ||
      [...this.retainedGroups.values()].some((group) => group.owner === owner)
    );
  }
  async completionInventory(owner: string) {
    if (!this.lifecycleContext(owner)) throw new Error("Subagent inventory session changed");
    if (this.inventoryErrors.length) throw new Error("Subagent inventory is unverifiable");
    this.loadRetainedGroups(owner);
    await Promise.all(
      [...this.groups.values()]
        .filter((group) => group.owner === owner)
        .map((group) =>
          this.refreshGroup(group, async () => {
            for (const child of group.children)
              if (!child.reaped && !this.childLaunches.has(child))
                await this.observe(group, child, true);
            this.save(group);
          }),
        ),
    );
    const descendants = await this.observeDescendants(owner);
    return {
      groups: [...this.groups.values()]
        .filter((group) => group.owner === owner)
        .map((group) => this.publicGroup(group)),
      descendants: descendants.map((group) => this.publicGroup(group)),
    };
  }
  private requireForceReapAdmission(g: Group): void {
    const result = lifecycleControlTransition(
      {},
      {
        type: "forceReapAdmission",
        force: true,
        active: g.children.some(active),
      },
    );
    if (result.decision !== "forceReapAllowed")
      throw new Error("Force reap requires every target worker to be stopped first");
  }
  /** A second reap of the same group joins the one in flight. */
  private reapGroup(
    g: Group,
    owner: string,
    descendants: Group[],
    params: any,
    inventory?: GroupInventory,
  ): Promise<void> {
    const running = this.groupReaps.get(g.id);
    if (running) return running;
    const flight = this.afterReaps(g, g.children, "Starting the reap")
      .then(() => this.reapGroupOnce(g, owner, descendants, params, inventory))
      .finally(() => {
        if (this.groupReaps.get(g.id) === flight) this.groupReaps.delete(g.id);
      });
    this.groupReaps.set(g.id, flight);
    return flight;
  }
  /** Waits, up to a deadline, for reaps of this group or its workers that are in flight. */
  private async afterReaps(g: Group, targets: Child[], what: string, group = true) {
    const flights = [
      group ? this.groupReaps.get(g.id) : undefined,
      ...targets.map((target) => this.childReaps.get(target.childId)),
    ].filter((flight): flight is Promise<void> => flight !== undefined);
    if (!flights.length) return;
    await withDeadline(Promise.allSettled(flights), this.reapJoinMs, {
      what: `${what} behind the reap of ${g.id}`,
      action: "The reap goes on in the background. Check the group with subagent operation=status.",
    });
  }
  /** Waits, up to a deadline, for cancels of these workers that are in flight. */
  private async afterCancels(targets: Child[], what: string): Promise<void> {
    const flights = targets
      .map((target) => this.cancellingChildren.get(target.childId))
      .filter((flight): flight is Promise<number> => flight !== undefined);
    if (!flights.length) return;
    await withDeadline(Promise.allSettled(flights), this.reapJoinMs, {
      what: `${what} behind a cancel`,
      action:
        "The cancel goes on in the background. Check the worker with subagent operation=status.",
    });
  }
  private async reapGroupOnce(
    g: Group,
    owner: string,
    descendants: Group[],
    params: any,
    inventory?: GroupInventory,
  ): Promise<void> {
    inventory ??= this.refreshGroupIndex();
    let ownsReapFlight = false;
    if (params.force === true && g.children.some(active)) await this.cancelGroup(g);
    if (params.force === true) this.requireForceReapAdmission(g);
    try {
      const observed = g.children.map((child) => ({
        child,
        childId: child.childId,
        taskId: child.taskId,
        attempt: child.attempt,
        state: child.state,
        sequence: child.runSequence,
        session: child.workerSessionId,
      }));
      const coordinator =
        g.children.length === 1 &&
        this.goalDone(g, g.children[0]) &&
        this.finishedRun(g.children[0])
          ? g.children[0]
          : undefined;
      const finishedOwner =
        coordinator?.workerSessionId !== undefined &&
        (await this.finishedGoalOwner(coordinator.workerSessionId));
      // Taskwarrior reads run subprocesses. Only their unchanged child snapshot enters the queue.
      const finishedGoals = new Set(
        finishedOwner ? g.children.filter((child) => this.goalDone(g, child)) : [],
      );
      let allowFinishedWaiters = false;
      await this.serial(async () => {
        if (
          finishedOwner &&
          (g.children.length !== observed.length ||
            observed.some((saved, i) => {
              const child = g.children[i];
              return (
                child !== saved.child ||
                child.childId !== saved.childId ||
                child.taskId !== saved.taskId ||
                child.attempt !== saved.attempt ||
                child.state !== saved.state ||
                child.runSequence !== saved.sequence ||
                child.workerSessionId !== saved.session
              );
            }))
        )
          throw new Error("Worker changed during Goal reap admission. Retry the reap");
        const admissionState = {
          kind: "group" as const,
          reaping:
            g.reaping === true ||
            g.children.some((child) => this.reapingChildren.has(child.childId)),
        };
        const initialAdmission = lifecycleStep(admissionState, {
          type: "admitReap",
          children: [],
          allowFinishedWaiters: false,
          descendantBlockers: [],
        });
        if (!initialAdmission.accepted) throw new Error("Group reap is already in progress");
        allowFinishedWaiters =
          finishedOwner &&
          g.children.length === 1 &&
          g.children[0] === coordinator &&
          finishedGoals.has(coordinator!) &&
          this.finishedRun(coordinator!);

        const childFacts = g.children.map((c) => ({
          status: c.state,
          finishedGoal:
            c.state === "waiting" &&
            allowFinishedWaiters &&
            finishedGoals.has(c) &&
            this.finishedRun(c),
        }));
        const childAdmission = lifecycleStep(admissionState, {
          type: "admitReap",
          children: childFacts,
          allowFinishedWaiters,
          descendantBlockers: [],
        });
        if (!childAdmission.accepted) {
          if (childAdmission.reason === "busy")
            throw new Error("Group is busy. reap never cancels active or waiting work");
          throw new Error("Pending group work must finish or be explicitly cancelled before reap");
        }
        this.discoverNewGroups(inventory!);
        const nestedIds = new Set(
          this.descendantGroups(owner, [g], undefined, false, false).map((group) => group.id),
        );
        const blockers = descendants
          .filter((group) => nestedIds.has(group.id))
          .flatMap((group) =>
            group.children
              .filter(
                (child) =>
                  lifecycleDecision({
                    type: "reapChildAdmission",
                    status: child.state,
                    allowFinishedWaiter: this.idleFinishedWaiter(child, allowFinishedWaiters),
                  }) !== true,
              )
              .map((child) => `${group.id}/${child.childId} ${child.state}`),
          );
        const admission = lifecycleStep(admissionState, {
          type: "admitReap",
          children: childFacts,
          allowFinishedWaiters,
          descendantBlockers: blockers,
        });
        if (!admission.accepted) {
          if (admission.reason === "busy")
            throw new Error("Group is busy. reap never cancels active or waiting work");
          if (admission.reason === "pending")
            throw new Error(
              "Pending group work must finish or be explicitly cancelled before reap",
            );
          if (admission.reason === "descendants")
            throw new Error(
              `Active descendants block ancestor reap: ${blockers.slice(0, 32).join(", ")}`,
            );
          throw new Error("Invalid group reap transition");
        }
        if (admission.state.kind !== "group") throw new Error("Invalid group reap state");
        g.reaping = admission.state.reaping;
        ownsReapFlight = true;
        for (const c of g.children)
          if (
            !c.reaped &&
            c.spec.verification?.length &&
            (c.verification as any)?.status !== "passed"
          ) {
            c.verification = { status: "checking", runs: [] };
            c.acceptedDelivery = false;
          }
        this.save(g);
      }, "Starting the reap");
      // Do not keep the manager's mutation queue held while the child runs its
      // potentially long verification/cleanup flight. Status and cancellation
      // can proceed; g.reaping prevents prompts, launches and duplicate reap.
      this.discoverNewGroups(inventory);
      const nestedIds = new Set(
        this.descendantGroups(owner, [g], undefined, false, false).map((group) => group.id),
      );
      // Stopped/reaped intermediate parents no longer run a scheduler. Recover
      // only their proven descendants, deepest first; live parents perform
      // their own recursive cleanup through prepare_reap instead.
      await this.reapStoppedDescendants(
        descendants.filter((group) => nestedIds.has(group.id)),
        {
          ...(params.force === true ? { force: true, reason: params.reason } : {}),
          ...(allowFinishedWaiters ? { allowFinishedWaiters: true } : {}),
          ...(params.automaticReap === true ? { automatic: true } : {}),
        },
        inventory,
      );
      for (const c of g.children)
        await this.reapChild(
          g,
          c,
          {
            ...(params.force === true ? { force: true, reason: params.reason } : {}),
            ...(params.cleanup_worktree === true ? { cleanupWorktree: true } : {}),
            ...(params.automaticReap === true ? { automatic: true } : {}),
            ...(params.confirmAdoptedCleanup
              ? { confirmAdoptedCleanup: params.confirmAdoptedCleanup }
              : {}),
            ...(allowFinishedWaiters ? { allowFinishedWaiters: true } : {}),
          },
          inventory,
        );
      await this.serial(async () => {
        for (const child of g.children)
          if (child.reaped && (child.verification as any)?.status === "checking")
            this.invalidateVerification(
              child,
              "interrupted",
              "Worker reaped before verification completed. Retained evidence is historical",
            );
        this.finishGroupReap(g);
        this.save(g);
      });
      ownsReapFlight = false;
    } catch (error) {
      if (ownsReapFlight) {
        await this.serial(async () => {
          this.finishGroupReap(g);
          this.save(g);
        });
        if (params.automaticReap !== true) {
          // Preserve the reap failure. A slow or failed refresh must not hide it.
          await settlesWithin(this.refresh(owner, g), BOUNDED_REFRESH_MS).catch(() => undefined);
        }
      }
      throw error;
    }
  }
  async operation(params: any, owner: string, signal?: AbortSignal): Promise<any | undefined> {
    if (params.operation !== "reap") return this.runOperation(params, owner, signal);
    // The reply budget includes observation, refresh and queue admission, not only cleanup.
    // Track preflight too, so shutdown keeps the owner lease until background cleanup settles.
    const flight = Promise.resolve().then(() => this.runOperation(params, owner, signal));
    this.lifecycleFlight({ type: "beginReap", flight });
    const end = () => this.lifecycleFlight({ type: "endReap", flight });
    void flight.then(end, end);
    const settled = flight.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const group = () =>
      [...this.groups.values()]
        .filter((g) => g.owner === owner)
        .find((g) =>
          params.job_id
            ? g.id === params.job_id
            : g.children.some((c) => c.childId === params.child_id || c.taskId === params.task_id),
        );
    const jobId = () => group()?.id ?? params.job_id ?? params.task_id ?? params.child_id;
    const report = () => {
      void flight
        .then(
          (result) => result?.content?.[0]?.text ?? `Reap finished for ${jobId()}.`,
          (error) =>
            `Reap was refused for ${jobId()}. ${error instanceof Error ? error.message : error}`,
        )
        .then((message) => {
          const notice = cleanupReapNotice(jobId(), group()?.children[0]?.childId, message);
          if (this.notify?.(notice) !== true) this.reportTerminalFailure?.(message);
        })
        .catch((error) => this.reportBackgroundFailure("Reporting the reap result", error));
    };
    try {
      const done = await settlesWithin(
        settled,
        this.reapWaitMs,
        signal,
        "Stopped waiting for the reap. It continues in the background and finishes or " +
          "refuses on its own",
      );
      if (done) {
        const result = await settled;
        if ("error" in result) throw result.error;
        return result.value;
      }
    } catch (error) {
      if (signal?.aborted) report();
      throw error;
    }
    report();
    const current = group();
    return response(`Reap is still running for ${jobId()}. A notice follows when it ends.`, {
      operation: "reap",
      job_id: jobId(),
      reap_running: true,
      ...(current ? { group: this.publicGroup(current) } : {}),
    });
  }
  private async runOperation(
    params: any,
    owner: string,
    signal?: AbortSignal,
  ): Promise<any | undefined> {
    const op = params.operation;
    if (!op) return;
    if (params.force !== undefined && (op !== "reap" || typeof params.force !== "boolean"))
      throw new Error("force is a boolean option supported only for reap");
    if (
      op === "reap" &&
      params.force === true &&
      (typeof params.reason !== "string" ||
        !params.reason.trim() ||
        Buffer.byteLength(params.reason) > 1000)
    )
      throw new Error("Forced reap requires a non-empty reason (max 1000 bytes)");
    if (op === "reap" && params.reason !== undefined && params.force !== true)
      throw new Error("reap reason requires force:true");
    if (
      params.cleanup_worktree !== undefined &&
      (op !== "reap" || typeof params.cleanup_worktree !== "boolean")
    )
      throw new Error("cleanup_worktree is a boolean reap-only option");
    if (!this.lifecycleContext())
      throw new Error("Native TUI controller is closing or cleanup reserved");
    if (op === "list" || op === "tasks") this.loadRetainedGroups(owner);
    else this.loadRetainedTarget(owner, params);
    this.resolveReapingCompletions(owner);
    let ownedGroups = [...this.groups.values()].filter((g) => g.owner === owner);
    const directGroup = ownedGroups.find((g) =>
      params.job_id
        ? g.id === params.job_id
        : g.children.some((c) => c.childId === params.child_id || c.taskId === params.task_id),
    );
    const directTarget = directGroup !== undefined;
    if (op === "reap" && params.force === true && directGroup?.children.some(active))
      await this.cancelGroup(directGroup);
    if (op === "reap" && params.force === true && directGroup)
      this.requireForceReapAdmission(directGroup);
    const inventory = op === "reap" ? this.refreshGroupIndex() : undefined;
    const descendantRead =
      ["list", "tasks"].includes(op) ||
      (["cancel", "reap"].includes(op) && !directTarget) ||
      (!directTarget && ["status", "output", "result", "prompt"].includes(op));
    if (descendantRead && op !== "list" && op !== "tasks") {
      this.loadRetainedGroups(owner);
      ownedGroups = [...this.groups.values()].filter((g) => g.owner === owner);
    }
    let staleDescendants = false;
    // Direct reap uses saved ancestry for admission and stopped-owner cleanup. The target's
    // prepare_reap and worktree activity checks still guard its own cleanup.
    let descendants: Group[] =
      op === "reap" && directGroup
        ? this.descendantGroups(owner, [directGroup], undefined, false, false, inventory)
        : [];
    if (descendantRead && (READ_OPS.has(op) || op === "prompt")) {
      // Reads answer from the saved descendant state when observing every descendant worker
      // is slow. One slow worker must not hold the whole view (#896).
      const flight = this.observedDescendants(owner);
      if (
        await settlesWithin(flight, READ_REFRESH_MS, signal, `${op} cancelled. Nothing was changed`)
      )
        descendants = await flight;
      else {
        descendants = this.descendantGroups(owner, undefined, undefined, false, true);
        staleDescendants = true;
      }
    } else if (descendantRead) {
      let targets: Group[] | undefined;
      if (op === "reap") {
        const target = this.descendantGroups(
          owner,
          undefined,
          undefined,
          false,
          false,
          inventory,
        ).find((group) =>
          params.job_id
            ? group.id === params.job_id
            : group.children.some(
                (child) => child.childId === params.child_id || child.taskId === params.task_id,
              ),
        );
        targets = target
          ? [
              target,
              ...this.descendantGroups(target.owner, [target], undefined, false, false, inventory),
            ]
          : [];
      }
      descendants = await withDeadline(
        this.observeDescendants(owner, true, targets, inventory),
        DESCENDANT_OBSERVE_MS,
        {
          what: "Observing descendant workers",
          action: "A descendant worker is not answering. Check it with subagent operation=status.",
          signal,
          cancelled: `${op} cancelled. Nothing was changed`,
        },
      );
    }
    if (directTarget) {
      this.loadRetainedTarget(owner, params);
      ownedGroups = [...this.groups.values()].filter((group) => group.owner === owner);
    }
    let descendant = descendants.find((g) =>
      params.job_id
        ? g.id === params.job_id
        : g.children.some((c) => c.childId === params.child_id || c.taskId === params.task_id),
    );
    if (descendant) {
      if (op === "idle_decision")
        throw new Error(
          "Idle decisions cannot target descendant workers. Ask the owning parent agent",
        );
      if (
        (params.child_id && !descendant.children.some((c) => c.childId === params.child_id)) ||
        (params.task_id && !descendant.children.some((c) => c.taskId === params.task_id))
      )
        throw new Error("Descendant target identity mismatch");
      if (op === "prompt") return await this.promptDescendant(descendant, params, signal);
      if (op === "cancel") {
        if (params.task_id !== undefined)
          throw new Error("Descendant cancellation requires an exact child_id");
        await this.boundedRefresh(owner, "Refreshing workers before the descendant cancel");
        let target = descendant.children.find(
          (c) => c.childId === params.child_id || c.taskId === params.task_id,
        );
        if (!target)
          throw new Error("Descendant cancellation requires an exact child_id or task_id");
        if (target.state === "pending") {
          const finishedOwner = await this.finishedCoordinatorOwner(descendant.owner);
          const stoppedOwner = !finishedOwner && (await this.stoppedGoalOwner(descendant.owner));
          const expected = {
            childId: target.childId,
            taskId: target.taskId,
            attempt: target.attempt ?? 1,
          };
          descendant = this.readGroupFromDisk(descendant.id);
          const latest = descendant.children.find((child) => child.childId === expected.childId);
          if (
            descendant.owner === owner ||
            !latest ||
            latest.taskId !== expected.taskId ||
            (latest.attempt ?? 1) !== expected.attempt
          )
            throw new Error("Pending descendant identity changed before cancellation");
          target = latest;
          const manifest = this.manifest(target);
          let directoryAllocated = false;
          if (existsSync(target.directory)) {
            const directory = lstatSync(target.directory);
            directoryAllocated =
              !directory.isDirectory() ||
              directory.isSymbolicLink() ||
              readdirSync(target.directory).length > 0;
          }
          const launch = target.launch;
          const launchAmbiguous =
            launch !== undefined &&
            !(launch.rec === "failed" && launch.started === false && launch.noEffect === false);
          const pendingCancel = lifecycleControlTransition(
            lifecycleControlState(target, descendant),
            {
              type: "cancelPendingDescendant",
              exactGroup: descendant.id === params.job_id || params.job_id === undefined,
              exactChild:
                target.childId === params.child_id && (target.attempt ?? 1) === expected.attempt,
              ownerCannotSchedule: finishedOwner || stoppedOwner,
              pending: target.state === "pending",
              allocated: target.started || directoryAllocated,
              hasManifest: !!manifest,
              launchAmbiguous,
              reaped: target.reaped === true,
            },
          );
          if (!pendingCancel.accepted || pendingCancel.decision !== "cancelPending")
            throw new Error(
              "Only an exact unallocated Pending descendant can be cancelled by its root",
            );
          applyLifecycleControl(pendingCancel, target, descendant);
          const discarded =
            (target.heldPrompts?.length ?? 0) + (target.promptsAfterStart?.length ?? 0);
          delete target.heldPrompts;
          delete target.promptsAfterStart;
          delete target.error;
          this.save(descendant);
          return response(
            `Pending descendant cancellation accepted. Discarded ${discarded} unsent prompts.`,
            {
              operation: op,
              job_id: descendant.id,
              child_id: target.childId,
              attempt: target.attempt ?? 1,
              descendant: true,
              worker_allocated: false,
              prompts_discarded: discarded,
              child_status: target.state,
            },
          );
        }
        await this.observe(descendant, target, true);
        const idle = !target.needsAttention && this.finishedRun(target);
        const manifest = this.manifest(target);
        if (!manifest) throw new Error("Descendant worker identity is unavailable");
        try {
          if (!idle) await this.abortDescendant(manifest);
          const stopped = await this.cancelIdleDescendant(manifest, !idle);
          if (!stopped.ok) {
            const error = Object.assign(
              new Error(stopped.message || "Idle descendant cancellation was not confirmed"),
              { code: stopped.code },
            );
            throw error;
          }
          if ((stopped.data as any)?.parentCancelledIdle !== true)
            throw new Error("Idle descendant cancellation was not durably recorded");
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const timedOut =
            (error as NodeJS.ErrnoException)?.code === "ETIMEDOUT" ||
            /timed? ?out|timeout|did not answer|without receipt/i.test(message);
          if (timedOut) {
            try {
              await this.tmux.forceStopUnresponsive(manifest);
            } catch (stopError) {
              throw new Error(
                `Descendant cancellation failed for owner ${descendant.owner}, ` +
                  `child ${target.childId}: ${String(stopError)}`,
                { cause: stopError },
              );
            }
            // The worker's exact stop proof lets its owner observe cancellation. Root never
            // borrows the owner's scheduler lease or writes its group.
            return response(
              `Stopped unresponsive descendant ${target.childId} owned by ${descendant.owner}.`,
              {
                operation: op,
                job_id: descendant.id,
                child_id: target.childId,
                owner: descendant.owner,
                descendant: true,
                force_stopped: true,
              },
            );
          }
          throw new Error(
            `Descendant cancellation failed for owner ${descendant.owner}, ` +
              `child ${target.childId}: ${String(error)}`,
            { cause: error },
          );
        }
        const discarded = this.discardPromptsAfterStart(target);
        await this.observeDescendants(owner);
        const noun = discarded === 1 ? "prompt" : "prompts";
        return response(
          `Descendant cancellation accepted. Discarded ${discarded} unsent ${noun}.`,
          {
            operation: op,
            job_id: descendant.id,
            child_id: target.childId,
            descendant: true,
            prompts_discarded: discarded,
          },
        );
      }
      if (op === "reap") {
        const nestedIds = new Set(
          this.descendantGroups(
            descendant.owner,
            [descendant],
            undefined,
            false,
            false,
            inventory,
          ).map((group) => group.id),
        );
        const nested = descendants.filter((group) => nestedIds.has(group.id));
        const blockers = [descendant, ...nested].flatMap((group) =>
          group.children.filter(active).map((c) => `${group.id}/${c.childId} ${c.state}`),
        );
        if (blockers.length)
          throw new Error(
            `Active descendants block ancestor reap: ${blockers.slice(0, 32).join(", ")}`,
          );
        for (const child of descendant.children) if (child.report) readPrivateJson(child.report);
        const reaped = await this.reapStoppedDescendants(
          [descendant, ...nested],
          {
            ...(params.force === true ? { force: true, reason: params.reason } : {}),
            ...(params.cleanup_worktree === true ? { cleanupWorktreeGroupId: descendant.id } : {}),
            requireAll: true,
          },
          inventory,
        );
        if (!reaped)
          throw new Error(`Descendant owner is live. Ask its parent to reap ${descendant.id}`);
      }
      if (op === "idle_decision")
        throw new Error(
          "Idle decisions cannot target descendant workers. Ask the owning parent agent",
        );
      const c =
        descendant.children.find(
          (c) => c.childId === params.child_id || c.taskId === params.task_id,
        ) ?? descendant.children[(params.child ?? 1) - 1];
      if (op === "result") {
        if (!c || active(c) || !c.report)
          return response("Descendant result not ready.", {
            operation: op,
            job_id: descendant.id,
            failed: c?.state === "failed" || (!!c && verificationFailedForDelivery(c)),
          });
        const raw = await this.readRetainedResult(owner, () => readPrivateJson(c.report!));
        const bytes = Buffer.from(reportText(c, raw));
        const offset = params.offset ?? 0,
          limit = params.limit ?? 48 * 1024;
        let manifest: TuiWorkerManifest | undefined;
        try {
          manifest = this.manifest(c);
        } catch {
          this.invalidateVerification(c, "unavailable", "Descendant worker manifest unavailable");
        }
        this.currentVerification(c, manifest);
        return response(bytes.subarray(offset, offset + limit).toString("utf8"), {
          operation: op,
          job_id: descendant.id,
          child_id: c.childId,
          verification: c.verification ?? {
            status: c.spec.verification?.length ? "unavailable" : "not-configured",
          },
          historical_verification: c.historicalVerification,
          accepted_delivery: c.acceptedDelivery === true,
          failed: c.state === "failed" || verificationFailedForDelivery(c),
          descendant: true,
          artifact: c.report,
          offset,
          next_offset: Math.min(bytes.length, offset + limit),
          complete: offset + limit >= bytes.length,
        });
      }
      return response(this.text(descendant, op === "output"), {
        operation: op,
        job_id: descendant.id,
        descendant: true,
        group: this.publicGroup(descendant),
      });
    }
    let selected: Group | undefined;
    let child: Child | undefined;
    if (params.child_id || params.task_id) {
      const found = this.byChild(owner, params.child_id ?? params.task_id);
      selected = found?.group;
      child = found?.child;
    } else if (params.job_id) selected = this.owned(owner, params.job_id);
    if (selected && params.job_id && selected.id !== params.job_id)
      throw new Error("Child does not belong to the requested group");
    const globalOp = ["list", "tasks", "wait_any", "wait_all"].includes(op);
    if (!selected && (!globalOp || !ownedGroups.length)) {
      const knownOwner = params.job_id ? this.groupIndex.get(params.job_id) : undefined;
      const target = params.child_id ?? params.task_id;
      const foreignChild =
        target &&
        [...this.groups.values(), ...this.retainedGroups.values()].some(
          (group) =>
            group.owner !== owner &&
            group.children.some((child) => child.childId === target || child.taskId === target),
        );
      if ((knownOwner !== undefined && knownOwner !== owner) || foreignChild)
        throw new Error("Subagent belongs to a different Pi session");
      if (op === "recover_initial")
        throw new Error(
          "Initial dispatch recovery target is unavailable or not owned by this session",
        );
      return;
    }
    let retainedResult = false;
    let checkpoint = false;
    let stale = staleDescendants;
    // Selected result reads observe only their selected child, outside the
    // global refresh queue. An unrelated slow worker must not delay a result.
    if (op === "result" && selected) {
      child ??= selected.children[(params.child ?? 1) - 1];
      if (!child) return response("Unknown child result.", { operation: op, job_id: selected.id });
      this.invalidateVerification(
        child,
        child.reaped ? "interrupted" : "unavailable",
        "Fresh result verification observation required. Cached evidence is historical",
      );
      if (signal?.aborted) throw new Error("Result observation cancelled");
      // Observe a bounded selected-child status without mutating shared state
      // or waiting for the manager refresh queue. Never return an old report
      // while the worker reports an active turn.
      if (!child.reaped) {
        let manifest: TuiWorkerManifest | undefined;
        try {
          manifest = this.manifest(child);
        } catch {
          this.invalidateVerification(child, "unavailable", "Result worker manifest unavailable");
        }
        let status;
        if (manifest) {
          try {
            status = await callTuiWorker(
              manifest,
              { operation: "status" },
              { timeoutMs: 1000, signal },
            );
          } catch (error) {
            if (signal?.aborted) throw error;
          }
        }
        if (signal?.aborted) throw new Error("Result observation cancelled");
        if (!status?.ok || isRetainedWorkerStatus(status)) {
          if (!child.report)
            return response("Worker status unavailable. No retained result.", {
              operation: op,
              job_id: selected.id,
              unavailable: true,
              failed: child.state === "failed" || verificationFailedForDelivery(child),
            });
          retainedResult = true;
        } else {
          const snapshot = status.data as any;
          if (snapshot.active) this.notifyActivity(selected, child, snapshot.sequence);
          if (snapshot.active || !snapshot.lastReport)
            return response("Result not ready. Use wait.", {
              operation: op,
              job_id: selected.id,
              failed: child.state === "failed" || verificationFailedForDelivery(child),
            });
          // A finished run whose background jobs still run left a checkpoint report.
          checkpoint =
            snapshot.waitingOnJobs === true ||
            (Number.isSafeInteger(snapshot.activeJobs) && snapshot.activeJobs > 0);
          const reportPath = snapshot.lastReport;
          const artifactPath = (path: unknown, kind: string): path is string =>
            typeof path === "string" &&
            resolve(path).startsWith(`${resolve(child!.directory)}/`) &&
            new RegExp(`^${kind}-[0-9]+-[a-f0-9]{16}\\.json$`).test(
              resolve(path).slice(resolve(child!.directory).length + 1),
            );
          if (!artifactPath(reportPath, "report"))
            return response("Worker returned an invalid report. Retained result not substituted.", {
              operation: op,
              job_id: selected.id,
              unavailable: true,
            });
          // Work on a private snapshot: concurrent scheduler observations retain
          // ownership of manager state and event cursors.
          child = {
            ...child,
            report: reportPath,
            error: undefined,
            lastOutcome: undefined,
            reportOutcome: undefined,
            acceptedDelivery: snapshot.accepted_delivery === true,
            runSequence: snapshot.sequence,
          };
          const artifacts = await this.readRetainedResult(owner, () => ({
            report: readPrivateJson(reportPath),
            ...(artifactPath(snapshot.lastOutcome, "outcome")
              ? { lastOutcome: readPrivateJson(snapshot.lastOutcome) }
              : {}),
            ...(artifactPath(snapshot.reportOutcome, "outcome")
              ? { reportOutcome: readPrivateJson(snapshot.reportOutcome) }
              : {}),
          }));
          if (artifacts.lastOutcome)
            child.lastOutcome = taskOutcome(artifacts.lastOutcome, child.spec.acceptance ?? []);
          if (artifacts.reportOutcome)
            child.reportOutcome = taskOutcome(artifacts.reportOutcome, child.spec.acceptance ?? []);
          child.terminalOutcomeArtifact =
            child.reportOutcome || child.lastOutcome
              ? (snapshot.reportOutcome ?? snapshot.lastOutcome)
              : undefined;
          const artifact = artifacts.report as any;
          child.error =
            typeof artifact.error === "string"
              ? artifact.error.slice(0, 2000)
              : artifact.wakeStopReason === "error" || artifact.wakeStopReason === "aborted"
                ? `Notification wake ended with ${artifact.wakeStopReason}`
                : artifact.assistant?.stopReason === "toolUse" && snapshot.readyForPrompts === false
                  ? "Worker command authority unavailable"
                  : settledReportError(artifact);
          child.state = checkpoint
            ? "waiting"
            : child.error
              ? "failed"
              : artifact.assistant?.stopReason === "aborted"
                ? "cancelled"
                : unfinishedAssignment(child) ||
                    (child.spec.verification?.length &&
                      snapshot.verification?.status === "checking") ||
                    (artifact.assistant?.stopReason === "toolUse" && !child.lastOutcome)
                  ? "waiting"
                  : "completed";
          this.observeVerification(selected, child, manifest!, snapshot);
          this.currentVerification(child, manifest);
        }
      }
    } else if (op === "cancel" || (op === "reap" && params.force === true)) {
      // User stop and explicit force-reap must not wait behind refresh observation.
      stale = true;
    } else {
      // No operation waits behind other workers' refresh for long (#896). Reads answer at once
      // from the last known state, the rest after a bounded wait. The refresh goes on.
      const settled = await settlesWithin(
        this.refresh(owner, op === "reap" || op === "promote" ? directGroup : undefined),
        READ_OPS.has(op) ? READ_REFRESH_MS : BOUNDED_REFRESH_MS,
        signal,
        `${op} cancelled. Nothing was changed`,
      );
      stale ||= !settled;
    }
    if (op === "list" || op === "tasks")
      return withStaleNote(
        response(
          [
            ...ownedGroups.slice(-(params.limit ?? 20)).map((g) => this.text(g)),
            ...descendants
              .filter((g) => g.children.some((c) => !c.reaped))
              .map((g) => `Descendant: ${this.text(g)}`),
          ].join("\n\n"),
          {
            operation: op,
            groups: ownedGroups.map((g) => this.publicGroup(g)),
            descendants: descendants.map((g) => this.publicGroup(g)),
            ...(op === "tasks" ? { tasks: this.taskList(owner) } : {}),
          },
        ),
        stale,
      );
    if (op === "wait_any" || op === "wait_all") {
      const waited = await waitForGroupSnapshot(
        async () => {
          await settlesWithin(this.refresh(owner), BOUNDED_REFRESH_MS, signal);
          return ownedGroups.map((g) => this.publicGroup(g));
        },
        op,
        params.wait_ms ?? 1000,
        signal,
      );
      return response(
        waited.groups.map((g) => `${g.job_id} ${g.status}`).join("\n") || "No running TUI groups",
        { operation: op, ...waited },
      );
    }
    // Refresh can evict an already reaped target. Reattach its canonical record before retrying
    // cleanup, so activity inspection and the reap mutate the same group (#699).
    if (op === "reap" && selected) selected = this.loadRetainedGroup(selected.id) ?? selected;
    const g = selected!;
    const controlTargets =
      !child || ["promote", "reap"].includes(op) || (op === "cancel" && !params.child_id)
        ? g.children
        : [child];
    // An operation on workers that are being reaped or cancelled waits its turn. A reap joins
    // the one in flight.
    if (!["status", "output", "result", "cancel", "reap"].includes(op)) {
      await this.afterReaps(g, controlTargets, `The ${op}`);
      await this.afterCancels(controlTargets, `The ${op}`);
    }
    const stopped = (targets: Child[]) => targets.find((t) => this.observationSuperseded(g, t));
    const stoppedTarget =
      op === "promote"
        ? stopped(g.children)
        : child && ["verify", "idle_decision"].includes(op)
          ? stopped([child])
          : undefined;
    if (stoppedTarget)
      throw new Error(
        `Worker ${stoppedTarget.childId} was cancelled or stopped. Nothing was sent.`,
      );
    if (op === "verify") {
      const targets = child
        ? [child]
        : g.children.filter((target) => target.spec.verification?.length);
      const results = [];
      for (const target of targets) {
        const manifest = this.manifest(target);
        if (!manifest || target.reaped)
          throw new Error(`Verification unavailable for closed worker ${target.childId}`);
        const requestId =
          `parent-verify:${manifest.workerEpoch}:` + `${randomBytes(12).toString("hex")}`;
        const checked = await awaitTuiWorkerVerification(
          manifest,
          requestId,
          verificationBudget(manifest),
          signal,
        );
        if (!checked.response.ok)
          throw new Error(
            `Worker verification failed: ${checked.response.code}: ${checked.response.message}`,
          );
        const receiptVerification = (checked.response.data as any)?.verification;
        await this.observe(g, target);
        let currentManifest: TuiWorkerManifest | undefined;
        try {
          currentManifest = this.manifest(target);
        } catch {
          /* Fresh verification below fails closed without the current manifest. */
        }
        this.currentVerification(target, currentManifest);
        const verification = target.verification as any;
        if (!verification?.status)
          throw new Error("Fresh worker verification observation returned no structured status");
        results.push({
          child_id: target.childId,
          verification,
          receipt_verification: receiptVerification,
          accepted_delivery: target.acceptedDelivery === true,
          ...(checked.timedOut ? { timed_out: true } : {}),
        });
      }
      if (!results.length)
        throw new Error("No verification gates are configured for this worker group");
      const pending = results.some((result) => result.verification?.status === "checking");
      const timedOut = results.some((result) => result.timed_out === true);
      const failed = results.some(
        (result) => !["passed", "checking"].includes(result.verification?.status),
      );
      const rendered = response(
        results
          .map(
            (result) =>
              `${result.child_id}: ${result.verification?.status ?? "unavailable"}` +
              `${result.timed_out ? " (verification wait timed out)" : ""}`,
          )
          .join("\n"),
        { operation: op, job_id: g.id, results, pending, timed_out: timedOut, failed },
      );
      return { ...rendered, isError: failed || timedOut };
    }
    if (op === "recover_initial") {
      const target = child;
      if (!target) throw new Error("Initial dispatch recovery needs a worker");
      const manifest = this.manifest(target);
      if (!manifest) throw new Error(`Worker ${target.childId} has no manifest to recover from`);
      // A refresh may record the launch meanwhile. Reconciling from the old record would undo it
      // and let a second attempt start next to the running worker. A reap or session cleanup
      // that took its inventory must not see the launch record change under it.
      const oldLaunch = JSON.stringify(target.launch);
      const recheckIdentity = () => {
        if (
          !this.lifecycleContext(owner, signal) ||
          g.reaping ||
          target.reaped ||
          this.reapingChildren.has(target.childId) ||
          JSON.stringify(target.launch) !== oldLaunch
        )
          throw new Error(
            `Worker ${target.childId} is being reaped or its launch was recorded meanwhile. ` +
              "Inspect it again.",
          );
      };
      const process = await this.tmux.inspect(manifest);
      recheckIdentity();
      let dispatch: InitialDispatch | "undecided" = "undecided";
      let liveStatus: any;
      if (process.dead) {
        try {
          dispatch = readInitialDispatch(target.directory, target.childId, manifest.workerEpoch);
        } catch {
          dispatch = "undecided";
        }
      } else {
        const status = await callTuiWorker(manifest, { operation: "status" }, { timeoutMs: 2000 });
        recheckIdentity();
        if (validateLiveStatus(status, manifest)) {
          liveStatus = status.data;
          const receipt = await lookupTuiWorkerReceipt(manifest, `initial:${target.childId}`, {
            timeoutMs: 2000,
            signal,
          });
          recheckIdentity();
          const data = receipt.ok ? (receipt.data as any) : undefined;
          const initial = data?.receipt as TuiWorkerResponse | undefined;
          if (
            receipt.ok &&
            initial &&
            initial.protocol === 1 &&
            initial.requestId === `initial:${target.childId}` &&
            initial.workerEpoch === manifest.workerEpoch
          ) {
            if (initial.ok && initial.receipt === "accepted") dispatch = "dispatched";
            else if (
              !initial.ok &&
              initial.receipt === "failed" &&
              (initial.data as any)?.status === "not_dispatched"
            )
              dispatch = "notDispatched";
            else if (initial.ok && initial.receipt === "queued") dispatch = "queued";
          } else if (receipt.ok && data?.found === false) dispatch = "none";
        }
      }
      recheckIdentity();
      const recovery = nativeLaunchPolicy(
        {},
        {
          type: "authorize",
          action: "recoverInitial",
          facts: {
            currentAttempt: this.isCurrentTaskAttempt(owner, g, target),
            exactWorkerEpoch: manifest.workerEpoch === params.worker_epoch,
            undecidedLaunch:
              target.launch?.rec === "failed" && !target.launch.started && !target.launch.noEffect,
            dispatchDispatched: dispatch === "dispatched",
            dispatchNotDispatched: dispatch === "notDispatched",
            processDead: process.dead,
          },
        },
      );
      const reconciliation = recovery.decision;
      const canReconcile =
        reconciliation === "reconcileDispatched" || reconciliation === "reconcileNoEffect";
      if (params.action === "reconcile") {
        if (!canReconcile)
          throw new Error(
            "Initial prompt delivery remains uncertain. Inspect again after fresh worker " +
              "evidence. Do not retry or replace this attempt.",
          );
        recheckIdentity();
        const recovered = recoverLegacyLaunch(
          target.launch!,
          dispatch as InitialDispatch,
          process.dead,
          parentEpoch(),
        );
        if (
          (reconciliation === "reconcileDispatched" && !launchStarted(recovered)) ||
          (reconciliation === "reconcileNoEffect" &&
            (recovered.rec !== "failed" || !recovered.noEffect))
        )
          throw new Error("Initial launch reducer did not reconcile the observed receipt");
        setLaunchRecord(target, recovered);
        if (reconciliation === "reconcileNoEffect") {
          target.error = "The retained worker receipt proves its initial prompt was not dispatched";
          target.state = "failed";
        } else {
          target.error = undefined;
          target.state = process.dead ? "lost" : liveStatus?.active ? "running" : "waiting";
        }
        this.save(g);
      }
      return response(
        dispatch === "undecided" || dispatch === "queued"
          ? "Initial prompt delivery remains uncertain. The worker keeps its delivery fence. " +
              "Inspect again after it settles. Do not retry or replace this attempt."
          : dispatch === "notDispatched"
            ? process.dead
              ? "The exact worker receipt proves the initial prompt was not dispatched. " +
                "Reconciliation allows a new attempt to resume safely."
              : "The initial prompt was not dispatched, but the worker is still live. " +
                "Stop it safely before reconciling or resuming."
            : dispatch === "none"
              ? "No initial receipt is present. Absence alone does not clear the delivery fence."
              : "The exact worker receipt confirms the initial prompt was dispatched.",
        {
          operation: op,
          action: params.action,
          job_id: g.id,
          child_id: target.childId,
          attempt: target.attempt ?? 1,
          worker_epoch: manifest.workerEpoch,
          initial_dispatch: dispatch,
          process_dead: process.dead,
          reconciled: params.action === "reconcile" && canReconcile,
          no_effect: launchDidNothing(target.launch),
          safe_to_resume:
            process.dead && (launchStarted(target.launch) || launchDidNothing(target.launch)),
        },
      );
    }
    if (op === "amend_acceptance") {
      const target = child;
      if (!target) throw new Error("Acceptance amendment needs a worker");
      if (target.spec.assignedGoal)
        throw new Error("Managed Goal acceptance cannot be amended independently");
      const currentAcceptance = validateAcceptance(target.spec.acceptance);
      const revision = target.spec.acceptanceRevision ?? 1;
      if ((target.acceptanceAmendments?.length ?? 0) >= 1000)
        throw new Error("Acceptance amendment audit is full. Operator review is required");
      const criteria = validateAcceptance(params.acceptance);
      const pending = target.pendingAcceptanceAmendment;
      if (
        !criteria.length ||
        params.acceptance_revision !== revision ||
        criteria.some((criterion) => !currentAcceptance.includes(criterion)) ||
        (pending &&
          (pending.expectedRevision !== revision ||
            pending.attempt !== (target.attempt ?? 1) ||
            pending.workerEpoch !== params.worker_epoch ||
            JSON.stringify(pending.acceptance) !== JSON.stringify(criteria) ||
            pending.reason !== params.reason))
      )
        throw new Error(
          "Acceptance amendment requires the current revision and a non-empty subset of " +
            "assigned criteria. Reissue the exact pending amendment before changing it.",
        );
      if (
        typeof params.reason !== "string" ||
        !params.reason.trim() ||
        Buffer.byteLength(params.reason) > 1000
      )
        throw new Error("Acceptance amendment requires a reason of 1–1000 bytes");
      const m = this.manifest(target);
      if (!m) throw new Error(`Worker ${target.childId} has no manifest to amend`);
      const requestId = pending?.requestId ?? `acceptance-amend:${target.childId}:${revision + 1}`;
      const operation = {
        operation: "amend_acceptance" as const,
        expectedRevision: revision,
        revision: revision + 1,
        criteria,
        reason: params.reason,
      };
      // A second amendment from the same revision would overwrite this one. A reap or session
      // cleanup that took its inventory must not see acceptance change under it.
      const currentAmendment = () => {
        if (
          !this.lifecycleContext(owner, signal) ||
          g.reaping === true ||
          target.reaped === true ||
          this.reapingChildren.has(target.childId) ||
          (target.spec.acceptanceRevision ?? 1) !== revision
        )
          throw new Error(
            `Worker ${target.childId} is being reaped or was amended meanwhile. Inspect it again.`,
          );
      };
      const amendmentAudit = (at: string) => ({
        revision: revision + 1,
        previous: currentAcceptance,
        acceptance: criteria,
        reason: params.reason,
        at,
        workerEpoch: m.workerEpoch,
        attempt: target.attempt ?? 1,
        requestId,
      });
      const publishAmendment = (audit: ReturnType<typeof amendmentAudit>) => {
        target.spec.acceptance = criteria;
        target.spec.acceptanceRevision = revision + 1;
        delete target.pendingAcceptanceAmendment;
        target.acceptanceAmendments = [...(target.acceptanceAmendments ?? []), audit];
        this.save(g);
        return response("Acceptance criteria were amended for the exact worker attempt.", {
          operation: op,
          job_id: g.id,
          child_id: target.childId,
          attempt: target.attempt ?? 1,
          worker_epoch: m.workerEpoch,
          acceptance_revision: revision + 1,
          acceptance: criteria,
          acceptance_amendments: target.acceptanceAmendments,
          verification: target.verification,
          accepted_delivery: false,
        });
      };
      const process = await this.tmux.inspect(m);
      currentAmendment();
      if (process.dead) {
        if (!pending) throw new Error("Acceptance amendment requires the exact live worker");
        // Evidence of another worker run could clear the fence of an amendment that was applied.
        if (m.workerEpoch !== pending.workerEpoch)
          throw new Error("The retained worker is not the run the pending amendment was sent to");
        const retained = new TuiWorkerStore(target.directory).readState(false);
        const scope = retained.acceptanceScope;
        if (!scope || !Array.isArray(scope.audit))
          throw new Error(
            "Retained acceptance state is unavailable. Pending intent remains fenced",
          );
        const request = workerRequest(m, operation, requestId);
        const { token: _token, ...publicRequest } = request;
        const expectedDigest = createHash("sha256")
          .update(JSON.stringify(publicRequest))
          .digest("hex");
        const receipt = retained.receipts[`model:${requestId}`];
        const receiptEvidence = !receipt
          ? "absent"
          : receipt.digest !== expectedDigest
            ? "digest-mismatch"
            : receipt.response === undefined
              ? "intent"
              : receipt.response.ok === false &&
                  receipt.response.receipt === "failed" &&
                  receipt.response.code !== "ambiguous"
                ? "failed"
                : receipt.response.ok
                  ? "applied"
                  : "ambiguous";
        const reconciliation = reconcilePendingAcceptanceAmendment(
          pending,
          currentAcceptance,
          owner,
          {
            identityMatches: true,
            scopeRevision: scope.revision,
            scopeCriteria: scope.criteria,
            audit: scope.audit,
            receipt: receiptEvidence,
            receiptDigestMatches: !receipt || receipt.digest === expectedDigest,
          },
        );
        if (reconciliation.decision === "confirm-applied") {
          currentAmendment();
          return publishAmendment(amendmentAudit(reconciliation.audit.at));
        }
        if (reconciliation.decision === "abort-not-applied") {
          currentAmendment();
          delete target.pendingAcceptanceAmendment;
          this.save(g);
          throw new Error(
            "The pending acceptance amendment was not applied. Resume the retained session " +
              "before issuing a new amendment",
          );
        }
        throw new Error(
          "Retained acceptance state cannot resolve the pending amendment. " +
            reconciliation.reason,
        );
      }
      const capabilities = await callTuiWorker(
        m,
        { operation: "capabilities" },
        { timeoutMs: 2000, signal },
      );
      if (
        !capabilities.ok ||
        (capabilities.data as any)?.capabilities?.acceptanceScopeAmendment !== true
      )
        throw new Error(
          "Worker does not support safe acceptance amendments. No scope or outcome was changed",
        );
      currentAmendment();
      if (!target.pendingAcceptanceAmendment) {
        target.pendingAcceptanceAmendment = {
          expectedRevision: revision,
          revision: revision + 1,
          acceptance: criteria,
          reason: params.reason,
          at: new Date().toISOString(),
          workerEpoch: m.workerEpoch,
          attempt: target.attempt ?? 1,
          requestId,
        };
        if (target.report)
          target.historicalReports = [...(target.historicalReports ?? []), target.report];
        if (target.lastOutcome !== undefined || target.reportOutcome !== undefined)
          target.historicalOutcomes = [
            ...(target.historicalOutcomes ?? []),
            ...(target.lastOutcome !== undefined ? [target.lastOutcome] : []),
            ...(target.reportOutcome !== undefined ? [target.reportOutcome] : []),
          ].slice(-16);
        delete target.report;
        delete target.lastOutcome;
        delete target.reportOutcome;
        target.acceptedDelivery = false;
        this.invalidateVerification(
          target,
          "interrupted",
          "Acceptance amendment is pending. Old outcome and verification are stale",
        );
        this.save(g);
      }
      const amended = await callTuiWorker(
        m,
        {
          operation: "amend_acceptance",
          expectedRevision: revision,
          revision: revision + 1,
          criteria,
          reason: params.reason,
        },
        { requestId, timeoutMs: 5000, signal },
      );
      const confirmation = await callTuiWorker(m, { operation: "status" }, { timeoutMs: 2000 });
      currentAmendment();
      const snapshot = validateLiveStatus(confirmation, m);
      if (
        !snapshot ||
        snapshot.acceptanceRevision !== revision + 1 ||
        JSON.stringify(snapshot.acceptance) !== JSON.stringify(criteria)
      )
        throw new Error(
          amended.ok
            ? "Worker acceptance revision could not be confirmed"
            : `Acceptance amendment was not confirmed. ${amended.code}: ${amended.message}`,
        );
      currentAmendment();
      return publishAmendment(amendmentAudit(new Date().toISOString()));
    }
    if (op === "idle_decision") {
      // The worker answers only its own pending request ID, so no recheck is needed here.
      const m = this.manifest(child!);
      if (!m) throw new Error(`Worker ${child!.childId} has no manifest`);
      let result;
      try {
        result = await callTuiWorker(
          m,
          {
            operation: "idle_decision",
            decisionRequestId: params.request_id,
            choice: params.choice,
          },
          {
            requestId: `idle:${createHash("sha256")
              .update(String(params.request_id) + String(params.choice))
              .digest("hex")
              .slice(0, 48)}`,
          },
        );
      } catch {
        throw new Error(
          "Idle decision failed. The worker did not confirm it. " +
            "Repeat the same idle_decision call, which is safe to retry.",
        );
      }
      if (!result.ok) throw new Error(`Idle decision rejected: ${result.code}: ${result.message}`);
      return response(
        `Resolved idle decision ${params.request_id} for ${child!.childId}: ${params.choice}.`,
        { operation: op, child_id: child!.childId, request_id: params.request_id },
      );
    }
    if (op === "prompt" || op === "resume") {
      if (child?.spec.assignedGoal && op === "resume")
        throw new Error(
          "Resume the linked Goal with goal_manage scope:saved. " +
            "Ordinary prompt steering remains available while active",
        );
      const c = child!;
      const piAutoController =
        op === "prompt" &&
        g.launchMode === "pi-auto-controller" &&
        c.spec.assignedGoal?.backend === "pi-auto" &&
        this.disposition() === "full" &&
        this.piAutoControllerReady();
      if (
        !piAutoController &&
        (this.disposition() !== (g.launchMode === "guard-only" ? "guard-only" : "native") ||
          !this.ready())
      )
        throw new Error("Current authority does not permit native child prompts");
      if (c.pendingAcceptanceAmendment)
        throw new Error(
          "Acceptance amendment is awaiting confirmation. Reissue its exact criteria and reason " +
            "before resuming or steering this worker.",
        );
      const m = this.manifest(c);
      if (c.spec.assignedGoal) {
        const goal = await this.goalRequest(
          owner,
          this.goalChild(g, c),
          c.spec.assignedGoal.entryId,
          { operation: "observe" },
        );
        if (this.observationSuperseded(g, c))
          throw new Error("Worker cancellation or stop superseded the prompt");
        if (
          lifecycleControlDecision({
            type: "goalPromptStatus",
            active: goal.status === "active",
          }) === "goalPromptRejected"
        )
          throw new Error(
            "Goal execution is paused or final. " +
              "Use explicit saved-Goal lifecycle controls before new work",
          );
      }
      // A model checkpoint records progress, not measured context pressure.
      const requiresCompaction = c.requiresCompaction === true;
      if (op === "resume" && requiresCompaction && params.compact === false)
        throw new Error("High-context continuation requires compaction");
      // A pending worker hasn't started yet. Its prompt goes out with its task.
      const promptTarget = lifecycleControlDecision({
        type: "promptTarget",
        operation: op,
        pending: c.state === "pending",
        hasManifest: !!m,
        cancelled: g.cancelled,
        launching: c.launch?.rec === "launching",
        dead: false,
        exited: c.exited,
      });
      if (promptTarget === "holdWithInitialPrompt")
        return this.holdPrompt(g, c, params.message, stale);
      if (promptTarget === "holdAfterStart")
        return this.holdPromptAfterStart(
          g,
          c,
          op,
          params.message ?? "Continue from the saved task context.",
          stale,
        );
      const dead = !m || c.reaped || (await this.tmux.inspect(m)).dead;
      if (dead) {
        // A finished worker that exited cleanly takes a prompt as a resume of its session.
        const deadPrompt = lifecycleControlDecision({
          type: "promptTarget",
          operation: op,
          pending: c.state === "pending",
          hasManifest: !!m,
          cancelled: g.cancelled,
          launching: c.launch?.rec === "launching",
          dead: true,
          exited: c.exited,
        });
        if (deadPrompt === "rejectDeadWorker")
          throw new Error("Worker is closed. Use explicit operation=resume with task_id");
        if (m) {
          this.confirmLaunch(g, c, true);
          if (c.launch?.rec === "launching") await this.failLaunch(c, new Error("Worker ended"));
        }
        if (!m || this.launchHadNoEffect(c))
          return await this.relaunchUnstarted(owner, g, c, params, signal);
        if (!c.launch || !launchStarted(c.launch))
          throw new Error("Launch effect is undecided. Resume is refused");
        if (
          await callTuiWorker(m, { operation: "status" }, { timeoutMs: 500 }).then(
            (status) => !isRetainedWorkerStatus(status),
            () => false,
          )
        )
          throw new Error("Prior worker endpoint is still live. New attempt refused");
        if (
          m.panePid &&
          m.paneProcessToken &&
          (await processIdentity(m.panePid).then(
            (token) => token === m.paneProcessToken,
            () => false,
          ))
        )
          throw new Error("Prior worker process is still live. New attempt refused");
        if (c.reaped) {
          const tombstone = readPrivateJson(
            new TuiWorkerStore(c.directory).path("reaped.json"),
          ) as any;
          if (tombstone.workerEpoch !== m.workerEpoch)
            throw new Error("Old worker death is not verified");
        } else {
          // Its process is proven gone above, so its saved state is final.
          await this.workerGone(g, c);
          this.save(g);
        }
        return await this.launchSuccessor(owner, g, c, signal, {
          child: c,
          sessionFile: m.sessionFile,
          compact: params.compact ?? requiresCompaction,
          message:
            [...(c.promptsAfterStart?.map((prompt) => prompt.message) ?? []), params.message]
              .filter(Boolean)
              .join("\n\n") || undefined,
        });
      }
      this.confirmLaunch(g, c);
      if (c.launch?.rec === "launching")
        return this.holdPromptAfterStart(
          g,
          c,
          op,
          params.message ?? "Continue from the saved task context.",
          stale,
        );
      await this.sendPromptsAfterStart(g, c, m!);
      if (this.cancellationSuperseded(c))
        throw new Error("Worker cancellation or stop superseded the prompt");
      if (c.promptsAfterStart?.length)
        return this.holdPromptAfterStart(
          g,
          c,
          op,
          params.message ?? "Continue from the saved task context.",
          stale,
        );
      if (c.spec.assignedGoal && (requiresCompaction || c.requiresCompaction === true)) {
        // Refresh may have just failed an unsent held prompt. Do not retry its
        // compaction through the replacement prompt in this same operation.
        if (c.observationError) throw new Error(c.observationError);
        await this.prepareManagedGoalPrompt(g, c, m!, signal);
      }
      if (op === "resume" && (params.compact === true || requiresCompaction)) {
        let compacted;
        try {
          compacted = await callTuiWorker(
            m!,
            { operation: "compact" },
            { timeoutMs: 300_000, signal },
          );
        } catch (error) {
          throw new ResumePromptNotSentError(error);
        }
        if (this.cancellationSuperseded(c))
          throw new Error("Worker cancellation or stop superseded resume compaction");
        if (!compacted.ok)
          throw new Error(`Resume compaction failed: ${compacted.code}: ${compacted.message}`);
      }
      // A held-prompt request ID lets a lost reply be checked and redelivered without a copy.
      const promptId = randomBytes(12).toString("hex");
      const promptRequestId = `after-start:${c.childId}:${promptId}`;
      const promptMode = params.control_mode ?? "steer";
      const promptMessage = params.message ?? "Continue from the saved task context.";
      let result: TuiWorkerResponse;
      try {
        result = await callTuiWorker(
          m!,
          { operation: "prompt", mode: promptMode, message: promptMessage },
          { requestId: promptRequestId, enqueueAck: true },
        );
      } catch (error) {
        if (signal?.aborted || this.cancellationSuperseded(c)) throw error;
        const recorded = await this.recordedPromptReceipt(c, m!, promptRequestId);
        const detail = error instanceof Error ? error.message : String(error);
        if (recorded === "uncertain")
          throw new Error(
            "Prompt delivery is not confirmed. Check the worker before sending it again. " + detail,
            { cause: error },
          );
        if (recorded) result = recorded;
        else if (promptMode !== "steer")
          throw new Error(
            "The prompt was not delivered. The worker never recorded it. Send it again. " + detail,
            { cause: error },
          );
        else
          return this.holdPromptAfterStart(g, c, op, promptMessage, stale, {
            id: promptId,
            note:
              "The worker disconnected before it recorded the prompt. " +
              "The prompt is held and is sent again once the worker answers.",
          });
      }
      if (params.wait_for_response || params.control_mode === "interrupt")
        result = await awaitTuiWorkerPromptDispatch(m!, result, signal);
      if (this.cancellationSuperseded(c))
        throw new Error("Worker cancellation or stop superseded the prompt");
      if (!result.ok) throw new Error(`Worker prompt failed: ${result.code}: ${result.message}`);
      if (op === "prompt")
        recordLegacyAnswer(
          guidanceChildScope(owner, c.childId),
          result.requestId,
          params.message,
          owner,
        );
      this.notifyActivity(g, c, result.sequence);
      publishLifecycleControl(c, g, { type: "publishPrompt", running: true });
      this.save(g);
      if (params.wait_for_response) {
        while (active(c)) {
          if (signal?.aborted) throw new Error("Prompt observation cancelled. Child continues");
          await pause(200);
          await settlesWithin(this.refresh(owner), BOUNDED_REFRESH_MS, signal);
        }
      }
      return withStaleNote(
        response(
          this.text(g, params.wait_for_response === true) +
            (result.receipt === "queued" ? "\nPrompt queued for delivery." : ""),
          {
            operation: op,
            group: this.publicGroup(g),
            job_id: g.id,
            child_id: c.childId,
            prompt_receipt: result.receipt,
            prompt_request_id: result.requestId,
            prompt_sequence: result.sequence,
          },
        ),
        stale,
      );
    }
    if (op === "cancel") {
      const target = params.child_id && child ? { ...g, children: [child] } : g;
      let workers: Group[] = [];
      let listError: string | undefined;
      try {
        workers = this.descendantGroups(owner, [target]);
      } catch (error) {
        listError = String(error);
      }
      const discarded = await this.cancelGroup(g, params.child_id ? child : undefined);
      const noun = discarded === 1 ? "prompt" : "prompts";
      const left = await this.stopDescendantWorkers(workers, signal);
      // A cancelled worker has nothing left to run, so its Pi ends too (#897).
      const running: { child_id: string; error: string }[] = [];
      for (const target of params.child_id && child ? [child] : g.children) {
        const error = await this.stopCancelledWorker(g, target);
        if (error) running.push({ child_id: target.childId, error });
      }
      const notes =
        running
          .map((row) => `\nCancelled worker ${row.child_id} is still running. ${row.error}`)
          .join("") +
        (listError ? `\nCould not list the workers it launched: ${listError}` : "") +
        (left.length ? `\nWorkers it launched that are still running: ${left.join(", ")}` : "");
      return response(this.text(g) + `\nDiscarded ${discarded} unsent ${noun}.` + notes, {
        operation: op,
        job_id: g.id,
        ...(params.child_id ? { child_id: child?.childId } : {}),
        group: this.publicGroup(g),
        prompts_discarded: discarded,
        ...(running.length ? { processes_still_running: running } : {}),
        ...(left.length ? { descendants_still_running: left } : {}),
      });
    }
    if (op === "promote") await this.promote(owner, g.id);
    if (op === "reap") {
      await this.reapGroup(
        g,
        owner,
        descendants,
        {
          ...params,
          confirmAdoptedCleanup: this.confirmAdoptedCleanup,
        },
        inventory,
      );
      g.retainedAt = new Date().toISOString();
      this.save(g);
      const reapResult = () => {
        const cleanup = g.children
          .filter((c) => c.worktreeCleanup)
          .map((c) => ({ child_id: c.childId, ...c.worktreeCleanup! }));
        const retained = cleanup.flatMap((report) => report.retainedParentWorktrees ?? []);
        const kept = cleanup.flatMap((report) => report.retainedWorktrees ?? []);
        return response(
          this.text(g) +
            (retained.length
              ? `\nRetained parent-owned worktrees (borrower detached. ` +
                `Original owner remains responsible): ${retained.map((row) => row.path).join(", ")}`
              : "") +
            (kept.length
              ? "\nKept worktrees and branches.\n" +
                kept.map((row) => `${row.path}. ${row.reason}`).join("\n")
              : ""),
          {
            operation: op,
            job_id: g.id,
            group: this.publicGroup(g),
            ...(cleanup.length ? { worktree_cleanup: cleanup } : {}),
          },
        );
      };
      const result = reapResult();
      this.evictRetainedGroups(owner);
      return result;
    }
    if (op === "wait" || op === "wait_group") {
      const deadline = Date.now() + (params.wait_ms ?? 1000);
      while (g.children.some(active) && Date.now() < deadline) {
        if (signal?.aborted) throw new Error("Wait cancelled. Worker continues");
        await pause(100);
        await settlesWithin(this.refresh(owner), Math.max(100, deadline - Date.now()), signal);
      }
    }
    if (op === "result") {
      const c = child ?? g.children[(params.child ?? 1) - 1];
      if (!c?.report)
        return response(c?.error ? `Worker failed: ${c.error}` : "Result not ready. Use wait.", {
          operation: op,
          job_id: g.id,
          failed: c?.state === "failed" || (!!c && verificationFailedForDelivery(c)),
        });
      const raw = (await this.readRetainedResult(owner, () => readPrivateJson(c.report!))) as any;
      if (retainedResult || c.reaped)
        this.invalidateVerification(
          c,
          c.reaped ? "interrupted" : "unavailable",
          "Fresh result observation unavailable. Retained evidence is historical only",
        );
      let manifest: TuiWorkerManifest | undefined;
      try {
        manifest = this.manifest(c);
      } catch {
        this.invalidateVerification(c, "unavailable", "Result worker manifest unavailable");
      }
      this.currentVerification(c, manifest);
      const text = nativeResultReport(raw, {
        reportText: reportText(c, raw),
        diagnostics: params.diagnostics === true,
        jobId: g.id,
        childId: c.childId,
        taskId: c.taskId,
        attempt: c.attempt,
        state: c.state,
        retained: retainedResult,
        checkpoint,
        error: c.error,
        verification: c.verification,
        acceptedDelivery: c.acceptedDelivery,
        verificationWarning: verificationFailedForDelivery(c)
          ? `Current runtime verification ${(c.verification as any)?.status ?? "unavailable"}. ` +
            `Retained command evidence is historical, ` +
            `delivered claim is not accepted, accepted_delivery=false.`
          : c.spec.verification?.length &&
              hasDeliveredClaim(c) &&
              (c.verification as any)?.status === "checking"
            ? "Runtime verification is checking. accepted_delivery=false."
            : undefined,
      });
      const page = resultPage(text, params.offset, params.limit);
      if (safelyRetainedGroup(g)) {
        g.retainedAt = new Date().toISOString();
        this.save(g);
      }
      const result = response(page.text, {
        operation: op,
        job_id: g.id,
        child_id: c.childId,
        task_id: c.taskId,
        attempt: c.attempt,
        artifact: c.report,
        retained: retainedResult,
        ...(checkpoint ? { checkpoint: true } : {}),
        failed: c.state === "failed" || verificationFailedForDelivery(c),
        ...(!active(c)
          ? {
              terminal_id: createHash("sha256").update(terminalToken(c)).digest("hex").slice(0, 24),
            }
          : {}),
        report_sequence:
          Number(c.report.match(/report-(\d+)-[a-f0-9]{16}\.json$/)?.[1]) || c.runSequence || 0,
        offset: page.offset,
        next_offset: page.nextOffset,
        complete: page.complete,
        task_outcome: c.lastOutcome,
        historical_verification: c.historicalVerification,
        verification: c.verification ?? {
          status: c.spec.verification?.length ? "unavailable" : "not-configured",
        },
        accepted_delivery: c.acceptedDelivery === true,
        review: "not-configured",
      });
      this.evictRetainedGroups(owner);
      return result;
    }
    return withStaleNote(
      response(this.text(g, op === "output"), {
        operation: op,
        job_id: g.id,
        group: this.publicGroup(g),
      }),
      stale,
    );
  }
}
