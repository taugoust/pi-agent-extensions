import type { ActiveGoal } from "../shared/goal-state.ts";
import type { GoalContinuationLimits } from "../shared/delegated-goal-policy.ts";
import { validateDelegatedGoals } from "./delegated-goals.ts";
import type { DelegatedGoalEntry } from "./delegated-goal-contract.ts";

export const BINDING = "delegated-goal-child-binding-v1";
type Goal = ActiveGoal;
type Limits = GoalContinuationLimits;
export type Phase =
  | "unbound"
  | "bound"
  | "activating"
  | "active"
  | "pausing"
  | "stopped"
  | "rebind_required"
  | "closed";
export type State = {
  sessionId: string;
  phase: Phase;
  binding?: string;
  progressId?: string;
  confirmedLimits: Limits;
  activatedGoalId?: string;
  resume?: { goalId: string; activationId: string; progressId?: string };
};
/** Runtime and session facts are read by the shell, never by step. */
export type Observation = {
  sessionId: string;
  activeGoal?: Goal;
  branch: any[];
  policyRevision: number;
};
type Expected = { entryId: string; childGoalId: string; activationId: string };
type ViewInput = {
  goal?: Goal;
  completed?: { summary: string };
  tasks: Goal["tasks"];
  terminal?: { goalId: string; summary?: string; reason?: string };
};
export type Event =
  | { type: "restore"; observation: Observation }
  | { type: "current" | "snapshot" | "activity"; observation: Observation; expected?: Expected }
  | { type: "story"; observation: Observation; at?: number }
  | ({ type: "view" } & ViewInput)
  | {
      type: "bootstrap";
      observation: Observation;
      entryId: string;
      idle: boolean;
      pending: boolean;
    }
  | { type: "bound"; entryId: string }
  | { type: "prepare"; goal: Goal; entry: Readonly<DelegatedGoalEntry> }
  | { type: "activation-result"; observation: Observation }
  | { type: "pause"; observation: Observation; expected: Expected }
  | { type: "pause-result"; observation: Observation }
  | {
      type: "limits";
      observation: Observation;
      expected: Expected;
      revision: number;
      entry: Readonly<DelegatedGoalEntry>;
    }
  | { type: "limits-result"; limits: Limits }
  | { type: "operation-failed"; observation: Observation }
  | {
      type: "resume";
      observation: Observation;
      expected: Expected;
      entry?: Readonly<DelegatedGoalEntry>;
      idle: boolean;
      pending: boolean;
    }
  | { type: "resume-result"; observation: Observation }
  | { type: "still-open" | "confirmed-limits" }
  | { type: "context"; sessionId: string }
  | { type: "shutdown" };
export type Effect =
  | { type: "recorder"; goalId: string }
  | { type: "binding"; goalId?: string; progressId: string }
  | { type: "limits"; limits: Limits }
  | { type: "pause" }
  | { type: "record"; at: number }
  | { type: "observe"; goal: Goal; at?: number }
  | { type: "tasks"; goal: Goal };
export type Rejection =
  | "stale"
  | "ownership"
  | "identity"
  | "activation"
  | "lineage"
  | "foreign-binding"
  | "already-bound"
  | "existing-goal"
  | "busy"
  | "activation-failed"
  | "pause-failed"
  | "foreign-policy"
  | "invalid-metadata"
  | "policy-changed"
  | "already-active"
  | "missing-metadata"
  | "foreign-metadata"
  | "missing-goal"
  | "checklist-changed"
  | "resume-failed";
export type Result =
  | { state: State; rejection: Rejection; message: string }
  | {
      state: State;
      effects: Effect[];
      goal?: Goal;
      completed?: ReturnType<typeof retainedGoalCompletion>;
      allowed?: boolean;
      view?: ReturnType<typeof goalView>;
    };
