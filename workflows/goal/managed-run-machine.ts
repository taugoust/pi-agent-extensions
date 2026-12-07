import type { GoalStateSnapshot } from "./runtime.js";

export interface ManagedRun {
  runId: string;
  generation: number;
  goalId?: string;
  activationId?: string;
  lastStatus?: GoalStateSnapshot["status"];
  closed: boolean;
  cancelRequested: boolean;
  cancelReason?: string;
}

export interface State {
  generation: number;
  bound: boolean;
  run?: ManagedRun;
  usedRunIds: readonly string[];
}

export const initialState = (): State => ({ generation: 0, bound: false, usedRunIds: [] });
type Identity = { runId: string; generation: number };
export type Event =
  | { type: "bind" }
  | { type: "unbind" }
  | { type: "start"; runId: string; generation: number; activeGoal: boolean }
  | (Identity & { type: "check-start" })
  | (Identity & { type: "activated"; goalId: string; activationId: string })
  | (Identity & { type: "cancel"; reason?: string })
  | (Identity & { type: "close" })
  | (Identity & { type: "observe"; snapshot: GoalStateSnapshot; activeGoalId?: string })
  | (Identity & { type: "ready"; goalId?: string; activationId?: string })
  | (Identity & { type: "activation-failed" })
  | (Identity & {
      type: "cancel-active";
      goal?: {
        id: string;
        activationId?: string;
        status: GoalStateSnapshot["status"];
      };
    })
  | (Identity & { type: "status"; status: GoalStateSnapshot["status"] });

export type Rejection =
  | "NO_ACTIVE_SESSION"
  | "SUPERSEDED"
  | "RUN_ID_IN_USE"
  | "GOAL_ALREADY_EXISTS"
  | "RUN_NOT_FOUND"
  | "DUPLICATE_STATUS"
  | "UNRELATED_STATE"
  | "ACTIVATION_FAILED";
export type Result = {
  state: State;
  rejection?: Rejection;
  snapshot?: Pick<GoalStateSnapshot, "goalId" | "status" | "summary" | "reason">;
  cancel?: boolean;
};

export function ownsRun(state: State, identity: Identity): boolean {
  return (
    state.bound &&
    state.generation === identity.generation &&
    state.run?.generation === identity.generation &&
    state.run.runId === identity.runId &&
    !state.run.closed
  );
}

export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection });
  if (event.type === "bind" || event.type === "unbind") {
    return {
      state: { generation: state.generation + 1, bound: event.type === "bind", usedRunIds: [] },
    };
  }
  if (!state.bound) return reject("NO_ACTIVE_SESSION");
  if (event.generation !== state.generation) return reject("SUPERSEDED");
  if (event.type === "check-start" || event.type === "start") {
    if (state.usedRunIds.includes(event.runId)) return reject("RUN_ID_IN_USE");
    if (event.type === "check-start") return { state };
    if (event.activeGoal || state.run) return reject("GOAL_ALREADY_EXISTS");
    return {
      state: {
        ...state,
        usedRunIds: [...state.usedRunIds, event.runId],
        run: {
          runId: event.runId,
          generation: event.generation,
          closed: false,
          cancelRequested: false,
        },
      },
    };
  }
  if (!ownsRun(state, event)) return reject("RUN_NOT_FOUND");
  const run = state.run!;
  switch (event.type) {
    case "activation-failed":
      return { state: { ...state, run: undefined }, rejection: "ACTIVATION_FAILED" };
    case "ready": {
      if (!run.goalId) {
        return { state: { ...state, run: undefined }, rejection: "ACTIVATION_FAILED" };
      }
      if (event.goalId !== run.goalId || event.activationId !== run.activationId) {
        return { state: { ...state, run: undefined }, rejection: "SUPERSEDED" };
      }
      return { state, cancel: run.cancelRequested };
    }
    case "observe": {
      if (!run.goalId) return reject("UNRELATED_STATE");
      let snapshot = event.snapshot;
      if (run.goalId !== snapshot.goalId || run.activationId !== snapshot.activationId) {
        if (event.activeGoalId !== snapshot.goalId) return reject("UNRELATED_STATE");
        snapshot = {
          goalId: run.goalId,
          status: "cleared",
          reason: "managed Goal superseded by another Goal",
        };
      } else if (run.lastStatus === snapshot.status) return reject("DUPLICATE_STATUS");
      const result = step(state, { ...event, type: "status", status: snapshot.status });
      return { ...result, snapshot };
    }
    case "cancel-active": {
      const goal = event.goal;
      const closed = { ...state, run: undefined };
      if (!goal || goal.id !== run.goalId || (goal.activationId ?? goal.id) !== run.activationId) {
        return { state: closed, rejection: "SUPERSEDED" };
      }
      if (goal.status !== "active") return { state: closed, rejection: "RUN_NOT_FOUND" };
      return { state, cancel: true };
    }
    case "activated":
      return {
        state: {
          ...state,
          run: { ...run, goalId: event.goalId, activationId: event.activationId },
        },
      };
    case "cancel":
      return {
        state: { ...state, run: { ...run, cancelRequested: true, cancelReason: event.reason } },
      };
    case "close":
      return { state: { ...state, run: undefined } };
    case "status": {
      if (run.lastStatus === event.status) return reject("DUPLICATE_STATUS");
      const terminal = event.status !== "active";
      return {
        state: { ...state, run: terminal ? undefined : { ...run, lastStatus: event.status } },
      };
    }
  }
}
