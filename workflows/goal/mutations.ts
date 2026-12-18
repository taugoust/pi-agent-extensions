import { randomUUID, createHash } from "node:crypto";
import { goalSessionBranch } from "../../shared/goal-session-state.ts";
import { mergeGoalChecklist } from "../../shared/goal-model.ts";
import { step } from "../../shared/goal-lifecycle-machine.ts";
import type { GoalAdmissionDecision } from "../../shared/goal-admission-policy.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  GOAL_MUTATION_EVENT,
  readGoalTasks,
  type GoalMutationRequest,
  type ProgressMutationResult,
} from "../../shared/goal-progress.ts";
import {
  cloneProgressSteps,
  validateProgressArguments,
  validateProgressMutation,
  type ProgressStep,
} from "../../progress/progress-state.js";
import { currentTokenTotal } from "./accounting.js";
import { createGoal, type GoalRuntime } from "./runtime.js";
import type { ActiveGoal } from "./persistence.js";

function createAdmissionMessage(decision: Exclude<GoalAdmissionDecision, { accepted: true }>) {
  const messages = {
    "child-create-forbidden":
      "Dedicated child goals are owned by their authenticated parent. Creation is forbidden",
    "automatic-create-forbidden": "An automatic continuation cannot create a replacement goal",
    "goal-already-exists": "A goal already exists. Explicitly clear it before creating another",
    "model-required": "Select a model before enabling Goal",
    "pending-messages": "Resolve pending messages before starting a new goal",
    "tools-unavailable":
      "goal_complete and goal_blocked are unavailable. Include them in the active tool allowlist " +
      "or leave the restrictive tool mode first.",
    "workflow-busy": "Another workflow currently owns this session",
  } as const;
  return messages[decision.reason] ?? "Goal creation rejected";
}

export function mergeGoalTasks(
  previous: readonly ProgressStep[],
  updates: readonly ProgressStep[],
  removals: readonly string[] = [],
): ProgressStep[] {
  return mergeGoalChecklist(previous, updates, removals, randomUUID);
}

function snapshot(goal: ActiveGoal): ProgressMutationResult {
  return {
    goalId: goal.id,
    activationId: goal.activationId ?? goal.id,
    revision: goal.revision!,
    status: goal.status,
    steps: cloneProgressSteps(goal.tasks ?? []),
  };
}