export function initialState(sessionId: string, limits: Limits): State {
  return { sessionId, phase: "unbound", confirmedLimits: { ...limits } };
}
function phase(state: State, goal?: Goal): Phase {
  if (state.phase === "closed") return "closed";
  if (!state.binding) return "unbound";
  if (!goal) return "bound";
  return goal.status === "active" ? "active" : "stopped";
}
function projection(state: State, observation: Observation) {
  const completed = observation.activeGoal
    ? undefined
    : retainedGoalCompletion(observation.branch, state.binding, state.progressId);
  return { goal: observation.activeGoal ?? completed?.state, completed };
}
function current(state: State, observation: Observation, expected?: Expected): Result | undefined {
  const reject = (rejection: Rejection, message: string, next = state): Result => ({
    state: next,
    rejection,
    message,
  });
  if (state.phase === "closed" || observation.sessionId !== state.sessionId)
    return reject("stale", "Stale child goal service");
  if (expected?.entryId !== undefined && state.binding !== expected.entryId)
    return reject("ownership", "Child goal ownership changed");
  if (expected?.childGoalId !== undefined) {
    const completed = retainedGoalCompletion(observation.branch, state.binding, state.progressId);
    const goalId = observation.activeGoal?.id ?? completed?.state.id;
    if (goalId !== expected.childGoalId) return reject("identity", "Child goal identity changed");
    const activationId =
      observation.activeGoal?.activationId ?? completed?.state.activationId ?? expected.childGoalId;
    if (expected.activationId !== activationId)
      return reject("activation", "Child goal activation changed");
  }
  const goal = observation.activeGoal;
  if (goal && state.progressId && (goal.progressId ?? goal.id) !== state.progressId)
    return reject("lineage", "Child goal lineage changed", { ...state, phase: "rebind_required" });
}
function bindProgress(state: State, goal: Goal): Result {
  const progressId = goal.progressId ?? goal.id;
  if (state.progressId && state.progressId !== progressId)
    return {
      state: { ...state, phase: "rebind_required" },
      rejection: "lineage",
      message: "Child goal lineage changed",
    };
  return {
    state: { ...state, progressId },
    effects: state.progressId ? [] : [{ type: "binding", goalId: state.binding, progressId }],
  };
}
function goalView({ goal, completed, terminal, tasks }: ViewInput) {
  const terminalSummary =
    terminal?.goalId === goal?.id ? (terminal?.summary ?? terminal?.reason ?? null) : null;
  return goal
    ? {
        status: goal.status,
        tasks,
        tokensUsed: goal.tokensUsed,
        automaticTurns: goal.automaticModelTurns,
        noProgressTurns: goal.toolFreeRepeatCount,
        summary: completed?.summary ?? terminalSummary,
        waiting: goal.waiting?.reason ?? null,
        prs: goal.prs ?? [],
        checks: goal.checks ?? [],
        diagnostics: {
          waitDeadline: goal.waiting?.resumeAt ?? null,
          lastTaskUpdateAt: goal.lastTaskUpdateAt ?? null,
          lastWake: goal.lastWake ?? null,
          lastBlocker: goal.lastBlocker ?? null,
        },
      }
    : null;
}
/** Pure binding authority. Command serialization and all runtime effects stay in the shell. */
export type ResumeResult = Exclude<Result, { rejection: string }> & { goal: Goal };
export function step(
  state: State,
  event: Extract<Event, { type: "resume" }>,
): ResumeResult | Extract<Result, { rejection: string }>;
export function step(state: State, event: Event): Result;
export function step(state: State, event: Event): Result {
  const accept = (next = state, effects: Effect[] = []): Result => ({ state: next, effects });
  const reject = (rejection: Rejection, message: string): Result => ({ state, rejection, message });
  switch (event.type) {
    case "restore": {
      let restored = state;
      for (const entry of event.observation.branch) {
        if (
          entry.type === "custom" &&
          entry.customType === BINDING &&
          typeof entry.data?.goalId === "string"
        )
          restored = {
            ...restored,
            binding: entry.data.goalId,
            progressId:
              typeof entry.data.progressId === "string" ? entry.data.progressId : undefined,
          };
      }
      restored = { ...restored, phase: phase(restored, event.observation.activeGoal) };
      const effects: Effect[] = restored.binding
        ? [{ type: "recorder", goalId: restored.binding }]
        : [];
      if (restored.binding && event.observation.activeGoal) {
        const bound = bindProgress(restored, event.observation.activeGoal);
        if ("rejection" in bound) return bound;
        return accept(bound.state, [...effects, ...bound.effects]);
      }
      return accept(restored, effects);
    }
    case "context":
      return {
        ...accept(),
        allowed: state.phase !== "closed" && event.sessionId === state.sessionId,
      };
    case "shutdown":
      return accept({ ...state, phase: "closed" });
    case "still-open":
      return { ...accept(), allowed: state.phase !== "closed" };
    case "confirmed-limits":
      return accept(state, [{ type: "limits", limits: state.confirmedLimits }]);
    case "view":
      return { state, effects: [], view: goalView(event) };
    case "story": {
      const projected = projection(state, event.observation);
      return {
        state,
        ...projected,
        effects: projected.goal ? [{ type: "observe", goal: projected.goal, at: event.at }] : [],
      };
    }
    case "bound":
      return accept(
        { ...state, binding: event.entryId, phase: "activating", activatedGoalId: undefined },
        [
          { type: "recorder", goalId: event.entryId },
          { type: "limits", limits: state.confirmedLimits },
        ],
      );
    case "prepare": {
      const goal = {
        ...event.goal,
        id: event.entry.id,
        brief: event.entry.brief,
        tokensUsed: event.entry.tokensUsed,
        automaticModelTurns: event.entry.automaticTurns,
        toolFreeRepeatCount: event.entry.noProgressTurns,
        tasks: structuredClone(event.entry.tasks),
        prs: structuredClone(event.entry.prs ?? []),
        checks: structuredClone(event.entry.checks ?? []),
      };
      const bound = bindProgress(state, goal);
      if ("rejection" in bound) return bound;
      return { ...bound, state: { ...bound.state, activatedGoalId: goal.id }, goal };
    }
    case "limits-result":
      return accept({ ...state, confirmedLimits: { ...event.limits } }, [
        { type: "limits", limits: { ...event.limits } },
      ]);
    case "operation-failed":
      return accept({ ...state, phase: phase(state, event.observation.activeGoal) });
    case "pause-result":
      if (event.observation.activeGoal?.status === "active")
        return reject("pause-failed", "Child goal did not pause");
      return accept({ ...state, phase: phase(state, event.observation.activeGoal) });
  }
  const invalid = current(
    state,
    event.observation,
    "expected" in event ? event.expected : undefined,
  );
  if (invalid) return invalid;
  const { goal, completed } = projection(state, event.observation);
  const observed = { ...state, phase: phase(state, goal) };
  const running = goal?.status === "active" || goal?.status === "complete";
  switch (event.type) {
    case "current":
    case "activity":
      return accept(observed);
    case "snapshot":
      return {
        state: observed,
        goal,
        completed,
        effects: [
          ...(completed && Number.isSafeInteger(completed.endedAt)
            ? [{ type: "record" as const, at: completed.endedAt }]
            : []),
          ...(goal ? [{ type: "tasks" as const, goal }] : []),
        ],
      };
    case "bootstrap":
      if (state.binding && state.binding !== event.entryId)
        return reject("foreign-binding", "Dedicated child belongs to another goal");
      if (state.binding)
        return reject(
          "already-bound",
          "Dedicated child is already bound. Existing sessions require Resume",
        );
      if (event.observation.activeGoal)
        return reject("existing-goal", "Dedicated child already has a goal. Inspect or resume it");
      if (!event.idle || event.pending) return reject("busy", "Dedicated child is not idle");
      return accept();
    case "activation-result":
      if (!state.activatedGoalId || goal?.id !== state.activatedGoalId || !running)
        return reject("activation-failed", "Child goal activation failed");
      return accept(observed);
    case "pause":
      return accept(
        { ...state, phase: "pausing" },
        event.observation.activeGoal?.status === "active" ? [{ type: "pause" }] : [],
      );
    case "limits":
      if (event.entry.id !== event.expected.entryId)
        return reject("foreign-policy", "Limit policy belongs to another goal");
      break;
    case "resume":
      if (!event.idle || event.pending) return reject("busy", "Dedicated child is not idle");
      if (event.observation.activeGoal?.status === "active")
        return reject("already-active", "Child goal already active");
      if (!event.entry)
        return reject("missing-metadata", "Resume requires current delegated goal metadata");
      if (event.entry.id !== event.expected.entryId)
        return reject("foreign-metadata", "Resume metadata belongs to another goal");
      break;
    case "resume-result":
      if (
        !state.resume?.progressId ||
        state.progressId !== state.resume.progressId ||
        goal?.id !== state.resume.goalId ||
        (goal?.activationId ?? goal?.id) === state.resume.activationId ||
        !running
      )
        return reject("resume-failed", "Child goal resume failed");
      return accept({ ...observed, resume: undefined });
  }
  try {
    validateDelegatedGoals({ version: 1, revision: 0, entries: [structuredClone(event.entry!)] });
  } catch (error) {
    return reject(
      "invalid-metadata",
      error instanceof Error ? error.message : "Invalid goal metadata",
    );
  }
  if (event.type === "limits") {
    if (event.observation.policyRevision !== event.revision)
      return reject("policy-changed", "Child goal policy changed");
    return accept(observed, [
      { type: "limits", limits: { ...event.entry.continuationLimits! } as Limits },
    ]);
  }
  const active = event.observation.activeGoal;
  if (!active) return reject("missing-goal", "Child goal is missing");
  const entry = event.entry!;
  const recoveredTasks = new Map((active.tasks ?? []).map((task) => [task.id, task]));
  const ownerTaskIds = new Set(entry.tasks.map((task) => task.id));
  if ([...recoveredTasks.keys()].some((id) => !id || !ownerTaskIds.has(id)))
    return reject(
      "checklist-changed",
      "Resume checklist omits retained tasks. Child state is unchanged. Refresh before retrying",
    );
  // The owner edits checklist metadata, not execution progress. Its last observation
  // can predate a controller crash, so matching stable IDs keep their durable status.
  const tasks = entry.tasks.map((task) => ({
    ...task,
    status: recoveredTasks.get(task.id)?.status ?? task.status,
  }));
  return {
    state: {
      ...state,
      phase: "activating",
      resume: {
        goalId: event.expected.childGoalId,
        activationId: event.expected.activationId,
        progressId: state.progressId,
      },
    },
    effects: [],
    goal: {
      ...active,
      tasks,
      text: entry.text,
      brief: entry.brief,
      tokenBudget: entry.tokenBudget ?? undefined,
      tokenBudgetExplicit: entry.tokenBudget !== null,
      continuationLimits: entry.continuationLimits,
      prs: structuredClone(entry.prs ?? []),
      checks: structuredClone(entry.checks ?? []),
    },
  };
}

