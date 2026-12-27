import {
  goalControlFingerprint,
  type GoalRecord,
  type GoalStatus,
  type ActiveGoal,
  type GoalStopRequest,
} from "./goal-state.ts";
import {
  step as restoreStep,
  type Event as RestoreEvent,
  type RestoreResults,
} from "./goal-restore-policy.ts";
import {
  completionQuery,
  type CompletionQueryEvent,
  type CompletionQueryResultFor,
} from "./goal-completion-policy.ts";
import {
  decideGoalAdmission,
  createGoalRecordPolicy,
  nextGoalMutationRevision,
  checkpointGoalTimePolicy,
  updateGoalAccountingPolicy,
  transitionGoalRecordPolicy,
  goalStaleReason,
  type GoalAdmissionEvent,
  type GoalAdmissionDecisionFor,
  type GoalRecordCreationInput,
  type GoalAccountingRecordPolicy,
} from "./goal-admission-policy.ts";

type AdditionalEvent =
  | { type: "completion_query"; event: CompletionQueryEvent }
  | { type: "restore"; event: RestoreEvent }
  | { type: "admission"; event: GoalAdmissionEvent }
  | { type: "create"; input: GoalRecordCreationInput }
  | { type: "mutation_revision"; currentRevision?: number; previousRevision?: number }
  | { type: "mutation_revision_plan"; currentRevision?: number; previousRevision?: number }
  | { type: "checkpoint"; now: number; continueClock: boolean }
  | { type: "accounting"; totalTokens: number; now: number; continueClock?: boolean }
  | { type: "transition_record"; status: GoalStatus; now: number };

type Identity = Pick<GoalRecord, "id" | "activationId">;
export type RuntimeEvent =
  | { type: "same_activation"; left?: Identity; right?: Identity }
  | { type: "blocker_preflight"; goal?: ActiveGoal; ownsRun: boolean }
  | {
      type: "blocker_admission";
      goal: ActiveGoal;
      ownsWorkflow: boolean;
      staleReason?: string;
      reason: string;
      evidence: string;
      repeatedTurns: number;
    }
  | { type: "run_activation"; goalId?: string | null; active?: Identity }
  | { type: "ended_run"; goalId?: string | null; activationId?: string; active?: ActiveGoal }
  | { type: "active_goal_id"; goalId: string; active?: ActiveGoal; owner: boolean }
  | { type: "is_active"; goal?: ActiveGoal }
  | { type: "stopped_status"; status: GoalStatus }
  | { type: "replace_activation"; previous?: ActiveGoal; goal?: ActiveGoal }
  | { type: "same_stopped_state"; goal?: ActiveGoal; stopped: ActiveGoal }
  | {
      type: "policy_revision";
      goal?: ActiveGoal;
      goalId: string;
      revision: number;
      currentRevision: number;
    }
  | { type: "retain_terminal_details"; goal: ActiveGoal; terminalGoalId?: string }
  | { type: "owns_workflow"; goal?: ActiveGoal; active?: ActiveGoal; owner: boolean }
  | {
      type: "record_usage";
      runGoalId?: string | null;
      runActivationId?: string;
      active?: Identity;
      goalId?: string;
    }
  | { type: "next_instance"; goal: ActiveGoal; activationId: string; now: number }
  | {
      type: "stale_revision";
      goal: ActiveGoal;
      seen?: { id: string; activationId: string; revision: number };
    }
  | {
      type: "persist_revision";
      goal: ActiveGoal;
      previous?: ActiveGoal;
      active?: ActiveGoal;
      now: number;
    }
  | { type: "archive"; goal?: ActiveGoal; reason: string }
  | { type: "rollback_settings"; goal?: ActiveGoal; acquired: boolean }
  | { type: "stop"; goal?: ActiveGoal; request: GoalStopRequest; now: number };
