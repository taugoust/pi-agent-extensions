import {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  defineTool,
  type ExtensionAPI,
  getMarkdownTheme,
  truncateHead,
} from "@earendil-works/pi-coding-agent";
import { Markdown } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  completeVerifiedGoal,
  sameGoalCompletionState,
  MAX_COMPLETION_SUMMARY_LENGTH,
} from "./completion.js";
import { registerGoalManagement } from "./model-control.js";
import { registerGoalPrTool, unmergedPrs } from "./pr-tool.ts";
import { notifyTerminal, safeTerminalText } from "./errors.js";
import {
  GOAL_BLOCKED_TOOL,
  GOAL_COMPLETE_TOOL,
  GOAL_WAIT_TOOL,
  type GoalRuntime,
  MAX_GOAL_ID_LENGTH,
  truncateNotification,
} from "./runtime.js";
import { runGoalCompletionWorkerGate } from "./worker-cleanup.js";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import { step as stepGoalWait } from "./goal-wait-machine.ts";
import type {
  CompletionQueryEvent,
  CompletionQueryResultFor,
} from "../../shared/goal-completion-policy.ts";
import {
  createGoalWait,
  GOAL_WAIT_WAKE_SEMANTICS,
  MAX_GOAL_WAIT_DELAY_MS,
  MAX_GOAL_WAIT_REASON_LENGTH,
  MIN_GOAL_WAIT_DELAY_MS,
  resolveGoalWaitDelay,
} from "./wait.js";

function completionQuery<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

interface GoalCompleteDetails {
  goal: string;
  goal_id: string;
  summary: string;
}

interface GoalBlockedDetails {
  goal: string;
  goal_id: string;
  reason: string;
  evidence: string;
  repeated_turns: number;
}

interface GoalWaitDetails {
  goal: string;
  goal_id: string;
  reason: string;
  requested_resume_after_ms?: number;
  resume_after_ms?: number;
  resume_at?: number;
}

const MAX_GOAL_TEXT_LENGTH = 4_000;
const MAX_BLOCKER_REASON_LENGTH = 1_000;
const MAX_BLOCKER_EVIDENCE_LENGTH = 4_000;

