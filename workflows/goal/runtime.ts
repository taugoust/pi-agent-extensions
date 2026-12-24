import { createHash, randomUUID } from "node:crypto";
import { step as stepGoalLifecycle } from "../../shared/goal-lifecycle-machine.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  checkpointGoalActiveTime,
  formatDuration,
  formatTokenCount,
  updateGoalUsage,
} from "./accounting.js";
import { createGoalRecord, transitionGoalRecord } from "../../shared/goal-model.ts";
import {
  resolveGoalLimits,
  validateGoalLimitOverrides,
  type GoalContinuationLimits,
} from "../../shared/delegated-goal-policy.ts";
import { processIsQuitting, watchProcessQuit } from "../../shared/process-quit.ts";
import {
  formatError,
  isStaleContextError,
  notifyTerminal,
  safeGoalMenuText,
  truncateNotification,
} from "./errors.js";
import {
  createGoalContextContract,
  createInactiveGoalContextContract,
  hasGoalContextContract,
  hasGoalContextContractHistory,
  hasGoalContractPublication,
  hasInactiveGoalContextContract,
} from "./goal-contract.js";
import { appendGoalPromptMarker } from "./markers.js";
import {
  type ActiveGoal,
  clearLegacyPersistedGoal,
  GOAL_ACCOUNTING_ENTRY_TYPE,
  latestPersistedGoal,
  type LegacyQueueState,
  type SafetyPauseCause,
  serializeGoalState,
} from "./persistence.js";
import { archiveGoal } from "./history.js";
import { appendGoalCheckpoint, goalSessionBranch } from "../../shared/goal-session-state.ts";
import { buildContinuePrompt, type GoalPromptContext, type GoalStatus } from "./prompts.js";
import { resetGoalSafetyEpoch } from "./safety.js";
import { step as stepGoalPolicy } from "./goal-policy-machine.ts";
import {
  step as stepGoalBoundary,
  type Event as GoalBoundaryEvent,
} from "./goal-boundary-machine.ts";
import {
  step as stepGoalRun,
  type State as GoalRunState,
  type Event as GoalRunEvent,
  type BudgetWrapUp,
  type RecoveryKind as GoalRecoveryKind,
  type RunOrigin as GoalRunOrigin,
  type Recovery as GoalRecovery,
  type CompletedRun as CompletedGoalRun,
} from "./goal-run-machine.ts";
export type {
  BudgetWrapUp,
  RecoveryKind as GoalRecoveryKind,
  RunOrigin as GoalRunOrigin,
  Recovery as GoalRecovery,
  CompletedRun as CompletedGoalRun,
} from "./goal-run-machine.ts";
import {
  step as stepPrompt,
  GOAL_CONTINUATION_MESSAGE_TYPE,
  type Event as PromptEvent,
  type PendingGoalPrompt,
  type PendingNonGoalInput,
  type ContinuationTicket,
} from "./prompt-machine.ts";
export { GOAL_CONTINUATION_MESSAGE_TYPE, type ContinuationTicket } from "./prompt-machine.ts";

export { queueGoalSafetyReset, resetGoalSafetyEpoch } from "./safety.js";

import {
  DEFAULT_GOAL_SETTINGS,
  type GoalSettings,
  type GoalSettingsLoadIssue,
} from "./settings.js";
import { assertGoalToolsAvailable, goalToolsAvailable } from "./tool-policy.js";
import { type GoalWait, type GoalWake, GoalWaitTimer } from "./wait.js";
import { step as stepGoalWait, type State as GoalWaitState } from "./goal-wait-machine.ts";
import { WorkflowMutex, type WorkflowMutexOwner } from "./workflow-mutex.js";
import {
  applyPrEvent,
  isWakeEvent,
  openPrRefs,
  PrWatchers,
  type GoalPr,
  type PrEvent,
} from "./prs.ts";

export {
  GOAL_BLOCKED_TOOL,
  GOAL_COMPLETE_TOOL,
  GOAL_TOOL_NAMES,
  GOAL_WAIT_TOOL,
} from "./tool-policy.js";

export type GoalStopRequest =
  | { kind: "explicit_pause"; expectedGoalId: string }
  | { kind: "budget_limit"; expectedGoalId: string; reason: string }
  | {
      kind: "safety_pause";
      expectedGoalId: string;
      cause: SafetyPauseCause;
      abortTurn: boolean;
      reason: string;
    }
  | { kind: "retry_exhausted"; expectedGoalId: string; reason: string }
  | { kind: "idle_blocked"; expectedGoalId: string; reason: string }
  | {
      kind: "tools_unavailable";
      expectedGoalId: string;
      abortTurn: boolean;
      recordUsage: boolean;
    }
  | {
      kind: "blocker_report";
      expectedGoalId: string;
      reason: string;
      evidence?: string;
      repeatedTurns?: number;
    }
  | {
      kind: "agent_interruption";
      expectedGoalId: string;
      status: "paused" | "blocked" | "usage_limited";
      reason: string;
    }
  | {
      kind: "activation_rollback";
      expectedGoalId: string;
      restoreGoal: ActiveGoal;
      abortTurn: boolean;
    };

export interface StatusContext {
  cwd: string;
  mode?: "tui" | "rpc" | "json" | "print";
  ui: {
    confirm: (title: string, message: string) => Promise<boolean>;
    notify: (message: string, level?: "info" | "warning" | "error") => void;
    setStatus: (key: string, value: string | undefined) => void;
    theme?: { fg(color: "warning" | "success", text: string): string };
  };
  isIdle?: () => boolean;
  hasPendingMessages?: () => boolean;
  abort?: () => void;
  sessionManager?: unknown;
}

export const STATUS_KEY = "goal";
export const GOAL_STATE_ENTRY_TYPE = "goal-state";
export const MAX_GOAL_ID_LENGTH = 128;

/** Canonical Goal state passed to the in-process managed-run publisher. */
export type GoalStateSnapshotStatus = GoalStatus | "cleared";

export interface GoalStateSnapshot {
  goalId: string;
  activationId?: string;
  status: GoalStateSnapshotStatus;
  summary?: string;
  reason?: string;
}

/** Terminal statuses for Goal persistence and managed-run lifecycle publication. */
export function isTerminalGoalStatus(status: GoalStateSnapshotStatus): boolean {
  return stepGoalLifecycle(undefined, { type: "stopped_status", status });
}

function buildGoalStateSnapshot(
  goal: ActiveGoal,
  summary: string | undefined,
  reason: string | undefined,
): GoalStateSnapshot {
  const snapshot: GoalStateSnapshot = {
    goalId: goal.id,
    activationId: goal.activationId ?? goal.id,
    status: goal.status,
  };
  if (goal.status === "complete" && summary) snapshot.summary = summary;
  else if (goal.status !== "complete" && isTerminalGoalStatus(goal.status) && reason) {
    snapshot.reason = reason;
  }
  return snapshot;
}

interface GoalTerminalDetails {
  goalId: string;
  summary?: string;
  reason?: string;
}

export interface GoalSettingsRuntimeSnapshot {
  settings: GoalSettings;
  activeGoal?: ActiveGoal;
  legacyQueueState?: LegacyQueueState;
  legacyExperimentalGoalsSetting: boolean;
  continuationIntent?: ContinuationTicket;
  continuationDelivery?: ContinuationTicket;
  goalRecovery?: GoalRecovery;
  budgetWrapUp?: BudgetWrapUp;
  guardAbortGoalId?: string;
  staleGoalToolCallsBlocked: boolean;
  cancelledContinuationMarkers: [string, string][];
  terminalDetails?: GoalTerminalDetails;
}

type GoalContextContract =
  | ReturnType<typeof createGoalContextContract>
  | ReturnType<typeof createInactiveGoalContextContract>;

interface PendingGoalContract {
  content: string;
  publicationId: string;
}

