import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { currentTokenTotal } from "./accounting.js";
import { notifyTerminal } from "./errors.js";
import {
  GOAL_CONTRACT_MESSAGE_TYPE,
  isGoalContextContract,
  reconcileGoalContextContract,
  reconcileInactiveGoalContextContract,
} from "./goal-contract.js";
import { extractContinuationMarker, extractGoalPromptMarker } from "./markers.js";
import { type ActiveGoal, loadGoalStateFromSession } from "./persistence.js";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type { GoalRunController } from "./run-protocol.js";
import {
  type AssistantMessageLike,
  abortCurrentTurn,
  blocksStaleGoalToolCalls,
  findFinalAssistantMessage,
  type GoalRuntime,
  GOAL_CONTINUATION_MESSAGE_TYPE,
  incrementGoal,
  isGoalContextOverflow,
  isRetryableGoalInterruption,
  isUsageLimitedGoalInterruption,
  resetGoalSafetyEpoch,
  STATUS_KEY,
  type StatusContext,
  truncateNotification,
} from "./runtime.js";
import { hasAssistantToolCall } from "./safety.js";
import { DEFAULT_GOAL_SETTINGS, readGoalSettings } from "./settings.js";

const REMOVED_QUEUE_SETTING_WARNING =
  "Ordered goal queue has been removed. Use /goal edit to reprioritize an active objective, or " +
  "start /goal <objectives> if no active goal exists.";
const REMOVED_PERSISTED_QUEUE_WARNING =
  "Ordered goal queue has been removed. Start /goal <objectives> to continue with one merged " +
  "objective, or use /goal clear to discard the old queue state.";

interface GoalLifecycleOptions {
  settingsPath?: string;
  restorePaused?: boolean;
}

function sessionIdFor(ctx: StatusContext): string | undefined {
  const session = ctx.sessionManager;
  if (!session || typeof session !== "object") return undefined;
  const getSessionId = Reflect.get(session, "getSessionId");
  if (typeof getSessionId !== "function") return undefined;
  const value = Reflect.apply(getSessionId, session, []);
  return typeof value === "string" && value ? value : undefined;
}

