import {
  step as policyStep,
  type State as PolicyState,
  type Event as PolicyEvent,
  type Result as PolicyResult,
} from "./operation-machine.ts";

import {
  step as sessionStep,
  type State as SessionState,
  type Event as SessionEvent,
  type Result as SessionResult,
} from "./session-machine.ts";

import {
  step as addStep,
  initialState as initialAddState,
  type State as AddState,
  type Event as AddEvent,
  type Result as AddResult,
} from "./add-machine.ts";

import type { WorktreeRecord } from "./git.ts";

export type Wait = "input" | "confirm" | "selection" | "idle" | "session";
export interface TargetObservation {
  registered: boolean;
  sameIdentity: boolean;
  available: boolean;
}
export interface State {
  phase: "active" | "waiting" | "cancelled";
  revision: number;
  wait?: Wait;
  target?: string;
  targetRecord?: WorktreeRecord;
  policy: PolicyState;
  session: SessionState;
  add: AddState;
  operation?: "add" | "remove" | "switch" | "prune";
  repreview?: boolean;
}
export type Event =
  | { type: "operation"; operation: NonNullable<State["operation"]> }
  | { type: "session"; event: SessionEvent }
  | { type: "add"; event: AddEvent }
  | { type: "target"; target: string; record?: WorktreeRecord }
  | { type: "wait"; wait: Wait }
  | { type: "wait-failed"; revision: number }
  | {
      type: "resume";
      revision: number;
      current: boolean;
      aborted: boolean;
      target?: TargetObservation;
    }
  | { type: "policy"; event: PolicyEvent };
export type Result = {
  state: State;
  rejection?: string;
  decision?: PolicyResult;
  sessionDecision?: SessionResult;
  addDecision?: AddResult;
};
export function initialState(): State {
  return {
    phase: "active",
    revision: 0,
    policy: { phase: "inspect" },
    session: { phase: "idle" },
    add: initialAddState(),
  };
}
export function step(state: State, event: Event): Result {
  const reject = (rejection: string): Result => ({ state, rejection });
  if (state.phase === "cancelled" && !(event.type === "session" && event.event.type === "failed"))
    return reject("cancelled");
  switch (event.type) {
    case "add": {
      if (state.phase !== "active") return reject("phase");
      const result = addStep(state.add, event.event);
      return {
        state: { ...state, add: result.state },
        addDecision: result,
        rejection: result.rejection,
      };
    }
    case "session": {
      if (state.phase !== "active" && event.event.type !== "failed") return reject("phase");
      const result = sessionStep(state.session, event.event);
      return {
        state: { ...state, session: result.state },
        sessionDecision: result,
        rejection: result.accepted ? undefined : (result.reason ?? "session-phase"),
      };
    }
    case "operation":
      if (state.phase !== "active") return reject("phase");
      return {
        state: {
          ...state,
          operation: event.operation,
          target: state.operation === event.operation ? state.target : undefined,
          targetRecord: state.operation === event.operation ? state.targetRecord : undefined,
        },
      };
    case "target":
      if (state.phase !== "active") return reject("phase");
      return {
        state: {
          ...state,
          target: event.target,
          targetRecord: event.record ? { ...event.record } : undefined,
        },
      };
    case "wait":
      if (state.phase !== "active") return reject("phase");
      return {
        state: { ...state, phase: "waiting", wait: event.wait, revision: state.revision + 1 },
      };
    case "wait-failed":
      if (state.phase !== "waiting" || event.revision !== state.revision) return reject("phase");
      return { state: { ...state, phase: "active", wait: undefined } };
    case "resume": {
      if (state.phase !== "waiting" || event.revision !== state.revision) return reject("phase");
      const rejection = event.aborted
        ? "aborted"
        : !event.current
          ? "superseded"
          : state.target &&
              (!event.target?.registered
                ? true
                : (!event.target.sameIdentity && state.operation !== "remove") ||
                  !event.target.available)
            ? "stale-target"
            : undefined;
      if (rejection) return { state: { ...state, phase: "cancelled" }, rejection };
      return {
        state: {
          ...state,
          phase: "active",
          wait: undefined,
          repreview: state.operation === "remove" && event.target?.sameIdentity === false,
        },
      };
    }
    case "policy": {
      if (state.phase !== "active") return reject("phase");
      // A new preview supersedes the last approval, including recursive removal previews.
      const policy =
        event.event.type === "preview"
          ? ({ ...state.policy, phase: "inspect" } as const)
          : state.policy;
      const result = policyStep(policy, event.event);
      return {
        state: { ...state, policy: result.state },
        rejection: result.rejection,
        decision: result,
      };
    }
  }
}