const MAX_TOKEN_BUDGET = 1_000_000;
function goalSemanticSignature(goal: ActiveGoal) {
  const {
    tokensUsed: _tokensUsed,
    timeUsedSeconds: _timeUsedSeconds,
    baselineTokens: _baselineTokens,
    activeStartedAt: _activeStartedAt,
    updatedAt: _updatedAt,
    ...semantic
  } = goal;
  return JSON.stringify(semantic);
}
function goalAccountingSignature(goal: ActiveGoal) {
  return JSON.stringify([
    goal.tokensUsed,
    goal.timeUsedSeconds,
    goal.baselineTokens,
    goal.activeStartedAt,
    goal.updatedAt,
  ]);
}
type GoalStateEntry = {
  [key: string]: unknown;
  type?: string;
  customType?: string;
  data?: { goal?: ActiveGoal | null };
};
type GoalStateBranch = { getBranch?: () => GoalStateEntry[] };
const BUDGET_WRAP_UP_MESSAGE_TYPE = "goal-budget-wrap-up";
const BUDGET_WRAP_UP_PROMPT = [
  "The active /goal token budget is exhausted.",
  "Stop substantive work and do not call substantive tools.",
  "Summarize progress, verified results, remaining work, and blockers concisely.",
  "Treat completion as unproven.",
  "Do not call goal_complete unless authoritative, requirement-by-requirement evidence",
  "already proves every requirement is complete.",
  "Weak, indirect, or missing evidence is not enough.",
  "Budget exhaustion is not completion.",
].join(" ");
export { isContradictoryCompletionSummary } from "./completion-summary.ts";
// One instance belongs to one extension factory. Reducers decide prompt ownership,
// wait admission, run classification, safety and lifecycle transitions. This shell
// observes the session, applies their state, and performs ordered delivery,
// accounting, persistence, timer, abort and presentation effects.
export class GoalRuntime {
  settings: GoalSettings = DEFAULT_GOAL_SETTINGS;
  settingsLoadIssue?: GoalSettingsLoadIssue;
  private currentGoal?: ActiveGoal;
  get activeGoal() {
    return this.currentGoal;
  }
  set activeGoal(goal: ActiveGoal | undefined) {
    const previous = this.currentGoal;
    if (stepGoalLifecycle(undefined, { type: "replace_activation", previous, goal })) {
      // A stable identity is not an execution lease. Revoke every queued owner
      // and captured timer before exposing a different activation.
      this.clearGoalWaitTimer();
      this.clearContinuationDispatchTimer();
      this.promptStep({ type: "revoke_activation" });
      this.clearGoalRecovery();
      this.clearBudgetWrapUp();
      this.clearTerminalDetails();
      this.pendingLimitBoundary = undefined;
      this.beginAgentRun(null, undefined);
      this.guardAbortGoalId = undefined;
    }
    this.currentGoal = goal;
  }
  /** Terminal details captured for the matching persisted-state snapshot. */
  private terminalDetails?: GoalTerminalDetails;
  private goalStateSink?: (snapshot: GoalStateSnapshot) => void;
  legacyQueueState?: LegacyQueueState;
  legacyExperimentalGoalsSetting = false;
  completionStatusTimer?: NodeJS.Timeout;
  private continuationDispatchTimer?: NodeJS.Timeout;
  private readonly goalWaitTimer = new GoalWaitTimer();
  private goalWaitState: GoalWaitState = {};
  continuationIntent?: ContinuationTicket;
  continuationDelivery?: ContinuationTicket;
  private selfAbortedTurn = false;
  goalRecovery?: GoalRecovery;
  budgetWrapUp?: BudgetWrapUp;
  /** `null` marks a run that must not be charged to the active goal. */
  agentRunGoalId?: string | null;
  agentRunActivationId?: string;
  agentRunOrigin?: GoalRunOrigin;
  agentRunToolAttempted = false;
  /** The goal state the model last saw, from the per-turn goal context or its
   * own successful calls. Tools act on the current goal without IDs and reject
   * a call when the goal changed since then. */
  modelSeenGoal?: { id: string; activationId: string; revision: number };
  guardAbortGoalId?: string;
  staleGoalToolCallsBlocked = false;
  private readonly workflowMutex: WorkflowMutex;
  /** Watches the open PRs of a waiting goal. */
  readonly prWatchers = new PrWatchers((ref, event) => this.handlePrEvent(ref, event));
  /** Told about PR events worth waking the goal for. Set by the goal_pr tool module. */
  onPrEvent?: (ctx: StatusContext | undefined, pr: GoalPr, event: PrEvent) => void;
  /** Told when every PR of a blocked goal is merged. Set by the goal_pr tool module. */
  onBlockedGoalPrsMerged?: (ctx: StatusContext | undefined) => void;
  retryMergedWorktrees?: (
    ctx: StatusContext,
    guard: () => void,
    signal: AbortSignal,
  ) => Promise<void>;
  mergedWorktreeGuard?: (ctx: StatusContext) => () => void;
  mergedWorktreeSignal?: () => AbortSignal;
  private prContext?: StatusContext;
  private workflowOwner?: WorkflowMutexOwner;
  private workflowSession?: object;
  private persistedGoal?: ActiveGoal;
  private pendingGoalContract?: PendingGoalContract;
  pendingGoalPromptMarkers = new Map<string, PendingGoalPrompt>();
  claimedGoalPromptMarkers = new Map<string, string>();
  cancelledGoalPromptMarkers = new Map<string, string>();
  cancelledContinuationMarkers = new Map<string, string>();
  claimedContinuationMarkers = new Map<string, string>();
  pendingNonGoalInputs: PendingNonGoalInput[] = [];
  menuGeneration = 0;
  menuController = new AbortController();

  readonly pi: ExtensionAPI;
  /** Pi Auto workers: the host applies, publishes and completes the Goal. */
  readonly hostOwnedPublication: boolean;

  constructor(pi: ExtensionAPI, options: { hostOwnedPublication?: boolean } = {}) {
    this.pi = pi;
    this.hostOwnedPublication = options.hostOwnedPublication === true;
    this.workflowMutex = new WorkflowMutex(pi);
    watchProcessQuit();
  }

  goalToolsAvailable() {
    return goalToolsAvailable(this.pi);
  }

  /** The goal as the prompt builders see it. */
  promptContext<T extends GoalPromptContext>(goal: T): T {
    return this.hostOwnedPublication ? { ...goal, hostOwnedPublication: true } : goal;
  }

  assertGoalToolsAvailable() {
    assertGoalToolsAvailable(this.pi);
  }

  bindWorkflowSession(session: object) {
    this.pendingGoalContract = undefined;
    this.workflowSession = session;
    this.persistedGoal = latestPersistedGoal(goalSessionBranch(session as GoalStateBranch));
    this.workflowOwner = undefined;
    this.workflowMutex.bindSession(session);
  }

  resetGoalPersistence(session: object) {
    if (this.workflowSession !== session) return;
    this.persistedGoal = latestPersistedGoal(goalSessionBranch(session as GoalStateBranch));
  }

  unbindWorkflowSession(session: object) {
    if (this.workflowSession !== session) return;
    this.pendingGoalContract = undefined;
    this.workflowMutex.unbindSession(session);
    this.workflowOwner = undefined;
    this.workflowSession = undefined;
    this.persistedGoal = undefined;
  }

  acquireWorkflow(session?: unknown) {
    if (session && typeof session === "object" && this.workflowSession !== session) {
      this.bindWorkflowSession(session);
    }
    if (this.workflowMutex.isOwner(this.workflowOwner)) return true;
    const owner = this.workflowMutex.acquire();
    if (!owner) return false;
    this.workflowOwner = owner;
    return true;
  }

  ownsWorkflow(goal: ActiveGoal | undefined = this.activeGoal) {
    return stepGoalLifecycle(undefined, {
      type: "owns_workflow",
      goal,
      active: this.activeGoal,
      owner: this.workflowMutex.isOwner(this.workflowOwner),
    });
  }

  releaseWorkflow() {
    const owner = this.workflowOwner;
    this.workflowMutex.release(owner);
    if (!this.workflowMutex.isOwner(owner)) this.workflowOwner = undefined;
  }

  hasLegacyQueueInterface() {
    return this.legacyExperimentalGoalsSetting || this.legacyQueueState !== undefined;
  }

  setGoalStateSink(sink: ((snapshot: GoalStateSnapshot) => void) | undefined) {
    this.goalStateSink = sink;
  }

  private publishGoalState(snapshot: GoalStateSnapshot) {
    try {
      this.goalStateSink?.(snapshot);
    } catch {
      // Protocol publication must not interrupt canonical Goal persistence.
    }
  }

  replaceMenuSession() {
    this.menuGeneration += 1;
    this.menuController.abort(new DOMException("Goal session replaced", "AbortError"));
    this.menuController = new AbortController();
  }

  closeMenuSession() {
    this.menuGeneration += 1;
    this.menuController.abort(new DOMException("Goal session shut down", "AbortError"));
  }

  canRecordGoalUsage(goalId?: string) {
    return stepGoalLifecycle(undefined, {
      type: "record_usage",
      goalId,
      runGoalId: this.agentRunGoalId,
      runActivationId: this.agentRunActivationId,
      active: this.activeGoal,
    });
  }

  private goalRunState(): GoalRunState {
    return {
      activeGoal: this.activeGoal,
      goalRecovery: this.goalRecovery,
      budgetWrapUp: this.budgetWrapUp,
      agentRunGoalId: this.agentRunGoalId,
      agentRunActivationId: this.agentRunActivationId,
      agentRunOrigin: this.agentRunOrigin,
      agentRunToolAttempted: this.agentRunToolAttempted,
      guardAbortGoalId: this.guardAbortGoalId,
      staleGoalToolCallsBlocked: this.staleGoalToolCallsBlocked,
    };
  }

  goalPromptBoundary(event: GoalBoundaryEvent) {
    return stepGoalBoundary(this.goalRunState(), event).plan;
  }

  private applyGoalRunState(state: GoalRunState) {
    this.goalRecovery = state.goalRecovery;
    this.budgetWrapUp = state.budgetWrapUp;
    this.agentRunGoalId = state.agentRunGoalId;
    this.agentRunActivationId = state.agentRunActivationId;
    this.agentRunOrigin = state.agentRunOrigin;
    this.agentRunToolAttempted = state.agentRunToolAttempted;
    this.guardAbortGoalId = state.guardAbortGoalId;
    this.staleGoalToolCallsBlocked = state.staleGoalToolCallsBlocked ?? false;
  }

  private goalRunDecision(event: GoalRunEvent) {
    const result = stepGoalRun(this.goalRunState(), event);
    if (result.accepted) this.applyGoalRunState(result.state);
    return result;
  }

  hasActiveBudgetWrapUp() {
    return this.goalRunDecision({ type: "has_active_budget_wrap_up" }).value === true;
  }

  hasActiveGoalRecovery() {
    return this.goalRunDecision({ type: "has_active_recovery" }).value === true;
  }

