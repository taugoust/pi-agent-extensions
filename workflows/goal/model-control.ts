import {
  defineTool,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import {
  MAX_GOAL_OBJECTIVE_LENGTH,
  MAX_SAVED_GOAL_BRIEF_LENGTH,
} from "../../shared/goal-text-limits.ts";
import { Text } from "@earendil-works/pi-tui";
import {
  goalManagePresentation,
  goalManageTitle,
  goalSummary,
  normalizeGoalManageDisplay,
  type GoalManageAction,
  type GoalSummary,
} from "./presentation.js";
import { currentTokenTotal } from "./accounting.js";
import { GoalCommandController } from "./commands.js";
import {
  nextGoalInstance,
  resetGoalSafetyEpoch,
  transitionGoal,
  type GoalRuntime,
} from "./runtime.js";
import { readGoalTasks } from "../../shared/goal-progress.ts";
import {
  GOAL_TASK_SNAPSHOT_ENTRY,
  isGoalTaskSnapshot,
  placeGoalTaskContext,
} from "./task-context.ts";
import { ProgressParameters } from "../../progress/progress-state.js";
import { mergeGoalTasks } from "./mutations.ts";
import {
  completeVerifiedGoal,
  MAX_COMPLETION_SUMMARY_LENGTH,
  sameGoalCompletionState,
} from "./completion.js";
import { unmergedPrs } from "./pr-tool.ts";
import { MAX_GOAL_PRS } from "./prs.ts";
import { GOAL_WAIT_WAKE_SEMANTICS } from "./wait.js";
import { readGoalSessionActivity } from "./activity.js";
import { manageSavedGoal } from "../saved-goal-tool-control.ts";
import type { ActiveGoal } from "../../shared/goal-state.ts";
import { currentGoalQuestionHistory } from "../../shared/goal-question-journal.ts";
import { delegatedChildGoal } from "../delegated-child.ts";
import { currentDelegatedGoalExecutor } from "../goal-execution.ts";
import { piAutoCoordinatorEnabled } from "./experimental-settings.ts";

const DESCRIPTION = [
  "Manage the current goal, or with scope saved, the saved goals of this session.",
  "Current goal actions: status, pause, resume, clear, update (objective, token_budget, " +
    "remove_task_ids) and complete (paused goals only, with a summary). Use goal_reference for " +
    "current-goal briefs.",
  "Saved goal actions: list, status, create (optional brief, steps, PR refs and repos), start, " +
    "resume, pause, clear, update (optional objective, brief, task_edits, remove_task_ids and " +
    "repos, or token_budget alone), pr (host-register/remove a Pi Auto PR) and complete " +
    "(summary, task_evidence, optional owner_override_reason). Briefs are saved-Goal " +
    "instructions shown in expanded results " +
    "only. Repos default only to the repository containing the owner Pi cwd. " +
    "Container workspaces require an explicit list.",
  "Saved create/update accept an optional model selector for new coordinator attempts. " +
    "A retained live worker keeps its model.",
  "Saved creation is always paused. Use a separate start action to begin it.",
  "Saved goal actions other than list and create take a goal_id. Nothing else takes an ID.",
  "A call is rejected if the goal changed since you last saw it. The error shows the new state.",
  "Changing a goal needs a new user instruction, except creating and starting subGoals under " +
    "saved Goals this session owns.",
].join(" ");

const TaskId = Type.String({ minLength: 1, maxLength: 128 });
const Parameters = Type.Object(
  {
    action: Type.Union(
      [
        "status",
        "list",
        "start",
        "create",
        "update",
        "pause",
        "resume",
        "clear",
        "complete",
        "pr",
      ].map((value) => Type.Literal(value)),
    ),
    scope: Type.Optional(Type.Union([Type.Literal("current"), Type.Literal("saved")])),
    goal_id: Type.Optional(
      Type.String({ minLength: 1, maxLength: 128, description: "Saved goals only." }),
    ),
    parent: Type.Optional(
      Type.Union([TaskId, Type.Null()], {
        description: "Saved create/update only. Parent Goal ID in this session. Null detaches it.",
      }),
    ),
    offset: Type.Optional(
      Type.Integer({ minimum: 0, maximum: 1000, description: "Saved list paging." }),
    ),
    brief: Type.Optional(
      Type.String({
        maxLength: MAX_SAVED_GOAL_BRIEF_LENGTH,
        description:
          "Saved create/update only. Plain text instructions for the coordinator, up to 4000 " +
          "characters. Empty clears it. Current goals use goal_reference instead.",
      }),
    ),
    objective: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_GOAL_OBJECTIVE_LENGTH,
        description:
          "One plain sentence at a glance. Saved create/update and current update accept it. " +
          "Put saved-Goal instructions in brief, current-Goal instructions in goal_reference, " +
          "and task details in steps.",
      }),
    ),
    repos: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
        minItems: 1,
        maxItems: 32,
        description:
          "Git roots the Goal's coordinator works in. Saved create/update only. " +
          "management.repos only labels the Taskwarrior task.",
      }),
    ),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 512,
        description:
          "Saved create/update only. Coordinator model selector, like subagent model. " +
          "Omit to keep the configured default or the saved selection.",
      }),
    ),
    steps: Type.Optional(ProgressParameters.properties.steps),
    prs: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: 512 }), {
        maxItems: MAX_GOAL_PRS,
        description: "PR references to verify and record (Pi Auto execution caps at 32).",
      }),
    ),
    management: Type.Optional(
      Type.Object(
        {
          repos: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 4096 }), {
              maxItems: 50,
              description:
                "Repositories recorded on the Taskwarrior task. The first becomes its project. " +
                "They do not change where the coordinator works. Use the top-level repos for that.",
            }),
          ),
          priority: Type.Optional(
            Type.Union([Type.Literal("H"), Type.Literal("M"), Type.Literal("L"), Type.Null()]),
          ),
          depends: Type.Optional(Type.Array(TaskId, { maxItems: 50 })),
          wait: Type.Optional(Type.Union([Type.String({ format: "date-time" }), Type.Null()])),
          scheduled: Type.Optional(Type.Union([Type.String({ format: "date-time" }), Type.Null()])),
          piAuto: Type.Optional(Type.Boolean()),
          linkedIssue: Type.Optional(
            Type.Union([Type.String({ minLength: 1, maxLength: 4096 }), Type.Null()]),
          ),
        },
        {
          additionalProperties: false,
          description:
            "Taskwarrior saved create/update only. Dependencies are Goal IDs. " +
            "Dates use ISO 8601. Creation stays paused.",
        },
      ),
    ),
    token_budget: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
    pr: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 512,
        description: "Published PR reference, saved Pi Auto Goals only.",
      }),
    ),
    remove: Type.Optional(
      Type.Boolean({ description: "Remove this registered PR if coverage remains." }),
    ),
    summary: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_COMPLETION_SUMMARY_LENGTH,
        description: "What was done and how it was verified.",
      }),
    ),
    owner_override_reason: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 1000,
        description:
          "Main agent saved complete only. Quote the owner's explicit instruction to complete " +
          "with unfinished tasks or unmerged PRs. Recorded durably as left open. Max 1000 bytes.",
      }),
    ),
    task_evidence: Type.Optional(
      Type.Array(
        Type.Object(
          { task_id: TaskId, evidence: Type.String({ minLength: 1, maxLength: 1000 }) },
          { additionalProperties: false },
        ),
        { maxItems: 50 },
      ),
    ),
    task_edits: Type.Optional(
      Type.Array(
        Type.Object(
          {
            id: Type.Optional(TaskId),
            text: Type.Optional(Type.String({ minLength: 1 })),
            before_task_id: Type.Optional(Type.Union([TaskId, Type.Null()])),
          },
          { additionalProperties: false },
        ),
        {
          maxItems: 50,
          description:
            "Edit or move a task by id, or add one without id. before_task_id places it before " +
            "that task, null places it last.",
        },
      ),
    ),
    remove_task_ids: Type.Optional(Type.Array(TaskId, { maxItems: 50 })),
  },
  { additionalProperties: false },
);
type Params = Static<typeof Parameters>;