export function registerGoalTools(pi: ExtensionAPI, runtime: GoalRuntime) {
  registerGoalManagement(pi, runtime);

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== GOAL_WAIT_TOOL) return;
    const assistant = ctx.sessionManager.getBranch().findLast((entry) => {
      if (entry.type !== "message" || entry.message.role !== "assistant") return false;
      return entry.message.content.some(
        (part) => part.type === "toolCall" && part.id === event.toolCallId,
      );
    });
    const hasVisibleReply =
      assistant?.type === "message" &&
      assistant.message.role === "assistant" &&
      assistant.message.content.some((part) => part.type === "text" && part.text.trim());
    if (hasVisibleReply) return;
    return {
      block: true,
      reason:
        "Write a visible reply to the user before calling goal_wait. " +
        "Include the reply as text in the same assistant message. Do not call sibling tools.",
    };
  });
  registerGoalPrTool(pi, runtime);
  const goalCompleteTool = defineTool({
    name: GOAL_COMPLETE_TOOL,
    label: "Goal Complete",
    executionMode: "sequential",
    description: [
      "Mark the active goal complete when the latest Goal contract says Goal mode is active,",
      "every requirement is met and checked, and no required work remains.",
      "Tool visibility alone does not activate Goal mode.",
      "Not for progress, partial work, blockers or failures.",
    ].join(" "),
    parameters: Type.Object({
      summary: Type.String({
        minLength: 1,
        maxLength: MAX_COMPLETION_SUMMARY_LENGTH,
        description: "What was completed and how it was checked, in a few short lines.",
      }),
    }),
    renderResult(result) {
      return renderGoalCompletion(result);
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      const completedGoal = runtime.activeGoal!;
      const goal = completedGoal?.text ?? "unknown goal";
      const requestedGoalId = completedGoal?.id ?? "";
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      const goalAdmission = completionQuery({
        type: "admission",
        stage: "goal",
        hasGoal: completedGoal !== undefined,
      });

      if (runtime.hostOwnedPublication) {
        // The owner lands ready work in the background, so Main takes no step.
        // Never set accepted here. This result is not a completion proof.
        if (publicationReadyForOwner(summary)) {
          const ready =
            "Ready. The owner will apply, publish and record the PRs. Call goal_wait alone.";
          return {
            content: toolContent(ready),
            details: completionDetails(goal, requestedGoalId, summary),
          };
        }
        const rejection =
          "The owner completes this Goal. When the work is ready, ask the parent to apply and " +
          "publish it with notify_parent and requires_guidance:true. Then call goal_wait alone.";
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }

      if (goalAdmission.rejection) {
        const rejection = "Goal completion rejected: no active goal.";
        notifyTerminal(ctx.ui, rejection, "warning");

        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }
      const completingDuringBudgetWrapUp = runtime.hasActiveBudgetWrapUp();
      const ownsWorkflow = runtime.ownsWorkflow(completedGoal);
      const workflowAdmission = completionQuery({
        type: "admission",
        stage: "workflow",
        status: completedGoal.status,
        ownsWorkflow,
      });
      if (workflowAdmission.type === "admission_result" && workflowAdmission.rejection) {
        const rejection = "Goal completion rejected: active Goal no longer owns its workflow.";
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }
      const ownsRun = runtime.canRecordGoalUsage();
      const runAdmission = completionQuery({
        type: "admission",
        stage: "run",
        ownsRun,
        budgetWrapUp: completingDuringBudgetWrapUp,
      });
      if (runAdmission.type === "admission_result" && runAdmission.rejection) {
        const rejection = "Goal completion rejected: current run does not own the active goal.";
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }
      const staleGoalRejection = runtime.staleGoalReason(completedGoal);
      const staleAdmission = completionQuery({
        type: "admission",
        stage: "stale",
        staleReason: staleGoalRejection,
      });
      if (staleAdmission.type === "admission_result" && staleAdmission.rejection) {
        const rejection = `Goal completion rejected: ${staleGoalRejection}.`;
        notifyTerminal(ctx.ui, rejection, "warning");
        // A stale activation cannot mutate or terminate the current wrap-up.
        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }
      const statusAdmission = completionQuery({
        type: "admission",
        stage: "status",
        status: completedGoal.status,
        budgetWrapUp: completingDuringBudgetWrapUp,
      });
      if (statusAdmission.type === "admission_result" && statusAdmission.rejection) {
        const rejection = `Goal completion rejected: goal is ${completedGoal.status}, not active.`;
        notifyTerminal(ctx.ui, rejection, "warning");

        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }
      const summaryResult = completionQuery({ type: "summary", summary });
      const rejectionReason =
        summaryResult.type === "summary_result"
          ? summaryResult.rejection
          : "invalid summary result";
      if (rejectionReason) {
        runtime.recordGoalUsage(completedGoal, ctx);
        runtime.persistGoal(completedGoal);
        runtime.updateStatus(ctx, completedGoal);
        const rejection = `Goal completion rejected: ${rejectionReason}.`;
        notifyTerminal(ctx.ui, rejection, "warning");
        if (completingDuringBudgetWrapUp) runtime.clearBudgetWrapUp();

        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
          terminate: completingDuringBudgetWrapUp || undefined,
        };
      }

      const validatedGoal = { ...completedGoal };
      // The merge gate: every PR the goal recorded is merged with green CI.
      const unmerged = await unmergedPrs(runtime, ctx, signal).catch(
        (error) =>
          `its PRs could not be checked ` +
          `(${error instanceof Error ? error.message : String(error)})`,
      );
      const finalGoal = runtime.activeGoal;
      const prRejection =
        unmerged ??
        (sameGoalCompletionState(validatedGoal, finalGoal)
          ? undefined
          : "the goal changed while its PRs were checked");
      if (prRejection) {
        const rejection = `Goal completion rejected: ${prRejection}.`;
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: completionDetails(goal, requestedGoalId, summary),
        };
      }

      return await runGoalCompletionWorkerGate(
        ctx,
        () => {
          const currentGoal = runtime.activeGoal;
          if (!currentGoal || !sameGoalCompletionState(validatedGoal, currentGoal)) {
            const rejection = "Goal completion rejected: the goal changed during worker cleanup.";
            notifyTerminal(ctx.ui, rejection, "warning");
            return {
              content: toolContent(rejection),
              details: completionDetails(goal, requestedGoalId, summary),
            };
          }
          completeVerifiedGoal(runtime, ctx, currentGoal, summary);
          return {
            content: toolContent(`Goal complete: ${summary}`),
            details: { ...completionDetails(goal, requestedGoalId, summary), accepted: true },
            terminate: true,
          };
        },
        (workerRejection) => {
          notifyTerminal(ctx.ui, workerRejection, "warning");
          return {
            content: toolContent(workerRejection),
            details: completionDetails(goal, requestedGoalId, summary),
          };
        },
      );
    },
  });

  const goalBlockedTool = defineTool({
    name: GOAL_BLOCKED_TOOL,
    label: "Goal Blocked",
    description: [
      "Stop the active goal as blocked when the latest Goal contract says Goal mode is active",
      "and the same external blocker has recurred for at least three Goal turns in a row.",
      "Tool visibility alone does not activate Goal mode.",
      "Not for questions, uncertainty, unfinished work or recoverable failures.",
    ].join(" "),
    parameters: Type.Object({
      reason: Type.String({
        minLength: 1,
        maxLength: MAX_BLOCKER_REASON_LENGTH,
        description: "The specific user or external action required to unblock the goal.",
      }),
      evidence: Type.String({
        minLength: 1,
        maxLength: MAX_BLOCKER_EVIDENCE_LENGTH,
        description: "What the repeated attempts showed.",
      }),
      repeated_turns: Type.Integer({
        minimum: 3,
        description: "Number of separate turns spent trying to resolve this same blocker.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const blockedGoal = runtime.activeGoal;
      const goal = blockedGoal?.text ?? "unknown goal";
      const requestedGoalId = blockedGoal?.id ?? "";
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      const evidence = typeof params.evidence === "string" ? params.evidence.trim() : "";
      const repeatedTurns =
        typeof params.repeated_turns === "number" ? params.repeated_turns : Number.NaN;
      const reject = (rejectionReason: string, terminate = false) => {
        const rejection = `goal_blocked rejected: ${rejectionReason}.`;
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: blockerDetails(goal, requestedGoalId, reason, evidence, repeatedTurns),
          ...(terminate ? { terminate: true as const } : {}),
        };
      };

      const preflight = lifecycleStep(undefined, {
        type: "blocker_preflight",
        goal: blockedGoal,
        ownsRun: runtime.canRecordGoalUsage(),
      });
      if (preflight) return reject(preflight);
      const admission = lifecycleStep(undefined, {
        type: "blocker_admission",
        goal: blockedGoal!,
        staleReason: runtime.staleGoalReason(blockedGoal!),
        ownsWorkflow: runtime.ownsWorkflow(blockedGoal),
        reason,
        evidence,
        repeatedTurns,
      });
      if (admission) return reject(admission);

      const stoppedGoal = runtime.stopActiveGoal(ctx, {
        kind: "blocker_report",
        expectedGoalId: blockedGoal!.id,
        reason,
        evidence,
        repeatedTurns,
      });
      if (!stoppedGoal) return reject("active goal changed before blocker transition");
      runtime.markGoalSeen();
      notifyTerminal(ctx.ui, `Goal blocked: ${truncateNotification(reason)}`, "warning");

      return {
        content: toolContent(`Goal blocked: ${reason}`),
        details: blockerDetails(goal, requestedGoalId, reason, evidence, repeatedTurns),
        terminate: true,
      };
    },
  });

  const goalWaitTool = defineTool({
    name: GOAL_WAIT_TOOL,
    label: "Goal Wait",
    executionMode: "sequential",
    description: [
      "Pause automatic continuation of the active goal until a wake event or the deadline.",
      "Use it when the latest Goal contract says Goal mode is active and progress depends on",
      "workers, CI, reviews or another event that will wake you.",
      "Tool visibility alone does not activate Goal mode.",
      "Write a short visible reply in the same message first, and call it with no other tools.",
      "Omitting resume_after_ms keeps the current deadline. A new value replaces it from now.",
      "A delivered non-Goal message, user input, resume or the deadline ends the wait.",
      "Routine progress and the reason text don't. Repeated calls are fine.",
      "Not for work you can do now.",
    ].join(" "),
    parameters: Type.Object({
      reason: Type.String({
        minLength: 1,
        maxLength: MAX_GOAL_WAIT_REASON_LENGTH,
        description:
          "One short plain sentence for the user saying what the goal is waiting for. " +
          "At most 160 characters.",
      }),
      resume_after_ms: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_GOAL_WAIT_DELAY_MS,
          description: [
            "Optional safety deadline in milliseconds. One continuation follows if nothing",
            `wakes you first. Values below ${MIN_GOAL_WAIT_DELAY_MS} become`,
            `${MIN_GOAL_WAIT_DELAY_MS}.`,
          ].join(" "),
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const activeGoal = runtime.activeGoal;
      const goal = activeGoal?.text ?? "unknown goal";
      const requestedGoalId = activeGoal?.id ?? "";
      const reason = typeof params.reason === "string" ? params.reason.trim() : "";
      const resumeAfterMs =
        typeof params.resume_after_ms === "number" ? params.resume_after_ms : undefined;
      const reject = (rejectionReason: string) => {
        const rejection = `goal_wait rejected: ${rejectionReason}.`;
        notifyTerminal(ctx.ui, rejection, "warning");
        return {
          content: toolContent(rejection),
          details: waitDetails(goal, requestedGoalId, reason, resumeAfterMs),
        };
      };

      const toolAdmission = stepGoalWait(
        {},
        {
          type: "tool_admission",
          goal: activeGoal
            ? { id: activeGoal.id, status: activeGoal.status, waiting: activeGoal.waiting }
            : undefined,
          runOwnsGoal: activeGoal ? runtime.canRecordGoalUsage() : false,
        },
      );
      if (!toolAdmission.accepted || !activeGoal) {
        return reject(
          toolAdmission.rejection === "no_active_goal"
            ? "no active goal"
            : "current run does not own the active goal",
        );
      }
      const staleGoalRejection = runtime.staleGoalReason(activeGoal);
      const workflowOwned =
        !staleGoalRejection && activeGoal.status === "active"
          ? runtime.ownsWorkflow(activeGoal)
          : false;
      const stateAdmission = stepGoalWait(
        {},
        {
          type: "tool_stale_check",
          goal: { id: activeGoal.id, status: activeGoal.status, waiting: activeGoal.waiting },
          staleReason: staleGoalRejection,
          workflowOwned,
        },
      );
      if (!stateAdmission.accepted) {
        if (stateAdmission.rejection === "stale_goal") return reject(stateAdmission.detail!);
        if (stateAdmission.rejection === "goal_not_active") {
          return reject(`goal is ${activeGoal.status}, not active`);
        }
        return reject("active Goal no longer owns its workflow");
      }
      if (!reason) return reject("reason is empty");
      if (reason.length > MAX_GOAL_WAIT_REASON_LENGTH) return reject("reason is too long");
      const validDelay =
        Number.isInteger(resumeAfterMs) &&
        resumeAfterMs! >= 1 &&
        resumeAfterMs! <= MAX_GOAL_WAIT_DELAY_MS;
      if (resumeAfterMs !== undefined && !validDelay) {
        return reject(`resume_after_ms must be a whole number from 1 to ${MAX_GOAL_WAIT_DELAY_MS}`);
      }

      const { requestedMs, effectiveMs } = resolveGoalWaitDelay(resumeAfterMs);
      const previous = activeGoal.waiting;
      const waiting =
        previous && resumeAfterMs === undefined
          ? { ...previous, reason }
          : createGoalWait(reason, resumeAfterMs);
      const changed =
        !previous || previous.reason !== waiting.reason || previous.resumeAt !== waiting.resumeAt;
      const waitingGoal = runtime.enterGoalWait(ctx, activeGoal.id, waiting);
      if (!waitingGoal) return reject("active goal changed before waiting transition");
      runtime.markGoalSeen(waitingGoal);
      const clamped = requestedMs !== undefined && effectiveMs !== requestedMs;
      if (changed) notifyTerminal(ctx.ui, `Goal waiting: ${truncateNotification(reason)}`, "info");
      const clampedFrom = clamped ? requestedMs : undefined;
      const deadline = resumeAfterMs !== undefined ? "replaced" : previous ? "preserved" : "none";
      const details = {
        ...waitDetails(goal, requestedGoalId, reason, effectiveMs, waiting.resumeAt, clampedFrom),
        activation_id: waitingGoal.activationId ?? waitingGoal.id,
        status: "waiting" as const,
        waiting: { reason: waiting.reason, resume_at: waiting.resumeAt ?? null },
        changed,
        deadline,
        wake_semantics: GOAL_WAIT_WAKE_SEMANTICS,
        last_wake: waitingGoal.lastWake ?? null,
      };
      return {
        // The model and Paseo read this text. The structured state stays in details.
        content: toolContent(
          goalWaitText(
            waiting.resumeAt,
            deadline,
            requestedMs,
            clampedFrom === undefined ? undefined : effectiveMs,
          ),
        ),
        details,
        terminate: true,
      };
    },
  });

  pi.registerTool(goalCompleteTool);
  pi.registerTool(goalBlockedTool);
  pi.registerTool(goalWaitTool);
}

interface GoalCompletionRenderResult {
  content: Array<{ type: string; text?: string }>;
  details?: unknown;
}

export function goalCompletionMarkdown(result: GoalCompletionRenderResult) {
  const content = result.content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  const completionPrefix = "Goal complete:";
  if (!content.startsWith(completionPrefix)) return content;

  const details = result.details;
  const summary =
    details &&
    typeof details === "object" &&
    "summary" in details &&
    typeof details.summary === "string"
      ? details.summary
      : content.slice(completionPrefix.length);
  const safeSummary = safeTerminalText(summary);
  return safeSummary ? `**Goal complete**\n\n${safeSummary}` : "**Goal complete**";
}

export function renderGoalCompletion(result: GoalCompletionRenderResult) {
  return new Markdown(goalCompletionMarkdown(result), 0, 0, getMarkdownTheme());
}

/** The owner's ready signal, when this coordinator is wired to its owner. */
function publicationReadyForOwner(summary: string): boolean {
  const service = (globalThis as any).__paeGoalPublicationV1;
  return service?.publicationReady?.(summary) === true;
}

function toolContent(text: string) {
  return [
    {
      type: "text" as const,
      text: truncateHead(safeTerminalText(text), {
        maxBytes: DEFAULT_MAX_BYTES,
        maxLines: DEFAULT_MAX_LINES,
      }).content,
    },
  ];
}

function completionDetails(goal: string, goalId: string, summary: string): GoalCompleteDetails {
  return {
    goal: goal.slice(0, MAX_GOAL_TEXT_LENGTH),
    goal_id: goalId.slice(0, MAX_GOAL_ID_LENGTH),
    summary: summary.slice(0, MAX_COMPLETION_SUMMARY_LENGTH),
  };
}

function blockerDetails(
  goal: string,
  goalId: string,
  reason: string,
  evidence: string,
  repeatedTurns: number,
): GoalBlockedDetails {
  return {
    goal: goal.slice(0, MAX_GOAL_TEXT_LENGTH),
    goal_id: goalId.slice(0, MAX_GOAL_ID_LENGTH),
    reason: reason.slice(0, MAX_BLOCKER_REASON_LENGTH),
    evidence: evidence.slice(0, MAX_BLOCKER_EVIDENCE_LENGTH),
    repeated_turns: Number.isFinite(repeatedTurns) ? repeatedTurns : 0,
  };
}

/** A short, readable result for goal_wait: when the goal continues on its own. */
export function goalWaitText(
  resumeAt: number | undefined,
  deadline: "replaced" | "preserved" | "none",
  requestedMs?: number,
  clampedMs?: number,
): string {
  const hours = (ms: number) =>
    ms >= 3_600_000
      ? `${+(ms / 3_600_000).toFixed(1)} h`
      : ms >= 60_000
        ? `${Math.round(ms / 60_000)} min`
        : ms >= 1000
          ? `${Math.round(ms / 1000)} s`
          : `${ms} ms`;
  if (resumeAt === undefined)
    return "Waiting. No deadline: only a wake event, user input or resume continues the goal.";
  const at = new Date(resumeAt).toISOString().slice(11, 16);
  const kept = deadline === "preserved" ? "earlier deadline kept" : "deadline set";
  const clamp =
    requestedMs !== undefined && clampedMs !== undefined
      ? ` Requested ${hours(requestedMs)}. Clamped to ${hours(clampedMs)}.`
      : "";
  return `Waiting. Continues by itself at ${at} UTC (${kept}) if nothing wakes it sooner.${clamp}`;
}

function waitDetails(
  goal: string,
  goalId: string,
  reason: string,
  resumeAfterMs: number | undefined,
  resumeAt?: number,
  requestedResumeAfterMs?: number,
): GoalWaitDetails {
  return {
    goal: goal.slice(0, MAX_GOAL_TEXT_LENGTH),
    goal_id: goalId.slice(0, MAX_GOAL_ID_LENGTH),
    reason: reason.slice(0, MAX_GOAL_WAIT_REASON_LENGTH),
    ...(requestedResumeAfterMs === undefined
      ? {}
      : { requested_resume_after_ms: requestedResumeAfterMs }),
    ...(resumeAfterMs === undefined ? {} : { resume_after_ms: resumeAfterMs }),
    ...(resumeAt === undefined ? {} : { resume_at: resumeAt }),
  };
}