  beginAgentRun(goalId: string | null | undefined, origin: GoalRunOrigin | undefined) {
    this.goalRunDecision({ type: "begin", goalId, origin });
  }

  beginRecoveryRunIfNeeded() {
    this.goalRunDecision({ type: "begin_recovery" });
  }

  markAgentToolAttempted() {
    this.goalRunDecision({ type: "tool_attempted" });
  }

  finishAgentRun(): CompletedGoalRun {
    const result = this.goalRunDecision({ type: "finish" });
    return result.accepted ? (result.value as CompletedGoalRun) : { toolAttempted: false };
  }

  clearAgentRun() {
    this.goalRunDecision({ type: "clear_run" });
  }

  prepareGoalPromptBoundary() {
    this.goalRunDecision({ type: "before_prompt" });
  }

  isBudgetLimitedCompactionRetry(willRetry: unknown) {
    return (
      this.goalRunDecision({ type: "budget_limited_compaction_retry", willRetry }).value === true
    );
  }

  isBudgetLimitedGoal() {
    return this.goalRunDecision({ type: "budget_limited_goal" }).value === true;
  }

  isOwnedContinuationStart(goalId: string | undefined, workflowOwned: boolean) {
    return (
      this.goalRunDecision({ type: "continuation_start_owned", goalId, workflowOwned }).value ===
      true
    );
  }

  hasActiveGoalWait() {
    return this.goalRunDecision({ type: "active_goal_waiting" }).value === true;
  }

  clearGuardForActiveGoal() {
    return this.goalRunDecision({ type: "clear_guard_for_active_goal" }).value === true;
  }

  isCurrentOwnedGoalPrompt(goalId: string, workflowOwned: boolean) {
    return (
      this.goalRunDecision({ type: "owned_goal_prompt_current", goalId, workflowOwned }).value ===
      true
    );
  }

  ownedGoalPromptNeedsBaseline(goalId: string) {
    return (
      this.goalRunDecision({ type: "owned_goal_prompt_baseline_required", goalId }).value === true
    );
  }

  nonGoalFollowUpGoalId() {
    return this.goalRunDecision({ type: "non_goal_follow_up_goal" }).value as string | null;
  }

  pausedGoalContextGuard() {
    return this.goalRunDecision({ type: "paused_context_guard" }).value === true;
  }

  goalToolCallBudgetGuard(toolName: string) {
    return this.goalRunDecision({ type: "tool_call_budget_guard", toolName }).value === true;
  }

  goalToolCallStaleGuard() {
    return this.goalRunDecision({ type: "tool_call_stale_guard" }).value === true;
  }

  shouldQueueGoalBudgetWrapUp() {
    return this.goalRunDecision({ type: "tool_execution_end_wrap_up" }).value === true;
  }

  goalAgentStartGuard(queuedFollowUp = false) {
    return this.goalRunDecision({ type: "agent_start_guard", queuedFollowUp }).value === true;
  }

  shouldHandleGoalBudgetWrapUpAtAgentEnd() {
    return this.goalRunDecision({ type: "agent_end_wrap_up" }).value === true;
  }

  isActiveGoalUnowned(workflowOwned: boolean) {
    return this.goalRunDecision({ type: "active_goal_unowned", workflowOwned }).value === true;
  }

  reclassifyAgentRunAsManual() {
    this.goalRunDecision({ type: "manual" });
  }

  isAutomaticRunForGoal(goalId: string) {
    return this.goalRunDecision({ type: "automatic_for_goal", goalId }).value === true;
  }

  recordGoalUsage(
    goal: ActiveGoal,
    ctx: StatusContext,
    checkpointActiveTime = goal.status === "active" && !goal.waiting,
  ) {
    if (!this.canRecordGoalUsage(goal.id)) return false;
    updateGoalUsage(goal, ctx, checkpointActiveTime);
    return true;
  }

  private promptState() {
    return {
      activeGoal: this.activeGoal,
      continuationIntent: this.continuationIntent,
      continuationDelivery: this.continuationDelivery,
      pendingGoalPromptMarkers: this.pendingGoalPromptMarkers,
      claimedGoalPromptMarkers: this.claimedGoalPromptMarkers,
      cancelledGoalPromptMarkers: this.cancelledGoalPromptMarkers,
      cancelledContinuationMarkers: this.cancelledContinuationMarkers,
      claimedContinuationMarkers: this.claimedContinuationMarkers,
      pendingNonGoalInputs: this.pendingNonGoalInputs,
    };
  }

  private promptStep(event: PromptEvent) {
    const result = stepPrompt(this.promptState(), event);
    const { activeGoal: _goal, ...next } = result.state;
    Object.assign(this, next);
    return result;
  }

  requestContinuation(goal: ActiveGoal) {
    const marker = continuationMarker(goal);
    return this.promptStep({
      type: "request",
      ownsWorkflow: this.ownsWorkflow(goal),
      waiting: Boolean(goal.waiting),
      ticket: {
        goalId: goal.id,
        activationId: goal.activationId ?? goal.id,
        iteration: goal.iteration,
        marker,
        prompt: buildContinuePrompt(this.promptContext(goal), marker),
      },
    }).accepted;
  }

  dispatchContinuationIfSettled(ctx: StatusContext) {
    if (this.activeGoal?.waiting) return false;
    const event: PromptEvent = {
      type: "dispatch",
      quitting: processIsQuitting(),
      ownsWorkflow: this.ownsWorkflow(),
      toolsAvailable: this.goalToolsAvailable(),
      idle: ctx.isIdle?.() === true,
      pendingMessages: hasPendingMessages(ctx),
      limited: false,
    };
    // Admission precedes safety effects. Commit only after those effects permit delivery.
    const admission = stepPrompt(this.promptState(), event);
    if (admission.reason === "tools_unavailable") {
      this.pauseGoalForUnavailableTools(ctx);
      return false;
    }
    if (admission.accepted || admission.reason === "busy") {
      if (this.enforceAutomaticTurnLimit(ctx, false) || this.enforceNoProgressLimit(ctx))
        return false;
    }
    const result = this.promptStep(event);
    if (result.reason === "unowned") this.clearContinuationDispatchTimer();
    if (!result.accepted) return false;
    const intent = result.value as ContinuationTicket;
    this.clearContinuationDispatchTimer();
    try {
      this.pi.sendMessage(
        {
          customType: GOAL_CONTINUATION_MESSAGE_TYPE,
          content: intent.prompt,
          display: false,
          details: { goalId: intent.goalId, marker: intent.marker },
        },
        { deliverAs: "followUp", triggerTurn: true },
      );
      return true;
    } catch (error) {
      this.promptStep({ type: "send_failed", ticket: intent });
      notifyWhenSessionAlive(ctx, `Goal prompt failed: ${formatError(error)}`, "error");
      return false;
    }
  }

  hasContinuationWorkForGoal(goalId: string) {
    return this.promptStep({ type: "has_work", goalId }).accepted;
  }

  enterGoalWait(ctx: StatusContext, goalId: string, waiting: GoalWait) {
    this.prContext = ctx;
    const goal = this.activeGoal;
    const enterEvent = {
      type: "enter_wait" as const,
      goal: goal ? { id: goal.id, status: goal.status, waiting: goal.waiting } : undefined,
      goalId,
      workflowOwned: Boolean(goal && this.ownsWorkflow(goal)),
      waiting,
      now: Date.now(),
    };
    const entry = stepGoalWait(this.goalWaitState, enterEvent);
    if (!entry.accepted || !goal) return undefined;
    this.goalWaitState = entry.state;
    if (!entry.changed) {
      // A repeat must neither postpone the deadline nor re-arm an exhausted retry.
      this.cancelContinuationWork();
      return goal;
    }
    this.recordGoalUsage(goal, ctx, false);
    this.cancelContinuationWork();
    this.clearGoalRecoveryForGoal(goal.id);
    this.clearGoalWaitTimer();
    const applied = stepGoalWait(entry.state, { ...enterEvent, now: Date.now() });
    this.goalWaitState = applied.state;
    this.activeGoal = { ...goal, ...applied.goalPatch! };
    this.persistGoal(this.activeGoal);
    this.updateStatus(ctx, this.activeGoal);
    this.restoreGoalWaitTimer(ctx);
    return this.activeGoal;
  }

  clearGoalWait(
    ctx: StatusContext,
    goalId: string,
    wake: Omit<GoalWake, "at"> = { reason: "explicit_resume" },
  ) {
    const goal = this.activeGoal;
    const now = Date.now();
    const consumed = stepGoalWait(this.goalWaitState, {
      type: "consume_wait",
      goal: goal ? { id: goal.id, status: goal.status, waiting: goal.waiting } : undefined,
      goalId,
      workflowOwned: Boolean(goal && this.ownsWorkflow(goal)),
      preserveAttempt: wake.reason === "deadline",
      now,
      wake,
    });
    if (!consumed.accepted || !goal) return false;
    this.goalWaitState = consumed.state;
    this.clearGoalWaitTimer(wake.reason === "deadline");
    const { waiting: _waiting, ...nextGoal } = goal;
    checkpointGoalActiveTime(nextGoal, now, true);
    const { waiting: _clearedWaiting, ...clearPatch } = consumed.goalPatch;
    Object.assign(nextGoal, clearPatch);
    this.activeGoal = nextGoal;
    this.persistGoal(this.activeGoal);
    this.updateStatus(ctx, this.activeGoal);
    return true;
  }

