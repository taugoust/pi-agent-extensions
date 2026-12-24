import { currentTokenTotal, formatTokenCount } from "./accounting.js";
import { notifyTerminal, safeGoalMenuText } from "./errors.js";
import type { ActiveGoal } from "./persistence.js";
import { step } from "../../shared/goal-lifecycle-machine.ts";
import {
  buildGoalPrompt,
  buildObjectiveUpdatedPrompt,
  buildResumePrompt,
  buildWaitingResumePrompt,
} from "./prompts.js";
import {
  abortCurrentTurn,
  createGoal,
  formatBudget,
  formatError,
  type GoalRuntime,
  goalSummary,
  nextGoalInstance,
  queueGoalSafetyReset,
  STATUS_KEY,
  type StatusContext,
  stoppedStatusLabel,
  transitionGoal,
} from "./runtime.js";

function sameGoalActivation(left?: ActiveGoal, right?: ActiveGoal) {
  return step(undefined, { type: "same_activation", left, right });
}

function goalStatusPlan(status: ActiveGoal["status"]) {
  const plan = step(undefined, { type: "admission", event: { type: "command.status", status } });
  if (!plan.accepted) throw new Error("Goal status projection rejected");
  return plan;
}

function acquireGoalWorkflow(runtime: GoalRuntime, session: unknown) {
  return step(undefined, {
    type: "admission",
    event: {
      type: "command.prerequisite",
      stage: "workflow",
      available: runtime.acquireWorkflow(session),
    },
  }).accepted;
}

function assertGoalToolsAvailable(runtime: GoalRuntime) {
  const decision = step(undefined, {
    type: "admission",
    event: {
      type: "command.prerequisite",
      stage: "tools",
      available: runtime.goalToolsAvailable(),
    },
  });
  if (!decision.accepted) {
    throw new Error(
      "goal_complete and goal_blocked are unavailable. Include them in the active tool allowlist " +
        "or leave the restrictive tool mode first.",
    );
  }
}

// User-command mutations are kept separate from Pi event wiring. Every controller
// receives exactly one per-factory GoalRuntime, preserving session isolation.
export class GoalCommandController {
  private readonly runtime: GoalRuntime;

  constructor(runtime: GoalRuntime) {
    this.runtime = runtime;
  }