const text = (value: string) => [{ type: "text" as const, text: value }];

/** Keep successful saved creation's paused state and next action explicit. */
/** Told on start and resume, so the parent hands the work over instead of doing it too. */
const COORDINATOR_OWNS_WORK =
  "A coordinator now does this goal's work. Don't do that work yourself or check on it. " +
  "You are told when it finishes or needs you.";

/** The user's view of a saved-goal result. The model still gets the full JSON. */
function savedGoalPresentation(action: GoalManageAction, result: any) {
  if (Array.isArray(result?.goals)) {
    const goals = result.goals.map(goalSummary).filter(Boolean) as GoalSummary[];
    return goalManagePresentation(action, undefined, { goals });
  }
  const goal = goalSummary(result?.goal);
  const brief = typeof result?.goal?.brief === "string" ? result.goal.brief : undefined;
  return goalManagePresentation(
    action,
    goal?.objective,
    goal ? { goal, ...(brief ? { brief } : {}) } : undefined,
  );
}

function savedGoalOutput(action: string, result: any): string {
  if (action === "start" || action === "resume")
    return JSON.stringify({ ...result, message: COORDINATOR_OWNS_WORK });
  const piAuto = result?.goal?.child?.backend === "pi-auto";
  const draftId = result?.goal?.piAuto?.draftId;
  if (action === "pause" && piAuto && typeof draftId === "string")
    return JSON.stringify({ ...result, message: piAutoLandingSteps(draftId) });
  if (action === "pr" && piAuto)
    return JSON.stringify({
      ...result,
      message:
        "Mark the checklist steps the landing finished as completed with goal_manage update. " +
        "Pi follows the PR and completes the Goal once it merged with green CI.",
    });
  if (action !== "create") return JSON.stringify(result);
  const goalId = result.goal.id;
  const message =
    `Goal paused. To start it, use goal_manage with scope:"saved", ` +
    `action:"start", goal_id:"${goalId}".`;
  return JSON.stringify({ ...result, message });
}