  restoreGoalWaitTimer(ctx: StatusContext) {
    this.prContext = ctx;
    this.syncPrWatchers();
    this.clearGoalWaitTimer();
    const goal = this.activeGoal;
    const restore = stepGoalWait(this.goalWaitState, {
      type: "restore_timer",
      goal: goal ? { id: goal.id, status: goal.status, waiting: goal.waiting } : undefined,
      workflowOwned: this.ownsWorkflow(goal),
    });
    if (!restore.accepted || !goal || restore.resumeAt === undefined) return false;
    this.scheduleGoalWaitTimer(ctx, goal.id, restore.resumeAt);
    return true;
  }

  dispatchDueGoalWait(ctx: StatusContext) {
    const goal = this.activeGoal;
    const waiting = goal?.waiting;
    const due = stepGoalWait(this.goalWaitState, {
      type: "wake_due",
      goal: goal ? { id: goal.id, status: goal.status, waiting } : undefined,
      workflowOwned: this.ownsWorkflow(goal),
      now: Date.now(),
      idle: ctx.isIdle?.() === true,
      hasPendingMessages: hasPendingMessages(ctx),
    });
    if (!due.accepted || !goal || !waiting) return false;
    this.goalWaitState = due.state;
    if (!this.clearGoalWait(ctx, goal.id, { reason: "deadline" })) {
      this.goalWaitState = stepGoalWait(this.goalWaitState, {
        type: "clear_timer",
        preserveAttempt: false,
      }).state;
      return false;
    }
    const resumedGoal = this.activeGoal;
    const resumed = stepGoalWait(this.goalWaitState, {
      type: "resume_after_deadline",
      previousGoal: { id: goal.id, activationId: activationIdOf(goal), status: goal.status },
      goal: resumedGoal
        ? {
            id: resumedGoal.id,
            activationId: activationIdOf(resumedGoal),
            status: resumedGoal.status,
          }
        : undefined,
    });
    if (!resumed.accepted || !resumedGoal) {
      this.goalWaitState = stepGoalWait(this.goalWaitState, {
        type: "clear_timer",
        preserveAttempt: false,
      }).state;
      return false;
    }
    this.requestContinuation(resumedGoal);
    const dispatched = this.dispatchContinuationIfSettled(ctx);
    if (dispatched) {
      this.goalWaitState = stepGoalWait(this.goalWaitState, { type: "wake_sent" }).state;
      return true;
    }
    this.restoreGoalWaitAfterDeadlineFailure(ctx, goal, waiting, goal.lastWake);
    return false;
  }

  /** Watch the PRs of a restored blocked goal. */
  watchBlockedGoalPrs(ctx: StatusContext) {
    this.prContext = ctx;
    this.syncPrWatchers();
  }

  /** Watch the open PRs of the goal while it waits or is blocked, and nothing otherwise. */
  syncPrWatchers() {
    if (this.hostOwnedPublication) {
      this.prWatchers.stopAll();
      return;
    }
    const goal = this.activeGoal;
    const decision = stepGoalWait(this.goalWaitState, {
      type: "watch_wait",
      goal: goal ? { id: goal.id, status: goal.status, waiting: goal.waiting } : undefined,
      workflowOwned: this.ownsWorkflow(goal),
    });
    const watching = decision.watching || goal?.status === "blocked";
    this.prWatchers.sync(watching && goal ? openPrRefs(goal.prs) : []);
  }

  applyHostPrEvent(ctx: StatusContext, ref: string, event: PrEvent) {
    const goal = this.activeGoal;
    if (goal?.status !== "active" || !goal.waiting || !goal.prs?.some((pr) => pr.ref === ref))
      return false;
    this.prContext = ctx;
    this.handlePrEvent(ref, event);
    return true;
  }

  private handlePrEvent(ref: string, event: PrEvent) {
    const goal = this.activeGoal;
    const pr = goal?.prs?.find((candidate) => candidate.ref === ref);
    if (!goal || !pr) return;
    const next = applyPrEvent(pr, event);
    if (next) {
      this.activeGoal = {
        ...goal,
        prs: goal.prs!.map((candidate) => (candidate.ref === ref ? next : candidate)),
      };
      this.persistGoal(this.activeGoal);
    }
    // A blocked goal never wakes the model. It can only complete once every PR is merged.
    if (goal.status === "blocked") {
      if (this.activeGoal?.prs?.every((candidate) => candidate.state === "merged"))
        this.onBlockedGoalPrsMerged?.(this.prContext);
      return;
    }
    if (isWakeEvent(event, pr, next)) this.onPrEvent?.(this.prContext, next ?? pr, event);
  }

  clearGoalWaitTimer(preserveAttempt = false) {
    this.goalWaitTimer.clear();
    this.goalWaitState = stepGoalWait(this.goalWaitState, {
      type: "clear_timer",
      preserveAttempt,
    }).state;
  }

  private scheduleGoalWaitTimer(ctx: StatusContext, goalId: string, wakeAt: number) {
    const generation = this.menuGeneration,
      activation = this.activeGoal;
    this.goalWaitTimer.schedule(wakeAt, () => {
      if (!this.timerStillCurrent(generation, activation, goalId)) return;
      try {
        this.dispatchDueGoalWait(ctx);
      } catch (error) {
        notifyWhenSessionAlive(ctx, `Goal wait deadline failed: ${formatError(error)}`, "error");
      }
    });
  }

  private restoreGoalWaitAfterDeadlineFailure(
    ctx: StatusContext,
    previousGoal: ActiveGoal,
    waiting: GoalWait,
    previousWake: GoalWake | undefined,
  ) {
    const goal = this.activeGoal;
    const restoreEvent = {
      type: "restore_after_failure" as const,
      previousGoal: {
        id: previousGoal.id,
        activationId: activationIdOf(previousGoal),
        status: previousGoal.status,
        waiting,
      },
      goal: goal
        ? { id: goal.id, activationId: activationIdOf(goal), status: goal.status }
        : undefined,
      resumeAt: waiting.resumeAt,
      continuationGoalId: this.continuationIntent?.goalId,
      now: Date.now(),
      previousWake,
    };
    const admission = stepGoalWait(this.goalWaitState, restoreEvent);
    if (!admission.accepted || !goal) {
      this.goalWaitState = stepGoalWait(this.goalWaitState, {
        type: "clear_timer",
        preserveAttempt: false,
      }).state;
      return;
    }
    const goalId = previousGoal.id;
    this.cancelContinuationWork();
    this.recordGoalUsage(goal, ctx, false);
    this.goalWaitTimer.clear();
    const restored = stepGoalWait(admission.state, { ...restoreEvent, now: Date.now() });
    this.goalWaitState = restored.state;
    this.activeGoal = { ...goal, ...restored.goalPatch! };
    const failed = stepGoalWait(this.goalWaitState, {
      type: "wake_failed",
      now: Date.now(),
      retryDelay: 1_000,
    });
    this.goalWaitState = failed.state;
    const retryAt = this.goalWaitState.retry?.retryAt;
    this.persistGoal(this.activeGoal);
    this.updateStatus(ctx, this.activeGoal);
    if (retryAt !== undefined) this.scheduleGoalWaitTimer(ctx, goalId, retryAt);
  }

  updateStatus(ctx: StatusContext, goal: ActiveGoal) {
    this.clearCompletionStatusTimer();
    const footer = formatFooterStatus(goal, this.continuationLimits.automaticTurns, ctx.ui.theme);
    ctx.ui.setStatus(STATUS_KEY, footer);
  }

  /** A timer armed for `goalId` still applies: same menu session, activation and owner. */
  private timerStillCurrent(
    generation: number,
    activation: ActiveGoal | undefined,
    goalId: string,
  ) {
    return this.promptStep({
      type: "timer_current",
      generation,
      menuGeneration: this.menuGeneration,
      activation,
      goalId,
      ownsWorkflow: this.ownsWorkflow(this.activeGoal),
    }).accepted;
  }

  stopActiveGoal(ctx: StatusContext, request: GoalStopRequest) {
    const currentGoal = this.activeGoal;
    const event = { type: "stop" as const, goal: currentGoal, request, now: Date.now() };
    let plan = stepGoalLifecycle(undefined, event);
    if (!plan) return undefined;
    this.clearGoalWaitTimer();
    for (const effect of plan.effects) {
      switch (effect) {
        case "usage":
          this.recordGoalUsage(currentGoal!, ctx);
          break;
        case "cancel":
          this.cancelContinuationWork();
          break;
        case "recovery":
          this.clearGoalRecoveryForGoal(currentGoal!.id);
          break;
        case "budget":
          this.clearBudgetWrapUp();
          break;
        case "block":
          this.blockStaleGoalToolCalls();
          break;
        case "unblock":
          this.clearStaleGoalToolCallBlock();
          break;
        case "guard":
          this.guardAbortGoalId = currentGoal!.id;
          break;
        case "abort":
          abortCurrentTurn(ctx);
          break;
      }
    }
    // Accounting is shell-observed data. Reapply the pure patch after its checkpoint.
    plan = stepGoalLifecycle(undefined, { ...event, now: Date.now() })!;
    const { goal, status, terminalReason } = plan;
    // A blocked goal still watches its PRs, so their merge can complete it.
    if (status === "blocked") this.prContext = ctx;
    this.activeGoal = transitionGoal(goal, status);
    if (terminalReason !== undefined) this.setTerminalReason(this.activeGoal.id, terminalReason);
    const stoppedGoal = this.activeGoal;
    this.persistGoal(stoppedGoal);
    if (plan.inactiveContract) this.ensureInactiveGoalContextContract(ctx);
    if (
      stepGoalLifecycle(undefined, {
        type: "same_stopped_state",
        goal: this.activeGoal,
        stopped: stoppedGoal,
      })
    ) {
      this.updateStatus(ctx, stoppedGoal);
      this.releaseWorkflow();
    }
    return stoppedGoal;
  }