export function registerGoalLifecycle(
  pi: ExtensionAPI,
  runtime: GoalRuntime,
  runController: GoalRunController,
  options: GoalLifecycleOptions = {},
) {
  // Pi invalidates this module's ExtensionContext when the session is replaced
  // or reloaded, but detached prompts and queued emits can still invoke these
  // handlers afterward. After session_shutdown every ctx getter throws a stale
  // context error, so late handlers must return before touching ctx. The flag
  // starts true so handlers keep working on runners where session_start was
  // never emitted (for example late extension loading).
  let sessionActive = true;
  let lifecycleGeneration = 0;
  let lifecycleAbort = new AbortController();
  const createSessionGuard = (ctx: StatusContext) => {
    const generation = lifecycleGeneration;
    const sessionId = sessionIdFor(ctx);
    const signal = lifecycleAbort.signal;
    return () => {
      if (
        !sessionActive ||
        signal.aborted ||
        generation !== lifecycleGeneration ||
        !sessionId ||
        sessionIdFor(ctx) !== sessionId
      )
        throw new Error("Goal session changed during merged worktree cleanup");
    };
  };
  runtime.mergedWorktreeGuard = createSessionGuard;
  runtime.mergedWorktreeSignal = () => lifecycleAbort.signal;
  const retryMergedWorktrees = (ctx: StatusContext) => {
    void Promise.resolve(
      runtime.retryMergedWorktrees?.(ctx, createSessionGuard(ctx), lifecycleAbort.signal),
    ).catch(() => undefined);
  };
  pi.on("session_start", async (event, ctx) => {
    lifecycleAbort.abort(new DOMException("Goal session replaced", "AbortError"));
    lifecycleAbort = new AbortController();
    sessionActive = true;
    lifecycleGeneration += 1;
    runtime.bindWorkflowSession(ctx.sessionManager);
    runtime.replaceMenuSession();
    runtime.clearCompletionStatusTimer();
    runtime.clearContinuationTracking();
    runtime.clearGoalWaitTimer();
    runtime.clearPendingGoalPrompts();
    runtime.clearAgentRun();
    runtime.guardAbortGoalId = undefined;
    runtime.clearGoalRecovery();
    runtime.clearBudgetWrapUp();
    runtime.clearStaleGoalToolCallBlock();
    runtime.legacyQueueState = undefined;
    runtime.legacyExperimentalGoalsSetting = false;
    runtime.clearTerminalDetails();
    const settingsResult = readGoalSettings(options.settingsPath);
    const loaded = loadGoalStateFromSession(ctx);
    runtime.settings =
      settingsResult.kind === "loaded" ? settingsResult.settings : DEFAULT_GOAL_SETTINGS;
    runtime.settingsLoadIssue = settingsResult.kind === "invalid" ? settingsResult : undefined;
    runtime.activeGoal = undefined;
    runtime.legacyQueueState = loaded.legacyQueueState;
    runtime.legacyExperimentalGoalsSetting =
      settingsResult.kind !== "invalid" && settingsResult.legacyExperimentalGoals;
    runController.bindSession(ctx);

    if (settingsResult.kind === "invalid") {
      notifyTerminal(
        ctx.ui,
        `pi-goal settings ignored: ${settingsResult.reason}. Using default settings.`,
        "warning",
      );
    }
    if (runtime.legacyExperimentalGoalsSetting && !runtime.legacyQueueState) {
      notifyTerminal(ctx.ui, REMOVED_QUEUE_SETTING_WARNING, "warning");
    }

    const startupRestore = lifecycleStep(undefined, {
      type: "restore",
      event: {
        type: "startup-initial",
        restorePaused: options.restorePaused === true,
        reason: event.reason,
        goalStatus: loaded.goal?.status,
      },
    });
    if (startupRestore === "metadata_only") {
      // Dedicated child startup is metadata-only. In particular, never install
      // an active contract or wait timer before the authenticated parent Resume.
      runtime.cancelContinuationWork();
      runtime.clearGoalWaitTimer();
      runtime.clearPendingGoalPrompts();
      const restoredGoal = { ...loaded.goal! };
      if (lifecycleStep(undefined, { type: "is_active", goal: restoredGoal })) {
        // A crash can persist assistant usage after the last goal-state entry.
        // Reconcile that history before pausing without acquiring ownership or
        // installing an active contract/timer. Never reduce an existing total.
        runtime.recordGoalUsage(restoredGoal, ctx, false);
      }
      runtime.activeGoal = lifecycleStep(undefined, {
        type: "restore",
        event: {
          type: "startup-pause",
          goal: restoredGoal,
          now: Date.now(),
          metadataOnly: true,
          minimumTokensUsed: loaded.goal!.tokensUsed,
        },
      });
      runtime.persistGoal(runtime.activeGoal);
      runtime.ensureInactiveGoalContextContract(ctx);
      runtime.updateStatus(ctx, runtime.activeGoal);
      retryMergedWorktrees(ctx);
      return;
    }

    if (startupRestore === "acquire_workflow") {
      const restoredGoal = loaded.goal!;
      const admission = lifecycleStep(undefined, {
        type: "restore",
        event: { type: "startup-workflow", acquired: runtime.acquireWorkflow() },
      });
      if (admission === "workflow_conflict") {
        runtime.activeGoal = lifecycleStep(undefined, {
          type: "restore",
          event: {
            type: "startup-pause",
            goal: restoredGoal,
            now: Date.now(),
            metadataOnly: false,
          },
        });
        runtime.persistGoal(runtime.activeGoal);
        runtime.ensureInactiveGoalContextContract(ctx);
        runtime.updateStatus(ctx, runtime.activeGoal);
        notifyTerminal(
          ctx.ui,
          "Goal was paused during restore because another workflow is active in this session. " +
            "Resume it after the other workflow ends.",
          "warning",
        );
        retryMergedWorktrees(ctx);
        return;
      }
      runtime.activeGoal = restoredGoal;
      if (runtime.activeGoal.safetyResetPending) {
        // Resume/edit activation is persisted before its owned prompt starts. A
        // reload must commit that promised reset before enforcing the old limits.
        runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
      }
      runtime.recordGoalUsage(runtime.activeGoal, ctx);
      if (runtime.limitActiveGoalForBudget(ctx, false)) return;
      if (runtime.enforceAutomaticTurnLimit(ctx, false) || runtime.enforceNoProgressLimit(ctx)) {
        return;
      }
      const toolsDisposition = lifecycleStep(undefined, {
        type: "restore",
        event: { type: "startup-tools", available: runtime.goalToolsAvailable() },
      });
      if (toolsDisposition === "pause_unavailable_tools") {
        runtime.pauseGoalForUnavailableTools(ctx, false);
        return;
      }
      runtime.persistGoal(runtime.activeGoal);
      if (!runtime.ownsWorkflow(runtime.activeGoal)) return;
      const restoredGoalId = runtime.activeGoal.id;
      runtime.ensureGoalContextContract(ctx, runtime.activeGoal);
      if (
        !lifecycleStep(undefined, {
          type: "active_goal_id",
          goalId: restoredGoalId,
          active: runtime.activeGoal,
          owner: runtime.ownsWorkflow(runtime.activeGoal),
        })
      ) {
        return;
      }
      runtime.updateStatus(ctx, runtime.activeGoal);
      runtime.restoreGoalWaitTimer(ctx);
      retryMergedWorktrees(ctx);
      if (options.restorePaused && event.reason === "reload" && !runtime.activeGoal.waiting) {
        runtime.requestContinuation(runtime.activeGoal);
        runtime.scheduleContinuationDispatch(ctx, runtime.activeGoal.id);
      }
      return;
    }

    runtime.activeGoal = loaded.goal;
    if (runtime.legacyQueueState) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      notifyTerminal(ctx.ui, REMOVED_PERSISTED_QUEUE_WARNING, "warning");
      return;
    }
    if (runtime.activeGoal) {
      runtime.persistGoal(runtime.activeGoal);
      runtime.ensureInactiveGoalContextContract(ctx);
      runtime.updateStatus(ctx, runtime.activeGoal);
    } else {
      runtime.ensureInactiveGoalContextContract(ctx);
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
    retryMergedWorktrees(ctx);
  });

  pi.on("session_tree", (_event, ctx) => {
    if (!sessionActive) return;
    lifecycleAbort.abort(new DOMException("Goal context replaced", "AbortError"));
    lifecycleAbort = new AbortController();
    lifecycleGeneration += 1;
    // History navigation is not authorization to replay autonomous work. Revoke
    // the old branch's leases before reading the selected branch's record.
    const previousGoal = runtime.activeGoal;
    runtime.replaceMenuSession();
    runtime.clearGoalWaitTimer();
    runtime.cancelContinuationWork();
    runtime.clearPendingGoalPrompts();
    runtime.clearGoalRecovery();
    runtime.clearBudgetWrapUp();
    runtime.releaseWorkflow();
    runtime.activeGoal = undefined;
    runtime.beginAgentRun(null, undefined);
    runtime.guardAbortGoalId = undefined;
    runtime.legacyQueueState = undefined;
    if (!ctx.isIdle()) abortCurrentTurn(ctx);
    try {
      const loaded = loadGoalStateFromSession(ctx);
      runtime.legacyQueueState = loaded.legacyQueueState;
      const navigationPlan = lifecycleStep(undefined, {
        type: "restore",
        event: { type: "navigation-plan", loaded },
      });
      if (navigationPlan.goal) {
        const navigation = lifecycleStep(undefined, {
          type: "restore",
          event: {
            type: "navigate",
            loaded,
            previousGoal,
            activationId: randomUUID(),
            now: Date.now(),
          },
        });
        // Keep accounting, safety counters, task IDs and stopped states intact.
        runtime.persistGoal(navigation.goal!);
        runtime.blockStaleGoalToolCalls();
        runtime.updateStatus(ctx, navigation.goal!);
      } else {
        runtime.clearStaleGoalToolCallBlock();
        ctx.ui.setStatus(STATUS_KEY, undefined);
      }
      runtime.ensureInactiveGoalContextContract(ctx);
    } catch (error) {
      // Leave malformed history untouched and fail closed rather than guessing
      // an association or continuing execution from the previously viewed branch.
      runtime.activeGoal = undefined;
      runtime.blockStaleGoalToolCalls();
      notifyTerminal(
        ctx.ui,
        `Goal branch restore failed: ${error instanceof Error ? error.message : String(error)}`,
        "warning",
      );
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    sessionActive = false;
    lifecycleAbort.abort(new DOMException("Goal session shut down", "AbortError"));
    lifecycleGeneration += 1;
    const shutdownSession = ctx.sessionManager;
    runController.unbindSession();
    runtime.closeMenuSession();
    runtime.clearGoalWaitTimer();
    runtime.prWatchers.stopAll();
    if (runtime.activeGoal) {
      if (lifecycleStep(undefined, { type: "is_active", goal: runtime.activeGoal })) {
        runtime.recordGoalUsage(runtime.activeGoal, ctx, false);
      }
      runtime.persistGoal(runtime.activeGoal);
    }
    runtime.clearContinuationTracking();
    runtime.clearPendingGoalPrompts();
    runtime.clearAgentRun();
    runtime.guardAbortGoalId = undefined;
    runtime.clearGoalRecovery();
    runtime.clearBudgetWrapUp();
    runtime.clearStaleGoalToolCallBlock();
    runtime.activeGoal = undefined;
    runtime.legacyQueueState = undefined;
    runtime.legacyExperimentalGoalsSetting = false;
    ctx.ui.setStatus(STATUS_KEY, undefined);
    runtime.clearCompletionStatusTimer();
    runtime.clearTerminalDetails();
    runtime.releaseWorkflow();
    runtime.unbindWorkflowSession(shutdownSession);
  });

  pi.on("session_before_compact", (event, ctx) => {
    if (!sessionActive) return;
    if (runtime.activeGoal?.status === "budget_limited") {
      if ((event as { willRetry?: boolean }).willRetry === true) return { cancel: true as const };
      return;
    }
    if (!runtime.ownsWorkflow(runtime.activeGoal)) return;
    if (!runtime.recordGoalUsage(runtime.activeGoal!, ctx)) return;
    runtime.cancelContinuationWork();
    runtime.persistGoal(runtime.activeGoal);
    runtime.updateStatus(ctx, runtime.activeGoal);
    if (runtime.limitActiveGoalForBudget(ctx, false)) return { cancel: true as const };
  });

  pi.on("session_compact", async (event, ctx) => {
    if (!sessionActive) return;
    if (!runtime.ownsWorkflow(runtime.activeGoal)) {
      runtime.clearGoalRecovery();
      runtime.ensureInactiveGoalContextContract(ctx);
      return;
    }

    const restoredState = loadGoalStateFromSession(ctx);
    if (
      lifecycleStep(undefined, {
        type: "same_activation",
        left: restoredState.goal,
        right: runtime.activeGoal,
      })
    ) {
      runtime.activeGoal = restoredState.goal;
    }
    const usageRecorded = runtime.recordGoalUsage(runtime.activeGoal, ctx);
    if (usageRecorded) {
      runtime.persistGoal(runtime.activeGoal);
      runtime.updateStatus(ctx, runtime.activeGoal);
    }
    if (runtime.limitActiveGoalForBudget(ctx, false)) return;
    const compactedGoalId = runtime.activeGoal.id;
    runtime.ensureGoalContextContract(ctx, runtime.activeGoal);
    if (
      !lifecycleStep(undefined, {
        type: "active_goal_id",
        goalId: compactedGoalId,
        active: runtime.activeGoal,
        owner: runtime.ownsWorkflow(runtime.activeGoal),
      })
    ) {
      return;
    }
    if (!usageRecorded) return;

    const wasPiRetry = runtime.isPiOwnedCompactionRetry(event, runtime.activeGoal.id);
    if (wasPiRetry) return;
    runtime.clearGoalRecoveryForGoal(runtime.activeGoal.id);
    runtime.requestContinuation(runtime.activeGoal);
    // Pi emits session_compact before it clears its manual-compaction controller,
    // so sendUserMessage still rejects inside this hook even when ctx reports idle.
    // Defer one task; threshold compaction retains the intent for agent_settled
    // when Pi is still busy.
    runtime.scheduleContinuationDispatch(ctx, runtime.activeGoal.id);
  });

  pi.on("input", (event, ctx) => {
    if (!sessionActive) return;
    if (event.source === "extension") {
      if (
        runtime.consumeCancelledGoalPrompt(event.text) ||
        runtime.consumeCancelledContinuationPrompt(event.text) ||
        runtime.consumeStaleOwnedGoalPrompt(event.text)
      ) {
        return { action: "handled" as const };
      }
      // Streaming input is queued before its model work starts. Keep owned
      // markers pending for message_start, and track non-goal delivery mode so a
      // steer cannot consume a later follow-up's cleanup protection.
      if (runtime.acceptOwnedInputBoundary(event.text)) return;
      runtime.supersedeOwnedInputCollision(event.text);
      if (event.streamingBehavior === "steer" || event.streamingBehavior === "followUp") {
        runtime.noteQueuedNonGoalInput(event.text, event.streamingBehavior);
      }
      runtime.clearGoalRecovery();
      return;
    }
    if (/^\/goal(?:\s|$)/u.test(event.text.trimStart())) return;
    if (event.streamingBehavior === "followUp") {
      runtime.noteQueuedNonGoalInput(event.text, "followUp", true);
      return;
    }
    if (event.streamingBehavior === "steer") {
      runtime.noteQueuedNonGoalInput(event.text, "steer");
    }
    runtime.clearGoalRecovery();
    runtime.clearBudgetWrapUp();
    runtime.clearStaleGoalToolCallBlock();
    runtime.resetActiveSafetyEpoch(ctx);
  });

  pi.on("message_start", (event, ctx) => {
    if (!sessionActive) return;
    const message = event.message as { role?: unknown; content?: unknown };
    if (
      message.role === "assistant" &&
      runtime.activeGoal?.status === "paused" &&
      runtime.guardAbortGoalId === runtime.activeGoal.id
    ) {
      abortCurrentTurn(ctx);
      return;
    }
    if (message.role === "custom") {
      if (Reflect.get(message, "customType") === GOAL_CONTRACT_MESSAGE_TYPE) return;
      if (Reflect.get(message, "customType") === GOAL_CONTINUATION_MESSAGE_TYPE) {
        const prompt = typeof message.content === "string" ? message.content : "";
        if (runtime.consumeCancelledContinuationPrompt(prompt)) {
          abortCurrentTurn(ctx);
          return;
        }
        const goalId = runtime.markContinuationStarted(prompt);
        if (
          !goalId ||
          runtime.activeGoal?.id !== goalId ||
          !runtime.ownsWorkflow(runtime.activeGoal)
        ) {
          abortCurrentTurn(ctx);
          return;
        }
        runtime.beginAgentRun(goalId, "automatic");
        return;
      }
      if (runtime.isActiveBudgetWrapUpMessage(message)) return;
      if (runtime.activeGoal?.waiting)
        runtime.clearGoalWait(ctx, runtime.activeGoal.id, {
          reason: "custom_message",
          customType: String(Reflect.get(message, "customType") ?? "").slice(0, 128),
        });
      if (runtime.guardAbortGoalId === runtime.activeGoal?.id) {
        runtime.guardAbortGoalId = undefined;
      }
      beginNonGoalFollowUp(ctx, false);
      return;
    }
    if (message.role !== "user") return;
    const prompt = Array.isArray(message.content)
      ? message.content
          .filter(
            (part) => part && typeof part === "object" && Reflect.get(part, "type") === "text",
          )
          .map((part) => Reflect.get(part as object, "text"))
          .filter((text): text is string => typeof text === "string")
          .join("\n")
      : typeof message.content === "string"
        ? message.content
        : "";
    const ownedPrompt = runtime.consumeOwnedGoalPrompt(prompt);
    const ownedPromptBoundary = runtime.hasOwnedPromptBoundary(prompt);
    const queuedNonGoalInput = runtime.consumeQueuedNonGoalInput(prompt, !ownedPromptBoundary);
    if (!ownedPrompt) {
      if (
        !ownedPromptBoundary &&
        !extractGoalPromptMarker(prompt) &&
        !extractContinuationMarker(prompt) &&
        runtime.activeGoal?.waiting
      ) {
        runtime.clearGoalWait(ctx, runtime.activeGoal.id, { reason: "user_input" });
      }
      if (queuedNonGoalInput?.behavior === "followUp") {
        beginNonGoalFollowUp(ctx, queuedNonGoalInput.resetSafetyEpoch);
      }
      return;
    }
    if (
      runtime.activeGoal?.id !== ownedPrompt.goalId ||
      !runtime.ownsWorkflow(runtime.activeGoal)
    ) {
      return;
    }
    if (runtime.agentRunGoalId !== undefined && runtime.agentRunGoalId !== ownedPrompt.goalId) {
      runtime.activeGoal.baselineTokens = Math.max(
        0,
        currentTokenTotal(ctx) - runtime.activeGoal.tokensUsed,
      );
    }
    runtime.beginAgentRun(ownedPrompt.goalId, "manual");
    if (ownedPrompt.resetSafetyEpoch) {
      runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
    }
    runtime.persistGoal(runtime.activeGoal);
    runtime.updateStatus(ctx, runtime.activeGoal);
  });

  pi.on("context", (event, ctx) => {
    if (!sessionActive) return;
    const keptMessages = event.messages.filter((message) =>
      runtime.keepBudgetWrapUpMessage(message),
    );
    const hasGoalContractHistory =
      keptMessages.some(isGoalContextContract) || runtime.hasGoalContextContractHistory(ctx);
    const messages =
      runtime.activeGoal?.status === "active" && runtime.ownsWorkflow(runtime.activeGoal)
        ? reconcileGoalContextContract(keptMessages, runtime.activeGoal)
        : hasGoalContractHistory
          ? reconcileInactiveGoalContextContract(keptMessages)
          : keptMessages;
    if (
      runtime.activeGoal?.status === "paused" &&
      runtime.guardAbortGoalId === runtime.activeGoal.id
    ) {
      // A current custom follow-up clears the guard at message_start. Otherwise,
      // context transformation aborts before the provider adapter receives the signal.
      abortCurrentTurn(ctx);
    }
    if (messages !== keptMessages || keptMessages.length !== event.messages.length) {
      return { messages: messages as typeof event.messages };
    }
  });

  pi.on("tool_call", (event, ctx) => {
    if (!sessionActive) return;
    runtime.markAgentToolAttempted();
    if (
      runtime.activeGoal?.status === "budget_limited" &&
      runtime.budgetWrapUp?.goalId === runtime.activeGoal.id &&
      event.toolName !== "goal_complete"
    ) {
      // A blocked tool result would normally trigger another model call. Abort the
      // wrap-up instead so a tool-seeking model cannot create an unbounded loop.
      abortCurrentTurn(ctx);
      return {
        block: true,
        reason: "Goal token budget is exhausted. Only goal_complete is allowed during wrap-up.",
      };
    }
    if (!runtime.staleGoalToolCallsBlocked) return;
    if (!runtime.activeGoal || !blocksStaleGoalToolCalls(runtime.activeGoal.status)) {
      runtime.clearStaleGoalToolCallBlock();
      return;
    }
    // A blocked tool result would normally trigger another model call. Abort the
    // current turn so a tool-seeking model cannot create an unbounded loop that
    // burns provider quota while the goal is stopped.
    abortCurrentTurn(ctx);
    return {
      block: true,
      reason: "Blocked stale /goal tool call after the goal stopped or was interrupted.",
    };
  });

  pi.on("tool_execution_end", (_event, ctx) => {
    if (!sessionActive) return;
    if (
      runtime.activeGoal?.status === "budget_limited" &&
      runtime.budgetWrapUp?.goalId === runtime.activeGoal.id &&
      !runtime.budgetWrapUp.delivered
    ) {
      runtime.queueBudgetWrapUp(ctx, runtime.activeGoal);
      return;
    }
    if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
      return;
    }

    // AgentSession persists assistant message_end before tool execution events,
    // so the completed assistant call's usage is authoritative at this boundary.
    if (!runtime.recordGoalUsage(runtime.activeGoal, ctx)) return;
    runtime.persistGoal(runtime.activeGoal);
    runtime.updateStatus(ctx, runtime.activeGoal);
    if (runtime.limitActiveGoalForBudget(ctx, true)) return;
    if (!runtime.goalToolsAvailable()) runtime.pauseGoalForUnavailableTools(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Custom runs use message_start to establish non-goal ownership.
    // Pi 1.0 emits this hook only for user prompts; older runtimes tagged custom runs.
    if (!sessionActive) return;
    const startMessage = Reflect.get(event, "message");
    const customContinuation =
      Reflect.get(event, "messageType") === "custom" &&
      startMessage !== null &&
      typeof startMessage === "object" &&
      Reflect.get(startMessage, "customType") === GOAL_CONTINUATION_MESSAGE_TYPE;
    if (Reflect.get(event, "messageType") === "custom" && !customContinuation) return;
    const customContent = customContinuation ? Reflect.get(startMessage, "content") : undefined;
    const prompt = customContinuation
      ? typeof customContent === "string"
        ? customContent
        : ""
      : event.prompt;
    runtime.clearAgentRun();
    // Pi-owned retries emit agent_start directly. Reaching a normal prompt
    // boundary means cleanup no longer owns the next run, so the hard-cap guard
    // must not abort it.
    if (runtime.guardAbortGoalId) runtime.guardAbortGoalId = undefined;
    const goalPrompt = runtime.consumeOwnedGoalPrompt(prompt);
    const goalPromptGoalId = goalPrompt?.goalId;
    const continuationGoalId = goalPromptGoalId
      ? undefined
      : runtime.markContinuationStarted(prompt);
    if (
      customContinuation &&
      (!continuationGoalId ||
        runtime.activeGoal?.id !== continuationGoalId ||
        !runtime.ownsWorkflow(runtime.activeGoal))
    ) {
      runtime.consumeCancelledContinuationPrompt(prompt);
      return abortCurrentTurn(ctx);
    }
    const ownedPromptGoalId = goalPromptGoalId ?? continuationGoalId;
    const ownedPromptBoundary = runtime.hasOwnedPromptBoundary(prompt);
    if (
      !ownedPromptGoalId &&
      !ownedPromptBoundary &&
      (extractGoalPromptMarker(prompt) || extractContinuationMarker(prompt))
    ) {
      runtime.beginAgentRun(null, undefined);
      return abortCurrentTurn(ctx);
    }
    const activeBudgetWrapUp = runtime.hasActiveBudgetWrapUp();
    const activeGoalRecovery = runtime.hasActiveGoalRecovery();
    const queuedNonGoalInput = activeBudgetWrapUp
      ? undefined
      : runtime.consumeQueuedNonGoalInput(
          prompt,
          !activeGoalRecovery && ownedPromptGoalId === undefined && !ownedPromptBoundary,
        );
    if (queuedNonGoalInput?.behavior === "followUp") {
      beginNonGoalFollowUp(ctx, queuedNonGoalInput.resetSafetyEpoch);
    }
    // Unlike a busy steer, this hook admits a fresh user-prompt run. Stopped
    // Goal cleanup no longer owns an unmarked, non-automation prompt (including
    // idle human prompts delivered through ExtensionAPI.sendUserMessage).
    // Marker tombstones remain excluded after their pending ownership is gone.
    if (
      !ownedPromptGoalId &&
      !ownedPromptBoundary &&
      !extractGoalPromptMarker(prompt) &&
      !extractContinuationMarker(prompt) &&
      !activeGoalRecovery &&
      !runtime.budgetWrapUp &&
      queuedNonGoalInput?.behavior !== "steer"
    ) {
      runtime.clearStaleGoalToolCallBlock();
      if (runtime.activeGoal?.waiting)
        runtime.clearGoalWait(ctx, runtime.activeGoal.id, { reason: "user_input" });
    }
    if (!ownedPromptGoalId && !ownedPromptBoundary) {
      runtime.supersedeOwnedInputCollision(prompt);
    }
    if (runtime.activeGoal?.status === "active" && !runtime.ownsWorkflow(runtime.activeGoal)) {
      runtime.cancelContinuationWork();
      runtime.clearGoalRecovery();
      abortCurrentTurn(ctx);
      return;
    }
    const runOrigin = continuationGoalId
      ? "automatic"
      : activeGoalRecovery && runtime.goalRecovery?.automaticOwner
        ? "automatic"
        : "manual";
    if (activeBudgetWrapUp && runtime.activeGoal) {
      runtime.beginAgentRun(runtime.activeGoal.id, "manual");
      return goalContractBoundaryResult(ctx);
    }
    if (ownedPromptGoalId && ownedPromptGoalId !== runtime.activeGoal?.id) {
      runtime.beginAgentRun(ownedPromptGoalId, runOrigin);
      if (runtime.activeGoal?.status === "active" && !runtime.goalToolsAvailable()) {
        runtime.pauseGoalForUnavailableTools(ctx, false);
      }
      abortCurrentTurn(ctx);
      return;
    }
    if (runtime.activeGoal?.status !== "active" || !runtime.ownsWorkflow(runtime.activeGoal)) {
      return goalContractBoundaryResult(ctx);
    }
    runtime.beginAgentRun(runtime.activeGoal.id, runOrigin);
    if (!runtime.goalToolsAvailable()) {
      runtime.pauseGoalForUnavailableTools(ctx, ownedPromptGoalId !== undefined);
      return goalContractBoundaryResult(ctx);
    }
    if (goalPrompt?.resetSafetyEpoch && goalPromptGoalId === runtime.activeGoal.id) {
      runtime.activeGoal = resetGoalSafetyEpoch(runtime.activeGoal);
      runtime.persistGoal(runtime.activeGoal);
      runtime.updateStatus(ctx, runtime.activeGoal);
    }
    return goalContractBoundaryResult(ctx, runtime.activeGoal);
  });

  pi.on("agent_start", (_event, _ctx) => {
    if (!sessionActive) return;
    const activeGoal = runtime.activeGoal;
    if (
      activeGoal &&
      runtime.guardAbortGoalId === activeGoal.id &&
      activeGoal.status === "paused"
    ) {
      if (runtime.consumeQueuedNonGoalFollowUpForAgentStart()) {
        runtime.guardAbortGoalId = undefined;
        runtime.clearStaleGoalToolCallBlock();
        runtime.beginAgentRun(null, undefined);
      }
      // Unknown runs defer cleanup until their message/context boundary: custom
      // follow-ups have no input event, while bare recovery is aborted pre-provider.
      return;
    }
    runtime.beginRecoveryRunIfNeeded();
  });

  pi.on("turn_end", (event, ctx) => {
    if (!sessionActive) return;
    runtime.recordAutomaticTurn(ctx, event.message);
    runtime.enforceGoalLimitsAtBoundary(ctx);
    // Terminal Goal tools transition state synchronously, but their inactive contract
    // must wait until Pi has persisted the real tool result at this turn boundary.
    if (runtime.activeGoal?.status !== "active") {
      runtime.ensureInactiveGoalContextContract(ctx);
    }
  });

  pi.on("agent_end", (event, ctx) => {
    if (!sessionActive) return;
    // Error/abort paths may end without another turn_end; tools have settled here.
    runtime.enforceGoalLimitsAtBoundary(ctx);
    const run = runtime.finishAgentRun();
    if (
      !lifecycleStep(undefined, {
        type: "ended_run",
        goalId: run.goalId,
        activationId: run.activationId,
        active: runtime.activeGoal,
      })
    )
      return;
    if (!runtime.canRecordGoalUsage() && !runtime.hasActiveBudgetWrapUp()) return;
    if (
      runtime.activeGoal.status === "budget_limited" &&
      runtime.budgetWrapUp?.goalId === runtime.activeGoal.id
    ) {
      runtime.recordGoalUsage(runtime.activeGoal, ctx);
      runtime.persistGoal(runtime.activeGoal);
      runtime.updateStatus(ctx, runtime.activeGoal);
      runtime.clearBudgetWrapUp();
      return;
    }
    if (!runtime.ownsWorkflow(runtime.activeGoal)) return;

    const goalId = runtime.activeGoal!.id;
    const alreadyAwaitingContinuation = runtime.hasContinuationWorkForGoal(goalId);
    const finalAssistant = findFinalAssistantMessage(event.messages);

    if (!alreadyAwaitingContinuation) runtime.activeGoal = incrementGoal(runtime.activeGoal);
    runtime.recordGoalUsage(runtime.activeGoal, ctx);

    const stopDecision = lifecycleStep(undefined, {
      type: "restore",
      event: {
        type: "stop-cause",
        stopReason: finalAssistant?.stopReason,
        errorMessage: finalAssistant?.errorMessage,
        retryable: finalAssistant ? isRetryableGoalInterruption(finalAssistant) : false,
        usageLimited: finalAssistant ? isUsageLimitedGoalInterruption(finalAssistant) : false,
        contextOverflow: finalAssistant ? isGoalContextOverflow(finalAssistant) : false,
      },
    });
    if (stopDecision.action === "pause" && finalAssistant) {
      runtime.clearGoalRecoveryForGoal(goalId);
      stopGoalAfterAgentEnd(ctx, runtime.activeGoal, finalAssistant, stopDecision.status!);
      return;
    }

    if (stopDecision.action === "retry" && finalAssistant) {
      if (run.origin === "automatic" && runtime.enforceAutomaticTurnLimit(ctx, true)) return;
      if (runtime.limitActiveGoalForBudget(ctx, false)) return;
      if (!runtime.goalToolsAvailable()) {
        runtime.pauseGoalForUnavailableTools(ctx);
        return;
      }
      runtime.goalRecovery = {
        goalId,
        activationId: runtime.activeGoal.activationId ?? runtime.activeGoal.id,
        kind: stopDecision.recoveryKind!,
        automaticOwner: run.origin === "automatic",
        errorMessage: finalAssistant.errorMessage,
      };
      runtime.cancelContinuationWork();
      runtime.persistGoal(runtime.activeGoal);
      runtime.updateStatus(ctx, runtime.activeGoal);
      return;
    }

    if (stopDecision.action === "stop" && finalAssistant) {
      runtime.clearGoalRecoveryForGoal(goalId);
      stopGoalAfterAgentEnd(ctx, runtime.activeGoal, finalAssistant, stopDecision.status!);
      return;
    }

    runtime.clearGoalRecoveryForGoal(goalId);

    if (runtime.limitActiveGoalForBudget(ctx, false)) return;
    if (!runtime.goalToolsAvailable()) {
      runtime.pauseGoalForUnavailableTools(ctx);
      return;
    }
    if (
      run.origin === "automatic" &&
      runtime.recordAutomaticRunProgress(
        ctx,
        goalId,
        event.messages,
        run.toolAttempted || hasAssistantToolCall(event.messages),
      )
    ) {
      return;
    }

    runtime.persistGoal(runtime.activeGoal);
    runtime.updateStatus(ctx, runtime.activeGoal);

    const currentGoal = runtime.activeGoal;
    if (!currentGoal || currentGoal.id !== goalId || currentGoal.status !== "active") return;
    runtime.requestContinuation(currentGoal);
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!sessionActive) return;
    if (runtime.activeGoal?.status === "active" && !runtime.ownsWorkflow(runtime.activeGoal)) {
      runtime.cancelContinuationWork();
      runtime.clearGoalRecovery();
      runtime.clearSettledSafetyTracking();
      return;
    }
    runtime.finalizeSettledRecovery(ctx);
    const resumedWait = runtime.dispatchDueGoalWait(ctx);
    // Dispatch from a timer, not from this settle. A turn that settles at once would otherwise
    // chain the next one without returning to the event loop, which starves signals and timers.
    const goalId = runtime.activeGoal?.id;
    if (!resumedWait && goalId) runtime.scheduleContinuationDispatch(ctx, goalId);
    else if (!resumedWait) runtime.dispatchContinuationIfSettled(ctx);
    retryMergedWorktrees(ctx);
    runtime.clearSettledSafetyTracking();
  });

  function goalContractBoundaryResult(ctx: StatusContext, goal?: ActiveGoal) {
    const message = runtime.goalContextContractForPrompt(ctx, goal);
    return message ? { message } : undefined;
  }

  function beginNonGoalFollowUp(ctx: StatusContext, resetSafetyEpoch: boolean) {
    runtime.clearGoalRecovery();
    runtime.clearStaleGoalToolCallBlock();
    if (resetSafetyEpoch) runtime.clearBudgetWrapUp();
    const activeGoalId =
      runtime.activeGoal?.status === "active" ? runtime.activeGoal.id : undefined;
    runtime.beginAgentRun(activeGoalId ?? null, activeGoalId ? "manual" : undefined);
    if (resetSafetyEpoch && activeGoalId) runtime.resetActiveSafetyEpoch(ctx);
  }

  function stopGoalAfterAgentEnd(
    ctx: StatusContext,
    goal: ActiveGoal,
    assistant: AssistantMessageLike,
    status: "paused" | "blocked" | "usage_limited",
  ) {
    const stoppedGoal = runtime.stopActiveGoal(ctx, {
      kind: "agent_interruption",
      expectedGoalId: goal.id,
      status,
      reason: assistant.errorMessage ?? `goal ${status} after agent interruption`,
    });
    if (!stoppedGoal) return;

    const details = assistant.errorMessage
      ? ` (${truncateNotification(assistant.errorMessage)})`
      : "";
    if (status === "paused") {
      notifyTerminal(
        ctx.ui,
        `Goal paused after interruption${details}. Run /goal resume to continue.`,
        "warning",
      );
      return;
    }
    if (status === "usage_limited") {
      notifyTerminal(
        ctx.ui,
        `Goal stopped after provider usage limit${details}. Run /goal resume when usage is ` +
          `available.`,
        "warning",
      );
      return;
    }
    notifyTerminal(
      ctx.ui,
      `Goal blocked after agent error${details}. Resolve the blocker or run /goal resume to retry.`,
      "warning",
    );
  }
}