  async startGoal(
    objective: string,
    tokenBudget: number | undefined,
    ctx: StatusContext,
    onActivated?: (goal: ActiveGoal) => void,
    isActivationCurrent?: (goal: ActiveGoal) => boolean,
    isRequestCurrent?: () => boolean,
  ) {
    const requestAdmission = step(undefined, {
      type: "admission",
      event: { type: "command.request", current: isRequestCurrent?.() ?? true },
    });
    if (!requestAdmission.accepted) return;
    const objectiveAdmission = step(undefined, {
      type: "admission",
      event: { type: "command.objective", objective },
    });
    if (!objectiveAdmission.accepted) {
      notifyTerminal(ctx.ui, objectiveAdmission.detail ?? "Invalid goal objective", "warning");
      return;
    }

    const startPlan = step(undefined, {
      type: "admission",
      event: { type: "command.start-plan", existingStatus: this.runtime.activeGoal?.status },
    });
    const existingGoal =
      startPlan.accepted && startPlan.existingGoal ? this.runtime.activeGoal : undefined;
    const legacyQueueBeforeActivation = existingGoal
      ? undefined
      : this.runtime.legacyQueueState
        ? structuredClone(this.runtime.legacyQueueState)
        : undefined;
    if (startPlan.accepted && startPlan.confirmationNeeded && existingGoal) {
      const shouldReplace = await ctx.ui.confirm(
        "Replace goal?",
        `Current goal: ${safeGoalMenuText(existingGoal.text, 4_000)}\n\nNew goal: ` +
          `${safeGoalMenuText(objective, 4_000)}`,
      );
      const confirmation = step(undefined, {
        type: "admission",
        event: { type: "command.confirmation", confirmed: shouldReplace },
      });
      if (!confirmation.accepted) {
        notifyTerminal(ctx.ui, `Goal kept: ${existingGoal.text}`, "info");
        return;
      }
      const confirmationRequest = step(undefined, {
        type: "admission",
        event: { type: "command.request", current: isRequestCurrent?.() ?? true },
      });
      if (!confirmationRequest.accepted) return;
      if (!sameGoalActivation(this.runtime.activeGoal, existingGoal)) {
        notifyTerminal(
          ctx.ui,
          "The active goal changed while confirmation was open. Try again.",
          "warning",
        );
        return;
      }
    }

    // Tool registration keeps the Goal schema stable. A missing tool means another
    // policy or allowlist intentionally removed it, so activation must not widen it.
    const activationRequest = step(undefined, {
      type: "admission",
      event: { type: "command.request", current: isRequestCurrent?.() ?? true },
    });
    if (!activationRequest.accepted) return;
    const startAdmission = step(undefined, {
      type: "admission",
      event: {
        type: "command.start",
        objective,
        existingStatus: existingGoal?.status,
        confirmation: existingGoal ? "accepted" : "not-needed",
        requestCurrent: true,
        activationCurrent:
          !existingGoal || sameGoalActivation(this.runtime.activeGoal, existingGoal),
        workflowAvailable: true,
        toolsAvailable: true,
      },
    });
    if (!startAdmission.accepted) {
      if (startAdmission.reason === "goal-changed") {
        notifyTerminal(
          ctx.ui,
          "The active goal changed while confirmation was open. Try again.",
          "warning",
        );
      }
      return;
    }
    const retainedOwner = this.runtime.ownsWorkflow(existingGoal);
    if (!acquireGoalWorkflow(this.runtime, ctx.sessionManager)) return this.reportWorkflowBusy(ctx);
    const acquiredForRequest = !retainedOwner;
    try {
      assertGoalToolsAvailable(this.runtime);
    } catch (error) {
      notifyTerminal(ctx.ui, `Cannot start /goal: ${formatError(error)}`, "error");
      if (existingGoal && goalStatusPlan(existingGoal.status).isActive) {
        this.runtime.pauseGoalForUnavailableTools(ctx);
      } else if (acquiredForRequest) this.runtime.releaseWorkflow();
      return;
    }

    this.runtime.clearGoalWaitTimer();
    this.runtime.cancelContinuationWork();
    this.runtime.clearGoalRecovery();
    this.runtime.clearBudgetWrapUp();
    this.runtime.clearStaleGoalToolCallBlock();
    if (!legacyQueueBeforeActivation) this.runtime.legacyQueueState = undefined;
    this.runtime.activeGoal = createGoal(objective, tokenBudget, currentTokenTotal(ctx));
    const startedGoal = this.runtime.activeGoal;
    onActivated?.(startedGoal);
    if (!legacyQueueBeforeActivation) this.runtime.persistGoal(startedGoal);
    if (
      !sameGoalActivation(this.runtime.activeGoal, startedGoal) ||
      !this.runtime.ownsWorkflow(startedGoal)
    ) {
      return;
    }
    this.runtime.updateStatus(ctx, startedGoal);
    const sent = await this.runtime.sendOwnedGoalPrompt(
      ctx,
      startedGoal.id,
      buildGoalPrompt(this.runtime.promptContext(startedGoal)),
      true,
      () => (isRequestCurrent?.() ?? true) && (isActivationCurrent?.(startedGoal) ?? true),
    );
    const rollbackPlan = step(undefined, {
      type: "admission",
      event: {
        type: "command.start-rollback",
        current: this.runtime.activeGoal,
        started: startedGoal,
        sent,
        currentStatus: this.runtime.activeGoal?.status,
        existingStatus: existingGoal?.status,
        existingWaiting: Boolean(existingGoal?.waiting),
        legacyQueue: legacyQueueBeforeActivation !== undefined,
      },
    });
    if (rollbackPlan.accepted && rollbackPlan.clearLegacyQueue) {
      this.runtime.legacyQueueState = undefined;
      this.runtime.persistGoal(startedGoal);
    }
    if (
      !step(undefined, {
        type: "admission",
        event: { type: "command.request", current: isActivationCurrent?.(startedGoal) ?? true },
      }).accepted
    )
      return;
    if (!sent) {
      let rolledBackStartedGoal = false;
      if (rollbackPlan.accepted && rollbackPlan.shouldRollback) {
        rolledBackStartedGoal = true;
        if (existingGoal) {
          this.runtime.recordGoalUsage(existingGoal, ctx);
          if (rollbackPlan.action === "restore-waiting") {
            this.runtime.activeGoal = existingGoal;
            this.runtime.clearStaleGoalToolCallBlock();
            this.runtime.persistGoal(existingGoal);
            this.runtime.updateStatus(ctx, existingGoal);
            this.runtime.restoreGoalWaitTimer(ctx);
          } else if (rollbackPlan.action === "restore-active") {
            this.runtime.activeGoal = existingGoal;
            this.runtime.clearStaleGoalToolCallBlock();
            this.runtime.persistGoal(existingGoal);
            if (sameGoalActivation(this.runtime.activeGoal, existingGoal)) {
              this.runtime.updateStatus(ctx, existingGoal);
            }
          } else {
            this.runtime.activeGoal = existingGoal;
            if (goalStatusPlan(this.runtime.activeGoal.status).blocksStaleCalls) {
              this.runtime.blockStaleGoalToolCalls();
            } else {
              this.runtime.clearStaleGoalToolCallBlock();
            }
            this.runtime.persistGoal(this.runtime.activeGoal);
            this.runtime.updateStatus(ctx, this.runtime.activeGoal);
          }
        } else if (rollbackPlan.action === "restore-legacy") {
          this.runtime.activeGoal = undefined;
          this.runtime.legacyQueueState = legacyQueueBeforeActivation;
          this.runtime.cancelContinuationWork();
          this.runtime.clearGoalRecovery();
          this.runtime.clearBudgetWrapUp();
          this.runtime.clearStaleGoalToolCallBlock();
          ctx.ui.setStatus(STATUS_KEY, undefined);
        } else {
          this.runtime.clearActiveGoal(ctx, "goal activation rolled back", false);
        }
      }
      if (rolledBackStartedGoal) {
        if (acquiredForRequest && !this.runtime.ownsWorkflow(existingGoal)) {
          this.runtime.releaseWorkflow();
        }
      }
      return;
    }
    if (
      !sameGoalActivation(this.runtime.activeGoal, startedGoal) ||
      !this.runtime.ownsWorkflow(startedGoal)
    ) {
      return;
    }
    const automaticLimit = this.runtime.continuationLimits.automaticTurns;
    notifyTerminal(
      ctx.ui,
      `${existingGoal ? "Goal replaced" : "Goal started"}: ${objective}. ${
        startedGoal.tokenBudget === undefined
          ? ""
          : `Token budget: ${formatTokenCount(startedGoal.tokenBudget)} cumulative. The final ` +
            `model call may exceed it. `
      }${
        automaticLimit === null
          ? "Automatic work is Unlimited. Tool loops may consume substantial tokens and provider " +
            "cost. Open /goal to monitor."
          : `Automatic work pauses after ${automaticLimit} responses. Open /goal to monitor ` +
            `progress.`
      }`,
      automaticLimit === null ? "warning" : "info",
    );
  }