/** The owner's next steps after Pause sealed a Pi Auto Draft. */
function piAutoLandingSteps(draftId: string) {
  return (
    `Goal paused. Its Draft ${draftId} is sealed. If its coordinator asked to publish, land ` +
    `it now. Run subagent with mode:"draft", draft_id:"${draftId}" and action:"review", then ` +
    'action:"apply", then action:"publish". Publish pushes from this host and opens the PR, so ' +
    "the coordinator's checkout needs no remote. Then register the PR with goal_manage " +
    'action:"pr".'
  );
}

export const PI_AUTO_SAVED_GOAL_GUIDELINE =
  "When the user asks to start a Goal, or for work that ends in a PR, create a saved Goal with " +
  "goal_manage scope saved, then start it. It runs as a Pi Auto Goal with its own workers. " +
  "Don't do that work yourself in this checkout. Its coordinator can't push, so you land its " +
  "work as the owner when it asks, without a new user instruction. Pause the Goal, run subagent " +
  'with mode:"draft" and its draft_id for review, apply and publish, register the PR with ' +
  'goal_manage action:"pr" and mark the landing steps completed.';
export const PI_AUTO_CURRENT_GOAL_BLOCK =
  "Goals here are saved Pi Auto Goals. Create it with goal_manage scope saved, action create, " +
  "then start it. update_progress create is off while the Pi Auto default is on.";
export const PI_AUTO_PROGRESS_GUIDELINE =
  "Don't use update_progress create for a Goal or a PR request. Save it with goal_manage " +
  "scope saved instead.";

/** Current-scope controls share the single runtime record; saved-scope controls
 * dispatch to the authenticated parent's independent Goal registry. */