  blockStaleGoalToolCalls() {
    this.goalRunDecision({ type: "block_stale_tool_calls" });
  }

  clearStaleGoalToolCallBlock() {
    this.goalRunDecision({ type: "clear_stale_tool_call_block" });
  }

  clearGoalRecovery() {
    this.goalRunDecision({ type: "clear_recovery" });
  }

  setGoalRecovery(kind: GoalRecoveryKind, automaticOwner: boolean, errorMessage?: string) {
    return this.goalRunDecision({ type: "assign_recovery", kind, automaticOwner, errorMessage })
      .accepted;
  }

  clearBudgetWrapUp() {
    this.goalRunDecision({ type: "clear_budget_wrap_up" });
  }

  setCompletionSummary(goalId: string, summary: string) {
    this.terminalDetails = { goalId, summary };
  }

  setTerminalReason(goalId: string, reason: string) {
    this.terminalDetails = { goalId, reason };
  }

  clearTerminalDetails() {
    this.terminalDetails = undefined;
  }

  isActiveBudgetWrapUpMessage(message: unknown) {
    return this.goalRunDecision({ type: "active_budget_wrap_up_message", message }).value === true;
  }

  keepBudgetWrapUpMessage(message: unknown) {
    return this.goalRunDecision({ type: "keep_budget_wrap_up_message", message }).value === true;
  }

  queueBudgetWrapUp(ctx: StatusContext, goal: ActiveGoal) {
    const result = stepGoalRun(this.goalRunState(), {
      type: "queue_budget_wrap_up",
      goal,
      ownsWorkflow: this.ownsWorkflow(goal),
    });
    if (!result.accepted) return false;
    this.applyGoalRunState(result.state);
    if (result.action === "already_delivered") return true;
    try {
      this.pi.sendMessage(
        {
          customType: BUDGET_WRAP_UP_MESSAGE_TYPE,
          content: BUDGET_WRAP_UP_PROMPT,
          display: true,
          details: { goalId: goal.id, activationId: goal.activationId ?? goal.id },
        },
        { deliverAs: "steer" },
      );
      return true;
    } catch (error) {
      this.goalRunDecision({ type: "budget_wrap_up_delivery_failed" });
      notifyWhenSessionAlive(ctx, `Goal budget wrap-up failed: ${formatError(error)}`, "error");
      return false;
    }
  }

  limitActiveGoalForBudget(ctx: StatusContext, sendWrapUp: boolean) {
    const goal = this.activeGoal;
    const decision = stepGoalPolicy(goal, {
      type: "limit",
      kind: "token_budget",
      limit: null,
      pendingBoundary: this.pendingLimitBoundary === goal?.id,
    });
    if (!decision.accepted || !goal) return false;

    const stoppedGoal = this.stopActiveGoal(ctx, {
      kind: "budget_limit",
      expectedGoalId: goal.id,
      reason: `token budget reached (${formatBudget(goal)})`,
    });
    if (!stoppedGoal) return false;
    notifyTerminal(ctx.ui, `Goal token budget reached: ${formatBudget(stoppedGoal)}`, "warning");
    if (sendWrapUp) this.queueBudgetWrapUp(ctx, stoppedGoal);
    return true;
  }

  recordAutomaticTurn(ctx: StatusContext, message: unknown) {
    const goal = this.activeGoal;
    const candidate = message as { role?: unknown; stopReason?: unknown } | undefined;
    const decision = stepGoalPolicy(goal, {
      type: "automatic_turn",
      automatic: !!goal && this.isAutomaticRunForGoal(goal.id),
      aborted: candidate?.role === "assistant" && candidate.stopReason === "aborted",
      terminalError: candidate?.role === "assistant" && candidate.stopReason === "error",
      limit: this.continuationLimits.automaticTurns,
    });
    if (!decision.accepted || !goal) return false;
    Object.assign(goal, decision.state);
    this.recordGoalUsage(goal, ctx);
    this.persistGoal(goal);
    this.updateStatus(ctx, goal);
    return decision.cause ? this.pauseGoalForSafety(ctx, decision.cause, true) : false;
  }

  recordAutomaticRunProgress(
    ctx: StatusContext,
    goalId: string,
    messages: readonly unknown[],
    toolAttempted: boolean,
  ) {
    const goal = this.activeGoal;
    const decision = stepGoalPolicy(goal, {
      type: "automatic_progress",
      goalId,
      messages,
      toolAttempted,
      limit: this.continuationLimits.noProgressTurns,
    });
    if (!decision.accepted || !goal) return false;
    Object.assign(goal, decision.state);
    this.persistGoal(goal);
    this.updateStatus(ctx, goal);
    return decision.cause ? this.pauseGoalForSafety(ctx, decision.cause, false) : false;
  }

  /** An automatic turn that called no tool while a task is blocked has no work left. Stop
   * continuing until the user or a wake event resumes the goal. */
  blockIdleGoal(ctx: StatusContext, tasks: readonly { status: string }[]) {
    const goal = this.activeGoal;
    if (goal?.status !== "active" || goal.waiting) return false;
    if (!tasks.some((task) => task.status === "blocked")) return false;
    const stoppedGoal = this.stopActiveGoal(ctx, {
      kind: "idle_blocked",
      expectedGoalId: goal.id,
      reason: "a task is blocked and the automatic turn did nothing",
    });
    if (!stoppedGoal) return false;
    notifyTerminal(
      ctx.ui,
      "Goal blocked. A task is blocked and the last automatic turn did nothing. " +
        "Run /goal resume to continue.",
      "warning",
    );
    return true;
  }

  enforceAutomaticTurnLimit(ctx: StatusContext, abortTurn: boolean) {
    const goal = this.activeGoal;
    const decision = stepGoalPolicy(goal, {
      type: "limit",
      kind: "automatic_turns",
      limit: this.continuationLimits.automaticTurns,
      abortTurn,
    });
    return decision.accepted && decision.cause
      ? this.pauseGoalForSafety(ctx, decision.cause, abortTurn)
      : false;
  }

  enforceNoProgressLimit(ctx: StatusContext, abortTurn = false) {
    const goal = this.activeGoal;
    const decision = stepGoalPolicy(goal, {
      type: "limit",
      kind: "no_progress",
      limit: this.continuationLimits.noProgressTurns,
      abortTurn,
    });
    return decision.accepted && decision.cause
      ? this.pauseGoalForSafety(ctx, decision.cause, abortTurn)
      : false;
  }

  pauseGoalForSafety(ctx: StatusContext, cause: SafetyPauseCause, abortTurn: boolean) {
    const goal = this.activeGoal;
    if (!stepGoalPolicy(goal, { type: "safety_pause" }).accepted || !goal) return false;
    const automaticLimit = this.continuationLimits.automaticTurns;
    const responses = `${goal.automaticModelTurns} of ${automaticLimit ?? "Unlimited"}`;
    const count =
      cause === "continuation_limit"
        ? `${responses} automatic model responses`
        : `no progress across ${goal.toolFreeRepeatCount} automatic runs`;
    const stoppedGoal = this.stopActiveGoal(ctx, {
      kind: "safety_pause",
      expectedGoalId: goal.id,
      cause,
      abortTurn,
      reason: `${cause} (${count}. ${formatTokenCount(goal.tokensUsed)} tokens)`,
    });
    if (!stoppedGoal) return false;
    const tokens = formatTokenCount(stoppedGoal.tokensUsed);
    const reviewHint = "Open /goal to review and continue.";
    const limitReached =
      `Automatic-work limit reached: ${stoppedGoal.automaticModelTurns} of ` +
      `${automaticLimit} responses. Goal progress is saved with ${tokens} cumulative tokens. ` +
      reviewHint;
    const paused = `Goal paused: ${count}. ${tokens} cumulative tokens. ${reviewHint}`;
    notifyTerminal(ctx.ui, cause === "continuation_limit" ? limitReached : paused, "warning");
    return true;
  }

  commitPendingSafetyReset() {
    const result = stepGoalPolicy(this.activeGoal, { type: "restore_safety_epoch" });
    if (result.accepted) this.activeGoal = result.state;
  }

  resetActiveSafetyEpoch(ctx: StatusContext) {
    const goal = this.activeGoal;
    if (!stepGoalPolicy(goal, { type: "safety_pause" }).accepted || !goal) return false;
    this.activeGoal = resetGoalSafetyEpoch(goal);
    this.reclassifyAgentRunAsManual();
    this.persistGoal(this.activeGoal);
    this.updateStatus(ctx, this.activeGoal);
    return true;
  }