export interface StopPlan {
  goal: ActiveGoal;
  status: "paused" | "blocked" | "usage_limited" | "budget_limited";
  terminalReason?: string;
  effects: string[];
  inactiveContract: boolean;
}
export interface RuntimeResults {
  same_activation: boolean;
  blocker_preflight: string | undefined;
  blocker_admission: string | undefined;
  run_activation: string | undefined;
  ended_run: boolean;
  active_goal_id: boolean;
  is_active: boolean;
  stopped_status: boolean;
  replace_activation: boolean;
  same_stopped_state: boolean;
  policy_revision: boolean;
  retain_terminal_details: boolean;
  owns_workflow: boolean;
  record_usage: boolean;
  next_instance: ActiveGoal;
  stale_revision: string | undefined;
  persist_revision: { revision: number; lastTaskUpdateAt?: number };
  archive: "completed" | "cleared" | undefined;
  rollback_settings: boolean;
  stop: StopPlan | undefined;
}
function sameActivation(left?: Identity, right?: Identity) {
  return (
    !!left &&
    !!right &&
    left.id === right.id &&
    (left.activationId ?? left.id) === (right.activationId ?? right.id)
  );
}

/** Pure local Goal lifecycle policy. Adapters only observe facts and perform returned effects. */
export type State = GoalRecord;
export type ExecutionEvent =
  | { type: "transition"; status: GoalStatus }
  | { type: "edit" }
  | { type: "complete"; unfinishedTasks: readonly string[]; userOverride: boolean };
export type Event = ExecutionEvent | RuntimeEvent | AdditionalEvent;
export type Result<S extends GoalStatus = GoalStatus> =
  | { accepted: true; status: S }
  | { accepted: false; reason: "terminal" | "unfinished_tasks"; tasks?: readonly string[] };

export function step<E extends RestoreEvent>(
  state: unknown,
  event: { type: "restore"; event: E },
): RestoreResults[E["type"]];
export function step<E extends CompletionQueryEvent>(
  state: unknown,
  event: { type: "completion_query"; event: E },
): CompletionQueryResultFor<E>;
export function step<E extends GoalAdmissionEvent>(
  state: unknown,
  event: { type: "admission"; event: E },
): GoalAdmissionDecisionFor<E>;
export function step(
  state: unknown,
  event: Extract<AdditionalEvent, { type: "create" }>,
): GoalRecord;
export function step(
  state: unknown,
  event: Extract<AdditionalEvent, { type: "mutation_revision" }>,
): number;
export function step(
  state: unknown,
  event: Extract<AdditionalEvent, { type: "mutation_revision_plan" }>,
): { baseRevision: number; revision: number };
export function step<T extends GoalAccountingRecordPolicy>(
  state: T,
  event: Extract<AdditionalEvent, { type: "checkpoint" | "accounting" }>,
): T;
export function step<T extends GoalRecord>(
  state: T,
  event: Extract<AdditionalEvent, { type: "transition_record" }>,
): { accepted: true; goal: T } | { accepted: false; reason: "terminal" };
export function step<E extends RuntimeEvent>(state: unknown, event: E): RuntimeResults[E["type"]];
export function step(
  state: Pick<State, "status" | "tokensUsed" | "tokenBudget">,
  event: Extract<ExecutionEvent, { type: "edit" }>,
): Extract<
  Result<Exclude<GoalStatus, "complete" | "cleared" | "budget_limited">>,
  { accepted: true }