  pauseGoal(ctx: StatusContext) {
    const pauseDecision = step(undefined, {
      type: "admission",
      event: { type: "command.pause", status: this.runtime.activeGoal?.status },
    });
    if (!this.runtime.activeGoal) {
      notifyTerminal(ctx.ui, "No active goal.", "info");
      return;
    }
    if (!pauseDecision.accepted && pauseDecision.reason === "goal-not-active") {
      notifyTerminal(
        ctx.ui,
        `Goal is ${this.runtime.activeGoal.status}. Only active goals can be paused.`,
        "warning",
      );
      return;
    }
    const stoppedGoal = this.runtime.stopActiveGoal(ctx, {
      kind: "explicit_pause",
      expectedGoalId: this.runtime.activeGoal.id,
    });
    if (stoppedGoal) notifyTerminal(ctx.ui, `Goal paused: ${stoppedGoal.text}`, "info");
  }

  async resumeGoal(ctx: StatusContext) {
    if (!this.runtime.activeGoal) {
      notifyTerminal(ctx.ui, "No active goal.", "info");
      return;
    }
    const resumeAdmission = step(undefined, {
      type: "admission",
      event: {
        type: "command.resume",
        status: this.runtime.activeGoal.status,
        waiting: Boolean(this.runtime.activeGoal.waiting),
        tokensUsed: this.runtime.activeGoal.tokensUsed,
        tokenBudget: this.runtime.activeGoal.tokenBudget,
        workflowAvailable: true,
        toolsAvailable: true,
      },
    });
    if (resumeAdmission.accepted && resumeAdmission.action === "resume-waiting") {
      await this.resumeWaitingGoal(ctx);
      return;
    }
    if (!resumeAdmission.accepted && resumeAdmission.reason === "goal-not-resumable") {
      notifyTerminal(
        ctx.ui,
        `Goal is ${this.runtime.activeGoal.status}. Only paused, blocked, usage-limited, or ` +
          `budget-limited goals can be resumed.`,
        "warning",
      );
      return;
    }
    if (!resumeAdmission.accepted && resumeAdmission.reason === "token-budget-reached") {
      notifyTerminal(
        ctx.ui,
        `Goal token budget is still reached: ${formatBudget(this.runtime.activeGoal)}`,
        "warning",
      );
      return;
    }
    if (!acquireGoalWorkflow(this.runtime, ctx.sessionManager)) {
      this.reportWorkflowBusy(ctx);
      return;
    }
    try {
      assertGoalToolsAvailable(this.runtime);
    } catch (error) {
      notifyTerminal(ctx.ui, `Cannot resume /goal: ${formatError(error)}`, "error");
      this.runtime.releaseWorkflow();
      return;
    }
    const stoppedGoal = this.runtime.activeGoal;
    const stoppedStatus = stoppedGoal.status;
    this.runtime.cancelContinuationWork();
    this.runtime.clearGoalRecovery();
    this.runtime.clearBudgetWrapUp();
    this.runtime.clearStaleGoalToolCallBlock();
    this.runtime.activeGoal = queueGoalSafetyReset(
      transitionGoal(nextGoalInstance(this.runtime.activeGoal), "active"),
    );
    this.runtime.persistGoal(this.runtime.activeGoal);
    if (!goalStatusPlan(this.runtime.activeGoal.status).isActive) {
      this.runtime.updateStatus(ctx, this.runtime.activeGoal);
      this.runtime.releaseWorkflow();
      notifyTerminal(
        ctx.ui,
        `Goal token budget is still reached: ${formatBudget(this.runtime.activeGoal)}`,
        "warning",
      );
      return;
    }
    if (!this.runtime.ownsWorkflow(this.runtime.activeGoal)) return;
    this.runtime.updateStatus(ctx, this.runtime.activeGoal);
    const resumedGoal = this.runtime.activeGoal;
    const sent = await this.runtime.sendOwnedGoalPrompt(
      ctx,
      resumedGoal.id,
      buildResumePrompt(this.runtime.promptContext(resumedGoal), stoppedStatus),
    );
    if (!sent) {
      if (
        sameGoalActivation(this.runtime.activeGoal, resumedGoal) &&
        (this.runtime.activeGoal ? goalStatusPlan(this.runtime.activeGoal.status).isActive : false)
      ) {
        this.runtime.activeGoal = stoppedGoal;
        this.runtime.persistGoal(this.runtime.activeGoal);
        this.runtime.updateStatus(ctx, this.runtime.activeGoal);
        if (goalStatusPlan(this.runtime.activeGoal.status).blocksStaleCalls) {
          this.runtime.blockStaleGoalToolCalls();
        }
        this.runtime.releaseWorkflow();
      }
      return;
    }
    if (!this.runtime.ownsWorkflow(resumedGoal)) return;
    const automaticLimit = this.runtime.continuationLimits.automaticTurns;
    notifyTerminal(
      ctx.ui,
      `Goal resumed from ${stoppedStatusLabel(stoppedStatus)}: ${resumedGoal.text}. ${
        automaticLimit === null
          ? "Automatic work remains Unlimited. Goal progress and cumulative usage are preserved."
          : `The automatic-work counter will reset to 0 of ${automaticLimit} when the resumed ` +
            `prompt starts. Goal progress and cumulative usage are preserved.`
      }`,
      automaticLimit === null ? "warning" : "info",
    );
  }