  finalizeSettledRecovery(ctx: StatusContext) {
    const recovery = this.goalRecovery;
    this.clearGoalRecovery();
    const goal = this.activeGoal;
    const decision = stepGoalPolicy(goal, {
      type: "finalize_recovery",
      recovery,
      goal,
      ownsWorkflow: this.ownsWorkflow(goal),
    });
    if (!decision.accepted || !goal || !recovery) return false;
    const details = recovery.errorMessage ? `: ${truncateNotification(recovery.errorMessage)}` : "";
    if (decision.action === "provider_wait") {
      const waitingGoal = this.enterGoalWait(ctx, goal.id, {
        reason: `Provider retries exhausted${details}`,
      });
      if (!waitingGoal) return false;
      notifyTerminal(
        ctx.ui,
        `Goal waiting after provider retries were exhausted${details}. ` +
          "Run /goal resume to retry. User input interrupts the wait.",
        "warning",
      );
      return true;
    }
    const stoppedGoal = this.stopActiveGoal(ctx, {
      kind: "retry_exhausted",
      expectedGoalId: goal.id,
      reason: `agent error after retries${details}`,
    });
    if (!stoppedGoal) return false;
    notifyTerminal(
      ctx.ui,
      `Goal blocked after agent error retries were exhausted${details}. ` +
        "Resolve the blocker or run /goal resume to retry.",
      "warning",
    );
    return true;
  }

  clearSettledSafetyTracking() {
    this.guardAbortGoalId = undefined;
    this.promptStep({ type: "settled" });
    this.clearAgentRun();
  }

  clearGoalRecoveryForGoal(goalId: string) {
    this.goalRunDecision({ type: "clear_recovery_for_goal", goalId });
  }

  isPiOwnedCompactionRetry(event: unknown, goalId: string) {
    const compaction = event as { reason?: unknown; willRetry?: unknown };
    return (
      this.goalRunDecision({
        type: "is_compaction_retry",
        goalId,
        reason: compaction.reason,
        willRetry: compaction.willRetry,
      }).value === true
    );
  }

  clearContinuationTracking() {
    this.clearContinuationDispatchTimer();
    this.promptStep({ type: "clear" });
  }

  clearPendingGoalPrompts() {
    this.promptStep({ type: "clear_prompts" });
  }

  ensureGoalContextContract(ctx: StatusContext, goal: ActiveGoal) {
    this.publishGoalContextContract(this.goalContextContractForPrompt(ctx, goal));
  }

  ensureInactiveGoalContextContract(ctx: StatusContext) {
    this.publishGoalContextContract(this.goalContextContractForPrompt(ctx));
  }

  private publishGoalContextContract(contract: GoalContextContract | undefined) {
    if (!contract) return;
    const previous = this.pendingGoalContract;
    const pending = { content: contract.content, publicationId: randomUUID() };
    this.pendingGoalContract = pending;
    const message = {
      ...contract,
      details: { ...contract.details, publicationId: pending.publicationId },
    };
    try {
      // Reserve before sending: a synchronous listener can re-enter publication. Pi does not
      // forward deferred custom-message events to extensions, so retire from saved entries.
      const sent = { ...message, details: { ...message.details, sentAt: Date.now() } };
      this.pi.sendMessage(sent, { triggerTurn: false });
    } catch (error) {
      if (this.pendingGoalContract === pending) this.pendingGoalContract = previous;
      throw error;
    }
  }

  goalContextContractForPrompt(ctx: StatusContext, goal?: ActiveGoal) {
    const { contextEntries, historyEntries } = goalContractEntries(ctx);
    const pending = this.pendingGoalContract;
    if (
      pending &&
      (hasGoalContractPublication(contextEntries, pending.publicationId) ||
        hasGoalContractPublication(historyEntries, pending.publicationId))
    ) {
      this.pendingGoalContract = undefined;
    }
    const expected = goal
      ? createGoalContextContract(this.promptContext(goal))
      : createInactiveGoalContextContract();
    // The queued tail supersedes saved history: saved A -> queued inactive -> A needs a new A.
    if (this.pendingGoalContract) {
      return this.pendingGoalContract.content === expected.content ? undefined : expected;
    }
    if (goal)
      return hasGoalContextContract(contextEntries, this.promptContext(goal))
        ? undefined
        : expected;
    const hasHistory =
      hasGoalContextContractHistory(contextEntries) ||
      hasGoalContextContractHistory(historyEntries);
    return !hasHistory || hasInactiveGoalContextContract(contextEntries) ? undefined : expected;
  }

  hasGoalContextContractHistory(ctx: StatusContext) {
    const { contextEntries, historyEntries } = goalContractEntries(ctx);
    return (
      hasGoalContextContractHistory(contextEntries) || hasGoalContextContractHistory(historyEntries)
    );
  }

  async sendOwnedGoalPrompt(
    ctx: StatusContext,
    goalId: string,
    prompt: string,
    resetSafetyEpoch = true,
    isCurrent?: () => boolean,
  ) {
    if (
      !this.promptStep({
        type: "owned_send",
        goalId,
        ownsWorkflow: this.ownsWorkflow(this.activeGoal),
      }).accepted
    )
      return false;
    const activation = this.activeGoal;
    const pending = this.rememberPendingGoalPrompt(goalId, prompt, resetSafetyEpoch);
    const current = () =>
      sameGoalActivation(activation, this.activeGoal) && (isCurrent?.() ?? true);
    const sent = await sendPrompt(this.pi, ctx, pending.prompt, current);
    if (
      !this.promptStep({
        type: "owned_sent",
        marker: pending.marker,
        sent,
        current: current(),
        ownsWorkflow: this.ownsWorkflow(this.activeGoal),
      }).accepted
    )
      return false;
    // A busy agent queues the prompt as a followUp, so before_agent_start cannot persist the
    // contract until the current run ends; until then every request would append it at the tail.
    if (ctx.isIdle?.() === false) this.ensureGoalContextContract(ctx, this.activeGoal!);
    return true;
  }

  cancelContinuationWork() {
    this.clearContinuationDispatchTimer();
    this.promptStep({ type: "cancel" });
  }

  recordSelfAbortedTurn() {
    this.selfAbortedTurn = true;
  }

  consumeSelfAbortedTurn() {
    const selfAborted = this.selfAbortedTurn;
    this.selfAbortedTurn = false;
    return selfAborted;
  }

  scheduleContinuationDispatch(ctx: StatusContext, goalId: string) {
    this.clearContinuationDispatchTimer();
    const generation = this.menuGeneration,
      activation = this.activeGoal;
    this.continuationDispatchTimer = setTimeout(() => {
      this.continuationDispatchTimer = undefined;
      if (!this.timerStillCurrent(generation, activation, goalId)) return;
      this.dispatchContinuationIfSettled(ctx);
    }, 0);
  }

  private clearContinuationDispatchTimer() {
    if (!this.continuationDispatchTimer) return;
    clearTimeout(this.continuationDispatchTimer);
    this.continuationDispatchTimer = undefined;
  }

  consumeCancelledGoalPrompt(prompt: string) {
    return this.promptStep({ type: "consume_cancelled_goal", prompt }).accepted;
  }

  consumeCancelledContinuationPrompt(prompt: string) {
    return this.promptStep({ type: "consume_cancelled_continuation", prompt }).accepted;
  }

  acceptOwnedInputBoundary(prompt: string) {
    return this.promptStep({ type: "boundary", prompt, fingerprint: inputFingerprint(prompt) })
      .accepted;
  }

  supersedeOwnedInputCollision(prompt: string) {
    const result = this.promptStep({
      type: "collision",
      prompt,
      fingerprint: inputFingerprint(prompt),
    });
    if (result.cancelTimer) this.clearContinuationDispatchTimer();
  }

  hasOwnedPromptBoundary(prompt: string) {
    return this.acceptOwnedInputBoundary(prompt);
  }

  consumeStaleOwnedGoalPrompt(prompt: string) {
    return this.promptStep({ type: "stale_goal", prompt, fingerprint: inputFingerprint(prompt) })
      .accepted;
  }

  noteQueuedNonGoalInput(prompt: string, behavior: "steer" | "followUp", resetSafetyEpoch = false) {
    this.promptStep({
      type: "queue_manual",
      pending: {
        behavior,
        fingerprint: inputFingerprint(prompt),
        resetSafetyEpoch,
      },
    });
  }

  consumeQueuedNonGoalInput(prompt: string, allowDeliveryFallback = true) {
    if (typeof prompt !== "string") return undefined;
    return this.promptStep({
      type: "consume_manual",
      fingerprint: inputFingerprint(prompt),
      allowDeliveryFallback,
    }).value as PendingNonGoalInput | undefined;
  }

  consumeQueuedNonGoalFollowUpForAgentStart() {
    return this.promptStep({ type: "start_manual_followup" }).accepted;
  }

  markContinuationStarted(prompt: string) {
    const result = this.promptStep({
      type: "start",
      prompt,
      fingerprint: inputFingerprint(prompt),
    });
    if (result.reason === "absent" || result.reason === "mismatch")
      this.clearContinuationDispatchTimer();
    return result.value as string | undefined;
  }