/** A completed goal-history record of the bound lineage with a non-empty summary. */
function isCompletedHistory(entry: any, boundProgressId: string) {
  const history = entry?.data;
  return (
    entry?.type === "custom" &&
    entry.customType === "goal-history" &&
    history?.status === "completed" &&
    history.progressId === boundProgressId &&
    typeof history.id === "string" &&
    typeof history.summary === "string" &&
    history.summary.trim()
  );
}

/** The completed state was active under its own contract and lineage. */
function completedUnderContract(
  state: any,
  contract: any,
  historyId: string,
  boundProgressId: string,
) {
  const activationMatches =
    state?.activationId === undefined || contract?.details?.activationId === state.activationId;
  return (
    state?.status === "complete" &&
    (state.progressId ?? state.id) === boundProgressId &&
    contract?.details?.state === "active" &&
    contract.details.goalId === historyId &&
    activationMatches
  );
}

/** The engine's successful goal_complete result for exactly this summary. */
function isAcceptedCompletion(e: any, history: any) {
  const message = e.message;
  const confirmsSummary = (part: any) =>
    part.type === "text" && part.text === `Goal complete: ${history.summary}`;
  return (
    e.type === "message" &&
    message?.role === "toolResult" &&
    message.toolName === "goal_complete" &&
    message.isError !== true &&
    message.details?.goal_id === history.id &&
    message.details?.summary === history.summary &&
    message.content?.some(confirmsSummary)
  );
}