>;
export function step(
  state: Pick<State, "status" | "tokensUsed" | "tokenBudget">,
  event: ExecutionEvent,
): Result;
export function step(inputState: unknown, event: Event): unknown {
  switch (event.type) {
    case "restore":
      return restoreStep(undefined, event.event);
    case "completion_query":
      return completionQuery(event.event);
    case "admission":
      return decideGoalAdmission(event.event);
    case "create":
      return createGoalRecordPolicy(event.input);
    case "mutation_revision":
      return nextGoalMutationRevision(event.currentRevision, event.previousRevision);
    case "mutation_revision_plan": {
      const revision = nextGoalMutationRevision(event.currentRevision, event.previousRevision);
      return { baseRevision: revision - 1, revision };
    }
    case "checkpoint":
      return checkpointGoalTimePolicy(
        inputState as GoalAccountingRecordPolicy,
        event.now,
        event.continueClock,
      );
    case "accounting":
      return updateGoalAccountingPolicy(
        inputState as GoalAccountingRecordPolicy,
        event.totalTokens,
        event.now,
        event.continueClock,
      );
    case "transition_record": {
      const goal = inputState as GoalRecord;
      const admitted = step(goal, { type: "transition", status: event.status });
      if (!admitted.accepted) return { accepted: false, reason: "terminal" };
      return { accepted: true, goal: transitionGoalRecordPolicy(goal, admitted.status, event.now) };
    }
    case "same_activation":
      return sameActivation(event.left, event.right);
    case "blocker_preflight":
      return !event.goal
        ? "no active goal"
        : !event.ownsRun
          ? "current run does not own the active goal"
          : undefined;
    case "blocker_admission": {
      if (event.staleReason) return event.staleReason;
      if (event.goal.status !== "active") return `goal is ${event.goal.status}, not active`;
      if (!event.ownsWorkflow) return "active Goal no longer owns its workflow";
      if (!event.reason) return "reason is empty";
      if (event.reason.length > 1000) return "reason is too long";
      if (!event.evidence) return "evidence is empty";
      if (event.evidence.length > 4000) return "evidence is too long";
      if (!Number.isInteger(event.repeatedTurns)) return "repeated_turns must be a whole number";
      if (event.repeatedTurns < 3) return "repeated_turns must be at least 3";
      return undefined;
    }
    case "ended_run":
      return (
        event.goalId !== null &&
        !!event.active &&
        (!event.goalId ||
          (event.goalId === event.active.id &&
            event.activationId === (event.active.activationId ?? event.active.id)))
      );
    case "active_goal_id":
      return event.active?.id === event.goalId && event.active.status === "active" && event.owner;
    case "run_activation":
      return event.goalId && event.goalId === event.active?.id
        ? (event.active.activationId ?? event.active.id)
        : undefined;
    case "is_active":
      return event.goal?.status === "active";
    case "stopped_status":
      return event.status !== "active";
    case "replace_activation":
      return !!event.previous && !sameActivation(event.previous, event.goal);
    case "same_stopped_state":
      return event.goal?.id === event.stopped.id && event.goal.status === event.stopped.status;
    case "policy_revision":
      return (
        !!event.goal &&
        event.goal.id === event.goalId &&
        event.goal.status !== "complete" &&
        event.revision === event.currentRevision
      );
    case "retain_terminal_details":
      return event.goal.status !== "active" && event.terminalGoalId === event.goal.id;
    case "owns_workflow":
      return (
        event.goal?.status === "active" && sameActivation(event.goal, event.active) && event.owner
      );
    case "record_usage":
      return (
        event.runGoalId !== null &&
        (event.runActivationId === undefined ||
          event.runActivationId === (event.active?.activationId ?? event.active?.id)) &&
        (event.goalId === undefined ||
          event.runGoalId === undefined ||
          event.runGoalId === event.goalId)
      );
    case "next_instance":
      return { ...event.goal, activationId: event.activationId, updatedAt: event.now };
    case "rollback_settings":
      return event.goal?.status !== "active" || event.acquired;
    case "archive":
      return event.goal && (event.goal.status === "complete" || event.reason === "goal cleared")
        ? event.goal.status === "complete"
          ? "completed"
          : "cleared"
        : undefined;
    case "stale_revision":
      return goalStaleReason(event.goal, event.seen);
    case "persist_revision": {
      const { goal, previous, active } = event;
      const sameGoal = previous?.id === goal.id;
      const fingerprint = (tasks: GoalRecord["tasks"]) =>
        JSON.stringify(tasks?.map((task) => [task.id, task.text, task.status]));
      const tasksChanged =
        sameGoal &&
        Array.isArray(previous.tasks) &&
        fingerprint(previous.tasks) !== fingerprint(goal.tasks);
      const firstTasks = goal.tasks?.length && !sameGoal;
      const changed =
        !previous || goalControlFingerprint(previous) !== goalControlFingerprint(goal);
      const revision = Math.max(
        goal.revision ?? 0,
        sameGoal ? (previous.revision ?? 0) : 0,
        active?.id === goal.id ? (active.revision ?? 0) : 0,
      );
      return {
        revision: Math.max(1, revision + (changed ? 1 : 0)),
        ...(firstTasks || tasksChanged ? { lastTaskUpdateAt: event.now } : {}),
      };
    }
    case "stop": {
      let goal = event.goal;
      const request = event.request;
      if (!goal || goal.id !== request.expectedGoalId) return undefined;
      let status: StopPlan["status"];
      let terminalReason: string | undefined;
      let effects: string[];
      switch (request.kind) {
        case "explicit_pause":
          effects = ["usage", "cancel", "recovery", "budget", "block", "abort"];
          status = "paused";
          break;
        case "budget_limit":
          effects = ["cancel", "recovery", "budget", "block", "abort"];
          status = "budget_limited";
          terminalReason = request.reason;
          break;
        case "safety_pause":
          effects = [
            "cancel",
            "recovery",
            "budget",
            "block",
            ...(request.abortTurn ? ["guard", "abort"] : []),
          ];
          goal = { ...goal, safetyPauseCause: request.cause };
          status = "paused";
          terminalReason = request.reason;
          break;
        case "retry_exhausted":
          effects = ["recovery", "cancel", "budget", "block"];
          status = "blocked";
          terminalReason = request.reason;
          break;
        case "tools_unavailable":
          effects = [
            ...(request.recordUsage ? ["usage"] : []),
            "cancel",
            "recovery",
            "budget",
            ...(request.abortTurn ? ["block", "abort"] : ["unblock"]),
          ];
          status = "paused";
          break;
        case "blocker_report":
          effects = ["usage", "cancel", "budget", "recovery", "block"];
          status = "blocked";
          terminalReason = request.reason;
          if (request.evidence !== undefined && request.repeatedTurns !== undefined) {
            goal = {
              ...goal,
              lastBlocker: {
                at: event.now,
                reason: request.reason.slice(0, 1000),
                evidence: request.evidence.slice(0, 4000),
                repeatedTurns: request.repeatedTurns,
              },
            };
          }
          break;
        case "agent_interruption":
          effects = ["cancel", "budget", "block", "abort"];
          status = request.status;
          terminalReason = request.reason;
          break;
        case "activation_rollback":
          goal = request.restoreGoal;
          effects = [...(request.abortTurn ? ["abort"] : []), "block"];
          status = "paused";
          break;
      }
      return {
        goal,
        status,
        terminalReason,
        effects,
        inactiveContract: request.kind !== "blocker_report",
      };
    }
  }
  const state = inputState as Pick<State, "status" | "tokensUsed" | "tokenBudget">;
  if (event.type === "complete" && !event.userOverride && event.unfinishedTasks.length) {
    return { accepted: false, reason: "unfinished_tasks", tasks: event.unfinishedTasks };
  }
  const requested =
    event.type === "transition"
      ? event.status
      : event.type === "complete"
        ? "complete"
        : state.status === "paused" ||
            state.status === "blocked" ||
            state.status === "usage_limited"
          ? state.status
          : "active";
  // Edit selection is deliberately separate from transition admission. Existing adapters
  // select the edited status before they create the replacement execution instance.
  if (
    event.type !== "edit" &&
    (state.status === "complete" || state.status === "cleared") &&
    requested !== state.status
  ) {
    return { accepted: false, reason: "terminal" };
  }
  return {
    accepted: true,
    status:
      event.type !== "edit" &&
      requested === "active" &&
      state.tokenBudget !== undefined &&
      state.tokensUsed >= state.tokenBudget
        ? "budget_limited"
        : requested,
  };
}