  private pendingLimitBoundary?: string;
  private policySignature?: string;
  private policyVersion = 0;
  /** Service-epoch scoped revision; accounting updates do not stale a limit editor. */
  get policyRevision() {
    this.trackPolicySignature(this.activeGoal);
    return this.policyVersion;
  }
  /** Bumps the policy version when the goal's limits or identity changed. */
  private trackPolicySignature(goal: ActiveGoal | undefined) {
    const signature = JSON.stringify([
      goal?.id,
      goal?.activationId,
      goal?.tokenBudget,
      goal?.continuationLimits,
      this.settings.continuationLimits,
    ]);
    if (signature === this.policySignature) return;
    this.policySignature = signature;
    this.policyVersion++;
  }
  get continuationLimits(): GoalContinuationLimits {
    return resolveGoalLimits(this.activeGoal?.continuationLimits, this.settings.continuationLimits);
  }
  updateGoalLimits(
    ctx: ExtensionContext,
    goalId: string,
    revision: number,
    tokenBudget: number | null,
    continuationLimits: Partial<GoalContinuationLimits>,
  ) {
    const goal = this.activeGoal;
    if (
      !stepGoalLifecycle(undefined, {
        type: "policy_revision",
        goal,
        goalId,
        revision,
        currentRevision: this.policyRevision,
      })
    ) {
      throw new Error("Goal identity or policy revision changed");
    }
    const validBudget =
      Number.isSafeInteger(tokenBudget) && tokenBudget! >= 1 && tokenBudget! <= MAX_TOKEN_BUDGET;
    if (tokenBudget !== null && !validBudget) throw new Error("Invalid token budget");
    if (continuationLimits === undefined) throw new Error("Explicit continuation limits required");
    validateGoalLimitOverrides(continuationLimits);
    const edited = stepGoalPolicy(goal, { type: "edit_limits", tokenBudget, continuationLimits });
    const next = edited.state!;
    this.persistGoal(next);
    this.activeGoal = next;
    this.pendingLimitBoundary = edited.pendingGoalId;
    // RPC handlers never abort a running tool. Enforce at the next turn boundary;
    // an idle/waiting engine is already at a safe boundary.
    if (ctx.isIdle()) this.enforceGoalLimitsAtBoundary(ctx);
    this.updateStatus(ctx, this.activeGoal!);
  }
  enforceGoalLimitsAtBoundary(ctx: StatusContext) {
    if (
      !stepGoalPolicy(this.activeGoal, {
        type: "limit_boundary",
        pendingGoalId: this.pendingLimitBoundary,
      }).accepted
    )
      return false;
    this.pendingLimitBoundary = undefined;
    return (
      this.limitActiveGoalForBudget(ctx, false) ||
      this.enforceAutomaticTurnLimit(ctx, true) ||
      this.enforceNoProgressLimit(ctx, true)
    );
  }

  markGoalSeen(goal: ActiveGoal | undefined = this.activeGoal) {
    this.modelSeenGoal = goal
      ? { id: goal.id, activationId: activationIdOf(goal)!, revision: goal.revision ?? 0 }
      : undefined;
  }

  /** Why a model call must not act on `goal`, or undefined. A rejection shows
   * the model the current state, so it counts as seen and a deliberate retry
   * goes through. */
  staleGoalReason(goal: ActiveGoal): string | undefined {
    const reason = stepGoalLifecycle(undefined, {
      type: "stale_revision",
      goal,
      seen: this.modelSeenGoal,
    });
    if (reason) this.markGoalSeen(goal);
    return reason;
  }

  persistGoal(goal: ActiveGoal) {
    if (
      !stepGoalLifecycle(undefined, {
        type: "retain_terminal_details",
        goal,
        terminalGoalId: this.terminalDetails?.goalId,
      })
    ) {
      this.clearTerminalDetails();
    }
    // Compare against the cached immutable record, not activeGoal. The session branch is
    // scanned only when a session is bound or replaced, never on each persist.
    const previous = this.persistedGoal;
    Object.assign(
      goal,
      stepGoalLifecycle(undefined, {
        type: "persist_revision",
        goal,
        previous,
        active: this.activeGoal,
        now: Date.now(),
      }),
    );
    const semanticChanged =
      !previous || goalSemanticSignature(previous) !== goalSemanticSignature(goal);
    if (semanticChanged) {
      appendGoalCheckpoint(this.pi, GOAL_STATE_ENTRY_TYPE, serializeGoalState(goal));
    } else if (goalAccountingSignature(previous) !== goalAccountingSignature(goal)) {
      appendGoalCheckpoint(this.pi, GOAL_ACCOUNTING_ENTRY_TYPE, {
        accounting: {
          id: goal.id,
          tokensUsed: goal.tokensUsed,
          timeUsedSeconds: goal.timeUsedSeconds,
          baselineTokens: goal.baselineTokens,
          activeStartedAt: goal.activeStartedAt,
          updatedAt: goal.updatedAt,
        },
      });
    }
    this.persistedGoal = structuredClone(goal);
    this.activeGoal = goal;
    this.trackPolicySignature(goal);
    this.pi.events.emit("pi:goal-progress", {});
    this.syncPrWatchers();
    const terminal = this.terminalDetails;
    this.publishGoalState(buildGoalStateSnapshot(goal, terminal?.summary, terminal?.reason));
  }

  clearPersistedGoal(cwd: string, clearedGoal?: ActiveGoal, reason = "goal cleared") {
    appendGoalCheckpoint(this.pi, GOAL_STATE_ENTRY_TYPE, serializeGoalState(undefined));
    this.persistedGoal = undefined;
    this.pi.events.emit("pi:goal-progress", {});
    if (clearedGoal) {
      this.publishGoalState({
        goalId: clearedGoal.id,
        activationId: clearedGoal.activationId ?? clearedGoal.id,
        status: "cleared",
        reason,
      });
    }
    this.clearTerminalDetails();
    clearLegacyPersistedGoal(cwd);
  }

  clearActiveGoal(ctx: StatusContext, reason = "goal cleared", releaseWorkflow = true) {
    this.clearActiveGoalState(ctx, reason, releaseWorkflow);
    this.ensureInactiveGoalContextContract(ctx);
  }

  clearCompletedGoal(ctx: StatusContext) {
    this.clearActiveGoalState(ctx, "goal cleared", true);
  }

  private clearActiveGoalState(ctx: StatusContext, reason: string, releaseWorkflow: boolean) {
    const clearedGoal = this.activeGoal;
    const archiveStatus = stepGoalLifecycle(undefined, {
      type: "archive",
      goal: clearedGoal,
      reason,
    });
    if (clearedGoal && archiveStatus) {
      try {
        archiveGoal(
          this.pi,
          clearedGoal,
          archiveStatus,
          this.terminalDetails?.goalId === clearedGoal.id
            ? (this.terminalDetails.summary ?? null)
            : null,
        );
      } catch {
        // Archiving is best-effort; it must never prevent clearing the active goal.
      }
    }
    this.clearGoalWaitTimer();
    this.cancelContinuationWork();
    this.clearGoalRecovery();
    this.clearBudgetWrapUp();
    this.clearStaleGoalToolCallBlock();
    this.activeGoal = undefined;
    this.legacyQueueState = undefined;
    this.clearPersistedGoal(ctx.cwd, clearedGoal, reason);
    ctx.ui.setStatus(STATUS_KEY, undefined);
    if (releaseWorkflow) this.releaseWorkflow();
    this.syncPrWatchers();
  }

  snapshotSettingsApplicationState(): GoalSettingsRuntimeSnapshot {
    return {
      settings: structuredClone(this.settings),
      activeGoal: this.activeGoal ? structuredClone(this.activeGoal) : undefined,
      legacyQueueState: this.legacyQueueState ? structuredClone(this.legacyQueueState) : undefined,
      legacyExperimentalGoalsSetting: this.legacyExperimentalGoalsSetting,
      continuationIntent: cloneIfSet(this.continuationIntent),
      continuationDelivery: cloneIfSet(this.continuationDelivery),
      goalRecovery: this.goalRecovery ? structuredClone(this.goalRecovery) : undefined,
      budgetWrapUp: this.budgetWrapUp ? structuredClone(this.budgetWrapUp) : undefined,
      guardAbortGoalId: this.guardAbortGoalId,
      staleGoalToolCallsBlocked: this.staleGoalToolCallsBlocked,
      cancelledContinuationMarkers: [...this.cancelledContinuationMarkers],
      terminalDetails: this.terminalDetails ? structuredClone(this.terminalDetails) : undefined,
    };
  }

  restoreSettingsApplicationState(snapshot: GoalSettingsRuntimeSnapshot) {
    if (
      !stepGoalLifecycle(undefined, {
        type: "rollback_settings",
        goal: snapshot.activeGoal,
        acquired: stepGoalLifecycle(undefined, { type: "is_active", goal: snapshot.activeGoal })
          ? this.acquireWorkflow()
          : false,
      })
    ) {
      throw new Error("another workflow became active before Goal settings could roll back");
    }
    this.settings = structuredClone(snapshot.settings);
    this.activeGoal = snapshot.activeGoal ? structuredClone(snapshot.activeGoal) : undefined;
    this.legacyQueueState = cloneIfSet(snapshot.legacyQueueState);
    this.legacyExperimentalGoalsSetting = snapshot.legacyExperimentalGoalsSetting;
    this.continuationIntent = cloneIfSet(snapshot.continuationIntent);
    this.continuationDelivery = snapshot.continuationDelivery
      ? structuredClone(snapshot.continuationDelivery)
      : undefined;
    this.goalRecovery = snapshot.goalRecovery ? structuredClone(snapshot.goalRecovery) : undefined;
    this.budgetWrapUp = snapshot.budgetWrapUp ? structuredClone(snapshot.budgetWrapUp) : undefined;
    this.guardAbortGoalId = snapshot.guardAbortGoalId;
    this.staleGoalToolCallsBlocked = snapshot.staleGoalToolCallsBlocked;
    this.cancelledContinuationMarkers = new Map(snapshot.cancelledContinuationMarkers);
    this.terminalDetails = cloneIfSet(snapshot.terminalDetails);
  }