/** One synchronous, session-owned commit boundary for tool, UI and native-parent task writes. */
export function bindGoalMutations(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  runtime: GoalRuntime,
  options: { child: boolean; busy(): boolean },
) {
  const dispose = pi.events.on(GOAL_MUTATION_EVENT, (payload: unknown) => {
    const request = payload as GoalMutationRequest;
    if (!request) return;
    const requestOwner = step(undefined, {
      type: "admission",
      event: {
        type: "mutation.request-owner",
        requestSession: request.ctx?.sessionManager,
        activeSession: ctx.sessionManager,
      },
    });
    if (!requestOwner.accepted) return;
    try {
      request.result = apply(request);
    } catch (error) {
      request.error = error;
    }
  });
  function apply(request: GoalMutationRequest): ProgressMutationResult {
    const input = request.mutation;
    if (input.action === "replace_tasks") {
      const goal = runtime.activeGoal;
      const admission = step(undefined, {
        type: "admission",
        event: {
          type: "mutation.replace-tasks",
          currentGoalId: goal?.id,
          requestedGoalId: input.goal_id,
          currentStatus: goal?.status,
        },
      });
      if (!admission.accepted || !goal) throw new Error("Goal changed");
      const previous = readGoalTasks(ctx, goal);
      const steps = validateProgressArguments({ steps: input.steps }).steps;
      const known = new Set(previous.map((step) => step.id));
      const unknownTask = steps.some((step) => step.id && !known.has(step.id));
      if (!input.initialize && unknownTask) throw new Error("Unknown goal task ID");
      const tasks = steps.map((step) => ({ ...step, id: step.id ?? randomUUID() }));
      if (new Set(tasks.map((step) => step.id)).size !== tasks.length) {
        throw new Error("Duplicate task ID");
      }
      const next = { ...goal, tasks };
      runtime.persistGoal(next);
      runtime.activeGoal = next;
      return snapshot(next);
    }
    const mutation = validateProgressMutation(input);
    const budget = request.initialTokenBudget;
    const budgetAdmission = step(undefined, {
      type: "admission",
      event: {
        type: "mutation.budget",
        action: mutation.action,
        budgetProvided: budget !== undefined,
        budget,
      },
    });
    if (!budgetAdmission.accepted) throw new Error("Invalid initial token budget");
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([mutation, budget ?? null]))
      .digest("hex");
    // Receipts live in the same atomic goal-state entry as the mutation. Scan
    // branch history too: a retry after clear/completion must not create anew.
    for (const entry of [...goalSessionBranch(ctx.sessionManager)].reverse()) {
      if (entry.type !== "custom" || entry.customType !== "goal-state") continue;
      const receipts = (entry.data as any)?.goal?.requests;
      if (!receipts || !Object.hasOwn(receipts, mutation.request_id)) continue;
      const receipt = receipts[mutation.request_id];
      if (receipt.fingerprint !== fingerprint) {
        throw new Error("request_id was already used with different arguments");
      }
      return structuredClone(receipt.result);
    }
    const busyAdmission = step(undefined, {
      type: "admission",
      event: { type: "mutation.busy", busy: options.busy() },
    });
    if (!busyAdmission.accepted) {
      throw new Error("Finish pending permission/workflow operations before changing the goal");
    }
    const previous = runtime.activeGoal;
    let next: ActiveGoal;
    if (mutation.action === "create") {
      const earlyDecision = step(undefined, {
        type: "admission",
        event: {
          type: "mutation.create-admission",
          child: options.child,
          automaticRun: runtime.agentRunOrigin === "automatic",
          existingGoal: previous !== undefined,
          legacyQueue: runtime.legacyQueueState !== undefined,
        },
      });
      if (!earlyDecision.accepted) throw new Error(createAdmissionMessage(earlyDecision));
      const statusDecision = step(undefined, {
        type: "admission",
        event: { type: "mutation.create-status", start: mutation.start },
      });
      if (!statusDecision.accepted || !statusDecision.status) {
        throw new Error("Goal creation status rejected");
      }
      const status = statusDecision.status;
      next = createGoal(mutation.objective, budget, currentTokenTotal(ctx), status);
      next.tasks = mergeGoalTasks([], mutation.steps);
      // Retain configured finite limits on the goal. Null keeps the existing
      // configured-default inheritance semantics.
      next.continuationLimits = { ...runtime.settings.continuationLimits };
      if (statusDecision.needsModel) {
        const modelDecision = step(undefined, {
          type: "admission",
          event: {
            type: "mutation.create-prerequisite",
            stage: "model",
            available: Boolean(ctx.model),
          },
        });
        if (!modelDecision.accepted) throw new Error(createAdmissionMessage(modelDecision));
      }
      if (statusDecision.needsPendingProbe) {
        const pendingDecision = step(undefined, {
          type: "admission",
          event: {
            type: "mutation.create-prerequisite",
            stage: "pending",
            available: !ctx.hasPendingMessages(),
          },
        });
        if (!pendingDecision.accepted) throw new Error(createAdmissionMessage(pendingDecision));
      }
      if (statusDecision.needsTools) {
        const toolsDecision = step(undefined, {
          type: "admission",
          event: {
            type: "mutation.create-prerequisite",
            stage: "tools",
            available: runtime.goalToolsAvailable(),
          },
        });
        if (!toolsDecision.accepted) throw new Error(createAdmissionMessage(toolsDecision));
      }
      // Draft creation must also respect workflow ownership, but holds no lease.
      const workflow = step(undefined, {
        type: "admission",
        event: {
          type: "command.prerequisite",
          stage: "workflow",
          available: runtime.acquireWorkflow(ctx.sessionManager),
        },
      });
      if (!workflow.accepted) throw new Error("Another workflow currently owns this session");
    } else {
      const decision = step(undefined, {
        type: "admission",
        event: {
          type: "mutation.update",
          currentGoalExists: previous !== undefined,
          currentStatus: previous?.status,
          goal: previous,
          seen: runtime.modelSeenGoal,
          child: options.child,
          removeTaskIds: mutation.remove_task_ids ?? [],
        },
      });
      if (!decision.accepted) {
        const messages = {
          "no-current-goal": "No current goal. Create one with action:create",
          "stale-goal": `Task update rejected: ${decision.detail}`,
          "child-removal-forbidden":
            "Dedicated child scope removal is owned by its authenticated parent",
        } as const;
        if (decision.reason === "stale-goal" && previous) runtime.markGoalSeen(previous);
        throw new Error(messages[decision.reason] ?? "Goal task update rejected");
      }
      const previousTasks = readGoalTasks(ctx, previous);
      const tasks = mergeGoalTasks(previousTasks, mutation.steps, mutation.remove_task_ids);
      next = { ...previous, tasks };
    }
    // A new receipt always changes the mutation projection, even for a no-op
    // task patch. Reserve its one increment; accounting checkpoints add none.
    const revisionPlan = step(undefined, {
      type: "mutation_revision_plan",
      currentRevision: next.revision,
      previousRevision: previous?.revision,
    });
    next.revision = revisionPlan.baseRevision;
    const result = { ...snapshot(next), revision: revisionPlan.revision };
    // The immutable branch history is the durable request journal. Retain only
    // this receipt in the new record, rather than copying an ever-growing ledger
    // (and every old checklist snapshot) into every accounting checkpoint.
    next.requests = { [mutation.request_id]: { fingerprint, result } };
    try {
      runtime.persistGoal(next);
    } catch (error) {
      if (mutation.action === "create") runtime.releaseWorkflow();
      throw error;
    }
    runtime.activeGoal = next;
    runtime.markGoalSeen(next);
    if (mutation.action === "create") {
      const createEffects = step(undefined, {
        type: "admission",
        event: { type: "mutation.create-effects", status: next.status },
      });
      if (createEffects.accepted && createEffects.startAgentRun) {
        runtime.beginAgentRun(next.id, "manual");
        runtime.markAgentToolAttempted();
        runtime.ensureGoalContextContract(ctx, next);
      } else {
        runtime.releaseWorkflow();
        runtime.ensureInactiveGoalContextContract(ctx);
      }
    }
    runtime.updateStatus(ctx, next);
    return structuredClone(result);
  }
  return dispose;
}