/** The assistant's goal_complete call that produced toolCallId. */
function isCompletionCall(e: any, toolCallId: string, summary: string) {
  const matchesCall = (part: any) =>
    part.type === "toolCall" &&
    part.name === "goal_complete" &&
    part.id === toolCallId &&
    part.arguments?.summary === summary;
  return (
    e.type === "message" && e.message?.role === "assistant" && e.message.content?.some(matchesCall)
  );
}

export function retainedGoalCompletion(branch: any[], binding?: string, boundProgressId?: string) {
  if (!binding || !boundProgressId) return undefined;
  // Completion clears activeGoal. Require the exact lineage, contract and accepted engine result.
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (!isCompletedHistory(entry, boundProgressId)) continue;
    const history = entry.data;
    const prior = branch.slice(0, index);
    const state = prior.findLast(
      (e) =>
        e.type === "custom" && e.customType === "goal-state" && e.data?.goal?.id === history.id,
    )?.data?.goal;
    const contract = prior.findLast(
      (e) => e.type === "custom_message" && e.customType === "goal-contract",
    );
    if (!completedUnderContract(state, contract, history.id, boundProgressId)) continue;
    const accepted = branch.slice(index + 1).find((e) => isAcceptedCompletion(e, history));
    if (!accepted) continue;
    const toolCallId = accepted.message.toolCallId;
    const call = prior.findLast((e) => isCompletionCall(e, toolCallId, history.summary));
    if (call) return { state, summary: history.summary, endedAt: history.endedAt };
  }
}