  pauseGoalForUnavailableTools(ctx: StatusContext, abortTurn = true, recordUsage = true) {
    const goal = this.activeGoal;
    if (!stepGoalLifecycle(undefined, { type: "is_active", goal })) return false;
    const stoppedGoal = this.stopActiveGoal(ctx, {
      kind: "tools_unavailable",
      expectedGoalId: goal!.id,
      abortTurn,
      recordUsage,
    });
    if (!stoppedGoal) return false;
    notifyTerminal(
      ctx.ui,
      "Goal tools are unavailable, so the active goal was paused. " +
        "Restore the tools and run /goal resume.",
      "warning",
    );
    return true;
  }

  showCompletionStatus(ctx: StatusContext) {
    this.clearCompletionStatusTimer();
    ctx.ui.setStatus(STATUS_KEY, undefined);
  }

  clearCompletionStatusTimer() {
    if (!this.completionStatusTimer) return;
    clearTimeout(this.completionStatusTimer);
    this.completionStatusTimer = undefined;
  }

  private rememberPendingGoalPrompt(goalId: string, prompt: string, resetSafetyEpoch: boolean) {
    const marker = randomUUID();
    const ownedPrompt = appendGoalPromptMarker(prompt, marker);
    this.promptStep({
      type: "remember_goal",
      marker,
      pending: {
        goalId,
        activationId: this.activeGoal?.activationId ?? this.activeGoal?.id,
        resetSafetyEpoch,
        fingerprint: inputFingerprint(ownedPrompt),
        prompt: ownedPrompt,
      },
    });
    return { marker, prompt: ownedPrompt };
  }

  consumeOwnedGoalPrompt(prompt: string) {
    return this.promptStep({ type: "claim_goal", prompt, fingerprint: inputFingerprint(prompt) })
      .value as PendingGoalPrompt | undefined;
  }
}

export function createGoal(
  text: string,
  tokenBudget: number | undefined,
  baselineTokens: number,
  status: "active" | "paused" = "active",
): ActiveGoal {
  const record = createGoalRecord({ text, tokenBudget, baselineTokens, now: Date.now(), status });
  return record as ActiveGoal;
}

export function transitionGoal(goal: ActiveGoal, requestedStatus: GoalStatus): ActiveGoal {
  return transitionGoalRecord(goal, requestedStatus, Date.now());
}

export function sameGoalActivation(
  left: ActiveGoal | undefined,
  right: ActiveGoal | undefined,
): boolean {
  return stepGoalLifecycle(undefined, { type: "same_activation", left, right });
}

/** Goals created before activation IDs use their goal ID as the activation. */
function activationIdOf(goal: ActiveGoal | undefined): string | undefined {
  return goal?.activationId ?? goal?.id;
}

function cloneIfSet<T>(value: T | undefined): T | undefined {
  return value ? structuredClone(value) : undefined;
}

export function nextGoalInstance(goal: ActiveGoal): ActiveGoal {
  return stepGoalLifecycle(undefined, {
    type: "next_instance",
    goal,
    activationId: randomUUID(),
    now: Date.now(),
  });
}

export function editedGoalStatus(status: GoalStatus): GoalStatus {
  const result = stepGoalLifecycle({ status, tokensUsed: 0 }, { type: "edit" });
  if (!result.accepted) throw new Error("Goal edit rejected");
  return result.status;
}

export function incrementGoal(goal: ActiveGoal): ActiveGoal {
  return stepGoalPolicy(goal, { type: "increment_iteration", now: Date.now() }).state!;
}

export function formatFooterStatus(
  goal: ActiveGoal | undefined,
  limit: number | null,
  theme?: StatusContext["ui"]["theme"],
) {
  const text = formatStatus(goal, limit);
  if (!goal || text === undefined) return undefined;
  const tone = goal.status === "active" ? "success" : "warning";
  return theme?.fg(tone, text) ?? text;
}

export function formatStatus(
  goal: ActiveGoal | undefined,
  automaticTurnLimit: number | null = DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns,
) {
  if (!goal || goal.status === "complete") return undefined;
  // The footer is a compact execution indicator, never goal details.
  // Waiting keeps an active goal active; every stopped state uses the square.
  return goal.status === "active" ? "Goal ✓" : "Goal ■";
}

export function formatBudget(goal: ActiveGoal) {
  return `${formatTokenCount(goal.tokensUsed)}/${formatTokenCount(goal.tokenBudget ?? 0)}`;
}

export function goalSummary(
  goal: ActiveGoal,
  automaticTurnLimit: number | null = DEFAULT_GOAL_SETTINGS.continuationLimits.automaticTurns,
) {
  const summary = [
    `Goal: ${goal.text}`,
    `Status: ${goal.waiting ? "waiting" : goal.status}`,
    ...(goal.waiting
      ? [
          `Waiting: ${safeGoalMenuText(goal.waiting.reason, 1_000)}`,
          ...(goal.waiting.resumeAt === undefined
            ? []
            : [`Resume deadline: ${new Date(goal.waiting.resumeAt).toISOString()}`]),
        ]
      : []),
    `Iteration: ${goal.iteration}`,
    automaticTurnLimit === null
      ? `Automatic work: ${goal.automaticModelTurns} responses · Unlimited`
      : `Automatic work: ${goal.automaticModelTurns} of ${automaticTurnLimit} responses`,
    `Active elapsed: ${formatDuration(goal.timeUsedSeconds)}`,
    `Tokens: ${
      goal.tokenBudget === undefined ? formatTokenCount(goal.tokensUsed) : formatBudget(goal)
    }`,
  ];
  if (goal.safetyPauseCause) {
    summary.push(
      goal.safetyPauseCause === "continuation_limit"
        ? `Safety pause: automatic-work limit reached (${goal.automaticModelTurns} of ` +
            `${automaticTurnLimit ?? "Unlimited"} responses). ` +
            "Progress is saved. Open /goal to review and continue."
        : "Safety pause: no progress. Progress is saved. Open /goal to review and continue.",
    );
  }
  summary.push(`Commands: ${goalCommandHint(goal)}`);
  return summary.join("\n");
}

export function hasPendingMessages(ctx: StatusContext) {
  return ctx.hasPendingMessages?.() ?? false;
}

export function abortCurrentTurn(ctx: StatusContext) {
  try {
    ctx.abort?.();
  } catch {
    // Best effort: stale goal guards still prevent follow-on tool calls.
  }
}

export function blocksStaleGoalToolCalls(status: GoalStatus) {
  return (
    status === "paused" ||
    status === "blocked" ||
    status === "usage_limited" ||
    status === "budget_limited"
  );
}

export function isResumableGoalStatus(status: GoalStatus) {
  return blocksStaleGoalToolCalls(status);
}

export function stoppedStatusLabel(status: GoalStatus) {
  if (status === "usage_limited") return "usage-limited";
  if (status === "budget_limited") return "budget-limited";
  return status;
}

function inputFingerprint(prompt: unknown) {
  return createHash("sha256")
    .update(typeof prompt === "string" ? prompt : "", "utf8")
    .digest("hex");
}

function goalContractEntries(ctx: StatusContext) {
  const sessionManager = ctx.sessionManager as
    | {
        buildContextEntries?: () => unknown[];
        buildSessionContext?: () => { messages?: unknown[] };
        getBranch?: () => unknown[];
        getEntries?: () => unknown[];
      }
    | undefined;
  const historyEntries = sessionManager?.getBranch?.() ?? sessionManager?.getEntries?.() ?? [];
  return {
    contextEntries:
      sessionManager?.buildSessionContext?.().messages ??
      sessionManager?.buildContextEntries?.() ??
      historyEntries,
    historyEntries,
  };
}

async function sendPrompt(
  pi: ExtensionAPI,
  ctx: StatusContext,
  prompt: string,
  isCurrent?: () => boolean,
) {
  try {
    await pi.sendUserMessage(prompt, { deliverAs: "followUp" });
    return true;
  } catch (error) {
    if (!isCurrent || isCurrent()) {
      notifyWhenSessionAlive(ctx, `Goal prompt failed: ${formatError(error)}`, "error");
    }
    return false;
  }
}

// A delayed callback can outlive its session: after replacement or reload Pi
// throws a stale-context error from every ctx getter, so reporting through the
// dead session's UI must not turn into another throw inside a timer or a catch
// block.
function notifyWhenSessionAlive(
  ctx: StatusContext,
  message: string,
  level?: "info" | "warning" | "error",
) {
  try {
    notifyTerminal(ctx.ui, message, level);
  } catch (error) {
    if (!isStaleContextError(error)) throw error;
  }
}

function goalCommandHint(goal: ActiveGoal) {
  if (goal.waiting) {
    return "/goal resume, /goal edit <objective>, /goal pause, /goal clear";
  }
  if (goal.status === "active") {
    return "/goal edit <objective>, /goal pause, /goal clear";
  }
  if (isResumableGoalStatus(goal.status)) {
    return "/goal edit <objective>, /goal resume, /goal clear";
  }
  return "/goal edit <objective>, /goal clear";
}

function continuationMarker(goal: ActiveGoal) {
  return `${goal.id}:${goal.activationId ?? goal.id}:${goal.iteration}:${randomUUID()}`;
}

export type { AssistantMessageLike } from "./errors.js";
export {
  findFinalAssistantMessage,
  formatError,
  isGoalContextOverflow,
  isRetryableGoalInterruption,
  isUsageLimitedGoalInterruption,
  truncateNotification,
} from "./errors.js";