  private async resumeWaitingGoal(ctx: StatusContext) {
    const waitingGoal = this.runtime.activeGoal;
    const waiting = waitingGoal?.waiting;
    if (waitingGoal?.status !== "active" || !waiting) return;
    if (!this.runtime.acquireWorkflow(ctx.sessionManager)) {
      this.reportWorkflowBusy(ctx);
      return;
    }
    try {
      this.runtime.assertGoalToolsAvailable();
    } catch (error) {
      notifyTerminal(ctx.ui, `Cannot resume /goal: ${formatError(error)}`, "error");
      return;
    }
    if (!this.runtime.clearGoalWait(ctx, waitingGoal.id)) return;
    const resumedGoal = this.runtime.activeGoal;
    if (
      !resumedGoal ||
      !sameGoalActivation(resumedGoal, waitingGoal) ||
      !goalStatusPlan(resumedGoal.status).isActive
    )
      return;
    const sent = await this.runtime.sendOwnedGoalPrompt(
      ctx,
      resumedGoal.id,
      buildWaitingResumePrompt(this.runtime.promptContext(resumedGoal), waiting.reason),
      false,
    );
    if (!sent) {
      if (sameGoalActivation(this.runtime.activeGoal, waitingGoal)) {
        this.runtime.enterGoalWait(ctx, waitingGoal.id, waiting);
      }
      return;
    }
    if (!this.runtime.ownsWorkflow(resumedGoal)) return;
    notifyTerminal(ctx.ui, `Goal resumed from waiting: ${waitingGoal.text}`, "info");
  }