export function registerGoalManagement(pi: ExtensionAPI, runtime: GoalRuntime) {
  pi.on("before_agent_start", (event) => {
    if (
      !currentDelegatedGoalExecutor()?.hasLocalAuthenticatedFullBridge?.() ||
      !piAutoCoordinatorEnabled(runtime.settings.experimental)
    )
      return;
    // update_progress create is listed first and otherwise wins for "start a Goal".
    const guidelines = event.systemPromptOptions.toolGuidelines;
    guidelines.update_progress?.push(PI_AUTO_PROGRESS_GUIDELINE);
    guidelines.goal_manage?.push(PI_AUTO_SAVED_GOAL_GUIDELINE);
  });
  // Guidelines alone lost to update_progress create in half of the live runs. In Main,
  // a new Goal under the Pi Auto default is a saved Goal; workers keep their own tasks.
  pi.on("tool_call", (event) => {
    if (
      event.toolName !== "update_progress" ||
      (event.input as { action?: unknown } | undefined)?.action !== "create" ||
      process.env.PI_TUI_WORKER_MANIFEST ||
      process.env.PI_SUBAGENT_ID ||
      !currentDelegatedGoalExecutor()?.hasLocalAuthenticatedFullBridge?.() ||
      !piAutoCoordinatorEnabled(runtime.settings.experimental)
    )
      return;
    return { block: true, reason: PI_AUTO_CURRENT_GOAL_BLOCK };
  });
  /** Reject fields that don't belong to a current-goal action. */
  function checkCurrentFields(params: Params) {
    const savedOnly =
      params.action === "list" ||
      params.action === "start" ||
      params.action === "pr" ||
      params.goal_id !== undefined ||
      params.parent !== undefined ||
      params.offset !== undefined ||
      params.task_evidence !== undefined ||
      params.owner_override_reason !== undefined ||
      params.task_edits !== undefined ||
      params.prs !== undefined ||
      params.repos !== undefined ||
      params.pr !== undefined ||
      params.remove !== undefined ||
      params.brief !== undefined ||
      params.model !== undefined ||
      params.management !== undefined;
    if (savedOnly)
      throw new Error(
        "list, start, pr and the goal_id, offset, task_evidence, task_edits, prs, repos, pr, " +
          "remove, brief, model and management fields require scope:saved",
      );
    if (params.action === "create")
      throw new Error(
        "Create the current goal with update_progress action:create. goal_manage create is for " +
          "scope:saved only",
      );
    if (params.action !== "complete" && params.summary !== undefined)
      throw new Error("Summary is complete-only");
    if (params.action === "status") return;
    if (params.steps !== undefined) throw new Error("Use update_progress for task mutations");
    const updateOnly =
      params.objective !== undefined ||
      params.token_budget !== undefined ||
      params.remove_task_ids !== undefined;
    if (params.action !== "update" && updateOnly)
      throw new Error("Objective, budget and task removal are update-only");
  }

  /** The current goal, if this call may change it. */
  function goalToChange(action: string): ActiveGoal {
    if (runtime.agentRunOrigin === "automatic")
      throw new Error(
        "Goal controls require a new user instruction, not an automatic continuation",
      );
    const goal = runtime.activeGoal;
    if (!goal) throw new Error("No current goal");
    const stale = runtime.staleGoalReason(goal);
    if (stale) throw new Error(`Goal ${action} rejected: ${stale}`);
    return goal;
  }

  async function complete(
    goal: ActiveGoal,
    summary: string,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ) {
    if (goal.status !== "paused")
      throw new Error(
        "Explicit completion requires a paused goal. Active autonomous completion uses " +
          "goal_complete",
      );
    const validatedGoal = { ...goal };
    // The same merge gate as goal_complete: every recorded PR is merged with green CI.
    const unmerged = await unmergedPrs(runtime, ctx, signal).catch(
      (error) =>
        `its PRs could not be checked (${error instanceof Error ? error.message : String(error)})`,
    );
    if (unmerged) throw new Error(`Goal completion rejected: ${unmerged}.`);
    if (!sameGoalCompletionState(validatedGoal, runtime.activeGoal))
      throw new Error("Goal completion rejected: the goal changed while its PRs were checked.");
    goal = runtime.activeGoal!;
    completeVerifiedGoal(runtime, ctx, goal, summary);
    runtime.ensureInactiveGoalContextContract(ctx);
    runtime.markGoalSeen();
    return {
      content: text(`Goal complete: ${summary}`),
      details: {
        goal_id: goal.id,
        summary,
        presentation: goalManagePresentation("complete", goal.text),
      },
      terminate: true,
    };
  }

  function pauseOrClear(goal: ActiveGoal, action: "pause" | "clear", ctx: ExtensionContext) {
    const commands = new GoalCommandController(runtime);
    if (action === "pause") commands.pauseGoal(ctx);
    else commands.clearGoal(ctx);
    runtime.markGoalSeen();
    const message =
      action === "pause"
        ? "Goal paused. Wait for explicit resume."
        : "Goal cleared and retained in history. Not marked complete.";
    return {
      content: text(message),
      details: { goalId: goal.id, presentation: goalManagePresentation(action, goal.text) },
      terminate: action === "pause",
    };
  }

  function updated(goal: ActiveGoal, params: Params, ctx: ExtensionContext): ActiveGoal {
    const next = nextGoalInstance(goal);
    if (params.objective !== undefined) {
      if (!params.objective.trim()) throw new Error("Provide a concrete goal outcome");
      if (params.objective.trim().length > MAX_GOAL_OBJECTIVE_LENGTH)
        throw new Error(
          `Keep the goal objective to at most ${MAX_GOAL_OBJECTIVE_LENGTH} characters`,
        );
    }
    if (params.token_budget !== undefined && params.token_budget <= next.tokensUsed)
      throw new Error("The new budget must exceed tokens already used");
    return {
      ...next,
      text: params.objective?.trim() ?? next.text,
      tokenBudget: params.token_budget ?? next.tokenBudget,
      tokenBudgetExplicit: params.token_budget !== undefined ? true : next.tokenBudgetExplicit,
      tasks: mergeGoalTasks(readGoalTasks(ctx, goal), [], params.remove_task_ids),
    };
  }

  function resumed(goal: ActiveGoal, ctx: ExtensionContext): ActiveGoal {
    if (goal.status === "active" && !goal.waiting) throw new Error("Goal is already active");
    const next = nextGoalInstance(goal);
    if (next.tokenBudget !== undefined && next.tokensUsed >= next.tokenBudget)
      throw new Error("Goal budget is exhausted. Explicitly update it before resuming");
    const wake = goal.waiting
      ? { lastWake: { at: Date.now(), reason: "explicit_resume" as const } }
      : {};
    return resetGoalSafetyEpoch(
      transitionGoal(
        { ...next, waiting: undefined, ...wake, baselineTokens: currentTokenTotal(ctx) },
        "active",
      ),
    );
  }

  /** Persist an updated or resumed goal and take or release the session's workflow. */
  function commit(goal: ActiveGoal, next: ActiveGoal, ctx: ExtensionContext) {
    const retainedWorkflow = runtime.ownsWorkflow(goal);
    if (next.status === "active") {
      if (!ctx.model) throw new Error("Select a model before enabling Goal");
      runtime.assertGoalToolsAvailable();
      if (!runtime.acquireWorkflow(ctx.sessionManager))
        throw new Error("Another workflow currently owns this session");
    }
    try {
      runtime.persistGoal(next);
    } catch (error) {
      if (!retainedWorkflow) runtime.releaseWorkflow();
      throw error;
    }
    if (!next.waiting) runtime.clearGoalWaitTimer();
    if (next.status === "active") {
      runtime.beginAgentRun(next.id, "manual");
      runtime.markAgentToolAttempted();
      runtime.ensureGoalContextContract(ctx, next);
    } else runtime.ensureInactiveGoalContextContract(ctx);
    runtime.updateStatus(ctx, next);
    if (next.waiting) runtime.restoreGoalWaitTimer(ctx);
  }

  async function status(action: string, ctx: ExtensionContext) {
    const sessionActivity =
      action === "status" ? await readGoalSessionActivity(ctx, runtime.lifetime) : undefined;
    const saved = await delegatedChildGoal?.refreshSavedGoal(ctx);
    const goal = runtime.activeGoal;
    runtime.markGoalSeen(goal);
    const state = goal && {
      id: goal.id,
      ...saved,
      revision: goal.revision,
      objective: goal.text,
      status: goal.status,
      waiting: goal.waiting ?? null,
      lastTaskUpdateAt: goal.lastTaskUpdateAt ?? null,
      lastWake: goal.lastWake ?? null,
      lastBlocker: goal.lastBlocker ?? null,
      wakeSemantics: GOAL_WAIT_WAKE_SEMANTICS,
      questionHistory: await currentGoalQuestionHistory(ctx.sessionManager.getSessionId()),
      ...(sessionActivity ? { sessionActivity } : {}),
      tokenBudget: goal.tokenBudget,
      continuationLimits: goal.continuationLimits,
      effectiveLimits: runtime.continuationLimits,
      tasks: readGoalTasks(ctx, goal),
    };
    return {
      content: text(state ? JSON.stringify(state) : "No current goal."),
      details: {
        presentation: goalManagePresentation(action as GoalManageAction, goal?.text, {
          ...(state ? { goal: goalSummary(state) } : {}),
        }),
        goal: state ?? null,
      },
    };
  }

  pi.registerTool(
    defineTool({
      name: "goal_manage",
      label: "Goal manage",
      executionMode: "sequential",
      description: DESCRIPTION,
      promptSnippet:
        "Inspect or manage the current goal, or create paused and manage saved goals " +
        "with scope saved.",
      promptGuidelines: [
        "Keep objectives to one plain sentence of at most 200 characters. Put saved-Goal " +
          "instructions in brief, current-Goal instructions in goal_reference, and task details " +
          "in tasks.",
        "After a pause, blocker or safety limit, wait for the user to resume the goal. Task " +
          "updates never resume a goal.",
        "To complete a paused goal when the user asks, use goal_manage complete with a summary. " +
          "For saved Goals the main agent can supply owner_override_reason with the owner's " +
          "explicit instruction to leave unfinished tasks and PRs open. Don't resume it first.",
        "A running saved goal belongs to its coordinator, which completes it. Don't pause or " +
          "complete it yourself unless the user asks.",
        "The main agent can own several master Goals. Use goal_manage saved create with parent " +
          "set to an owned Goal ID for each subGoal, and management.depends for ordering. Then " +
          "start each separately. Each gets an independent coordinator. Coordinators propose " +
          "splits through request_guidance. The main owner creates and starts their subGoals.",
      ],
      parameters: Parameters,
      renderCall(args, theme) {
        return new Text(theme.fg("toolTitle", theme.bold(goalManageTitle(args))), 0, 0);
      },
      renderResult(result, { expanded }, theme, context) {
        const display = normalizeGoalManageDisplay(result, context.isError, expanded);
        return new Text(theme.fg(display.isError ? "error" : "toolOutput", display.text), 0, 0);
      },
      async execute(toolCallId, params, signal, _update, ctx) {
        signal?.throwIfAborted();
        if (params.scope === "saved") {
          const result = await manageSavedGoal({ ...params, request_id: toolCallId }, ctx, signal);
          return {
            content: text(savedGoalOutput(params.action, result)),
            details: {
              scope: "saved",
              savedGoals: result,
              presentation: savedGoalPresentation(params.action, result),
            },
          };
        }
        checkCurrentFields(params);
        if (params.action === "status") return status(params.action, ctx);
        const goal = goalToChange(params.action);
        switch (params.action) {
          case "complete":
            return await complete(goal, params.summary?.trim() ?? "", ctx, signal);
          case "pause":
          case "clear":
            return pauseOrClear(goal, params.action, ctx);
          case "update":
            commit(goal, updated(goal, params, ctx), ctx);
            break;
          case "resume":
            commit(goal, resumed(goal, ctx), ctx);
            break;
        }
        return status(params.action, ctx);
      },
    }),
  );

  pi.on("context", (event, ctx) => {
    const goal = runtime.activeGoal;
    runtime.markGoalSeen(goal);
    const snapshots = ctx.sessionManager
      .getBranch()
      .flatMap((entry) =>
        entry.type === "custom" &&
        entry.customType === GOAL_TASK_SNAPSHOT_ENTRY &&
        isGoalTaskSnapshot(entry.data)
          ? [entry.data]
          : [],
      );
    const placed = placeGoalTaskContext(
      event.messages,
      snapshots,
      goal && { goalId: goal.id, content: goalContext(goal, readGoalTasks(ctx, goal)) },
    );
    if (placed.snapshot) pi.appendEntry(GOAL_TASK_SNAPSHOT_ENTRY, placed.snapshot);
    return { messages: placed.messages as typeof event.messages };
  });
}

function goalContext(goal: ActiveGoal, tasks: unknown) {
  const data = {
    revision: goal.revision,
    status: goal.status,
    waiting: goal.waiting ?? null,
    lastTaskUpdateAt: goal.lastTaskUpdateAt ?? null,
    lastWake: goal.lastWake ?? null,
    lastBlocker: goal.lastBlocker ?? null,
    objective: goal.text,
    tasks,
  };
  const guidance =
    goal.status === "active"
      ? "Keep working toward the outcome. Don't call goal_complete while a required task is " +
        "unfinished. If only delegated results or external work remain, arrange for them to " +
        "notify you. Write a short visible reply, then call goal_wait with no sibling tools. " +
        "Ending a turn with only a progress update starts " +
        "another turn automatically. Having a child running is not by itself a reason to wait."
      : "The goal is not running. Only the user can resume it. If the user asks to complete a " +
        "verified paused goal, use goal_manage complete with a summary. Don't resume it first.";
  return (
    `Current goal data: ${JSON.stringify(data)}\nUpdate tasks with update_progress, sending ` +
    `only changed or new steps. Keep user-facing status text brief and plain. ${guidance}`
  );
}