  /** abortTurn is false when the model itself cleared the goal, so its own turn can reply. */
  clearGoal(ctx: StatusContext, { abortTurn = true }: { abortTurn?: boolean } = {}) {
    const clearPlan = step(undefined, {
      type: "admission",
      event: {
        type: "command.clear",
        status: this.runtime.activeGoal?.status,
        legacyQueue: this.runtime.legacyQueueState !== undefined,
      },
    });
    if (clearPlan.accepted && clearPlan.action !== "clear-active") {
      const hadLegacyQueue = this.runtime.legacyQueueState !== undefined;
      this.runtime.legacyQueueState = undefined;
      this.runtime.cancelContinuationWork();
      this.runtime.clearGoalRecovery();
      this.runtime.clearBudgetWrapUp();
      this.runtime.clearStaleGoalToolCallBlock();
      this.runtime.clearPersistedGoal(ctx.cwd);
      ctx.ui.setStatus(STATUS_KEY, undefined);
      notifyTerminal(
        ctx.ui,
        hadLegacyQueue ? "Removed legacy ordered goal queue state." : "No active goal.",
        hadLegacyQueue ? "warning" : "info",
      );
      return;
    }

    if (!clearPlan.accepted || clearPlan.action !== "clear-active") return;
    this.runtime.clearActiveGoal(ctx);
    // Like pause, stop the turn so the model does not keep working on the cleared goal.
    if (abortTurn) abortCurrentTurn(ctx);
    notifyTerminal(ctx.ui, "Goal cleared and retained in history. Not marked complete.", "info");
  }

  async editGoal(objective: string, tokenBudget: number | undefined, ctx: StatusContext) {
    const objectiveAdmission = step(undefined, {
      type: "admission",
      event: { type: "command.objective", objective },
    });
    if (!objectiveAdmission.accepted) {
      notifyTerminal(ctx.ui, objectiveAdmission.detail ?? "Invalid goal objective", "warning");
      return;
    }
    const currentGoal = this.runtime.activeGoal;
    const effectiveTokenBudget = tokenBudget ?? currentGoal?.tokenBudget;
    const editAdmission = step(undefined, {
      type: "admission",
      event: {
        type: "command.edit",
        objective,
        currentGoalExists: currentGoal !== undefined,
        currentStatus: currentGoal?.status,
        effectiveTokenBudget,
        tokensUsed: currentGoal?.tokensUsed ?? 0,
        workflowAvailable: true,
        toolsAvailable: true,
      },
    });
    if (!editAdmission.accepted) {
      if (editAdmission.reason === "no-current-goal") {
        notifyTerminal(ctx.ui, "No active goal. Use /goal <objective> to start one.", "warning");
      } else if (editAdmission.reason === "budget-still-reached" && currentGoal) {
        notifyTerminal(
          ctx.ui,
          `Goal token budget is still reached: ${formatBudget(currentGoal)}. Raise the budget ` +
            `above current usage before editing.`,
          "warning",
        );
      }
      return;
    }
    if (!currentGoal) throw new Error("Goal edit admitted without a current goal");
    const tokenBudgetExplicit =
      tokenBudget !== undefined ||
      currentGoal.tokenBudgetExplicit === true ||
      (currentGoal.tokenBudgetExplicit === undefined &&
        currentGoal.tokenBudget !== undefined &&
        currentGoal.tokenBudget !== 250_000);
    const previousStatus = currentGoal.status;
    const plannedEditStatus = editAdmission.status;
    if (!plannedEditStatus) throw new Error("Goal edit status was not planned");
    const intendsActive = plannedEditStatus === "active";
    const retainedOwner = this.runtime.ownsWorkflow(currentGoal);
    if (intendsActive && !acquireGoalWorkflow(this.runtime, ctx.sessionManager)) {
      this.reportWorkflowBusy(ctx);
      return;
    }
    const acquiredForEdit = intendsActive && !retainedOwner;
    if (intendsActive) {
      try {
        assertGoalToolsAvailable(this.runtime);
      } catch (error) {
        notifyTerminal(ctx.ui, `Cannot reactivate /goal: ${formatError(error)}`, "error");
        if (goalStatusPlan(currentGoal.status).isActive) {
          this.runtime.pauseGoalForUnavailableTools(ctx);
        } else if (acquiredForEdit) this.runtime.releaseWorkflow();
        return;
      }
    }

    this.runtime.recordGoalUsage(currentGoal, ctx);
    const previousGoal = { ...currentGoal };
    this.runtime.clearGoalWaitTimer();
    this.runtime.cancelContinuationWork();
    this.runtime.clearGoalRecovery();
    this.runtime.clearBudgetWrapUp();
    const rotatedGoal = nextGoalInstance(currentGoal);
    const transitionedGoal = transitionGoal(
      {
        ...rotatedGoal,
        text: objective,
        tokenBudget: effectiveTokenBudget,
        tokenBudgetExplicit,
        waiting: undefined,
      },
      plannedEditStatus,
    );
    const nextGoal = goalStatusPlan(transitionedGoal.status).isActive
      ? queueGoalSafetyReset(transitionedGoal)
      : transitionedGoal;
    this.runtime.activeGoal = nextGoal;
    this.runtime.persistGoal(this.runtime.activeGoal);
    this.runtime.updateStatus(ctx, this.runtime.activeGoal);
    const editedGoal = this.runtime.activeGoal;
    if (!editedGoal) return;
    if (goalStatusPlan(editedGoal.status).isActive) {
      if (!this.runtime.ownsWorkflow(editedGoal)) return;
      this.runtime.clearStaleGoalToolCallBlock();
      const sent = await this.runtime.sendOwnedGoalPrompt(
        ctx,
        editedGoal.id,
        buildObjectiveUpdatedPrompt(this.runtime.promptContext(editedGoal)),
      );
      if (!sent) {
        const rollback = step(undefined, {
          type: "admission",
          event: {
            type: "command.start-rollback",
            current: this.runtime.activeGoal,
            started: editedGoal,
            sent,
            currentStatus: this.runtime.activeGoal?.status,
            existingStatus: previousStatus,
            existingWaiting: Boolean(previousGoal.waiting),
            legacyQueue: false,
          },
        });
        if (rollback.accepted && rollback.shouldRollback) {
          if (rollback.action === "restore-waiting") {
            this.runtime.activeGoal = previousGoal;
            this.runtime.clearStaleGoalToolCallBlock();
            this.runtime.persistGoal(previousGoal);
            this.runtime.updateStatus(ctx, previousGoal);
            this.runtime.restoreGoalWaitTimer(ctx);
          } else if (rollback.action === "restore-active") {
            this.runtime.activeGoal = previousGoal;
            this.runtime.clearStaleGoalToolCallBlock();
            this.runtime.persistGoal(previousGoal);
            if (sameGoalActivation(this.runtime.activeGoal, previousGoal)) {
              this.runtime.updateStatus(ctx, previousGoal);
            }
          } else {
            this.runtime.activeGoal = previousGoal;
            if (goalStatusPlan(this.runtime.activeGoal.status).blocksStaleCalls) {
              this.runtime.blockStaleGoalToolCalls();
            } else {
              this.runtime.clearStaleGoalToolCallBlock();
            }
            this.runtime.persistGoal(this.runtime.activeGoal);
            this.runtime.updateStatus(ctx, this.runtime.activeGoal);
          }
          if (acquiredForEdit && !goalStatusPlan(previousStatus).isActive) {
            this.runtime.releaseWorkflow();
          }
        }
        return;
      }
      if (!this.runtime.ownsWorkflow(editedGoal)) return;
    } else if (goalStatusPlan(editedGoal.status).blocksStaleCalls) {
      this.runtime.blockStaleGoalToolCalls();
    } else {
      this.runtime.clearStaleGoalToolCallBlock();
    }
    if (!goalStatusPlan(editedGoal.status).isActive && (retainedOwner || acquiredForEdit)) {
      this.runtime.releaseWorkflow();
    }
    notifyTerminal(ctx.ui, `Goal updated: ${objective}`, "info");
  }

  private reportWorkflowBusy(ctx: StatusContext) {
    const message = "Another workflow is active in this session. End it before starting Goal.";
    if (ctx.mode === "print" || ctx.mode === "json") throw new Error(message);
    notifyTerminal(ctx.ui, message, "warning");
    return { kind: "busy" as const };
  }

  showGoal(ctx: StatusContext) {
    if (!this.runtime.activeGoal) {
      ctx.ui.setStatus(STATUS_KEY, undefined);
      this.reportGoalStatus(ctx, this.emptyGoalMessage());
      return;
    }
    this.runtime.recordGoalUsage(this.runtime.activeGoal, ctx);
    this.runtime.persistGoal(this.runtime.activeGoal);
    this.runtime.updateStatus(ctx, this.runtime.activeGoal);
    this.reportGoalStatus(
      ctx,
      goalSummary(this.runtime.activeGoal, this.runtime.continuationLimits.automaticTurns),
    );
  }

  private emptyGoalMessage() {
    const legacy = this.runtime.legacyQueueState;
    if (!legacy) return "Usage: /goal <objective>\nNo goal is currently set.";
    return [
      "Ordered goal queue has been removed.",
      `Legacy queue state with ${legacy.retainedGoals} retained ` +
        `${legacy.retainedGoals === 1 ? "goal" : "goals"} will not run automatically.`,
      "Use /goal edit to reprioritize an active objective, start /goal <objectives>, or use " +
        "/goal clear to discard the old queue state.",
      'Example objective: "task b is complete. Do task a next, then task c and task d."',
    ].join("\n");
  }

  private reportGoalStatus(ctx: StatusContext, message: string) {
    if (ctx.mode === "print" || ctx.mode === "json") {
      throw new Error(
        `/goal status is unavailable in ${ctx.mode} mode because Pi does not expose an ` +
          `extension-command output channel. Use TUI or RPC mode.`,
      );
    }
    notifyTerminal(ctx.ui, message, "info");
  }
}
