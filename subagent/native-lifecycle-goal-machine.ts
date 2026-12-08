/** Decisions over collected Goal and descendant evidence. No evidence is collected here. */
import {
  step as lifecycleStep,
  type GoalEvidence,
  type Status,
} from "./native-lifecycle-machine.ts";
export type State = { kind: "goalEvidence" };
export type Event =
  | {
      type: "goalStopProof";
      statusOk: boolean;
      workerActive: unknown;
      goalStatus: string;
      executionStopped: unknown;
    }
  | { type: "goalLaunchProof"; groupPresent: boolean; childPresent: boolean; childStatus?: Status }
  | { type: "retryGoalSettle"; now: number; deadline: number }
  | { type: "finishedRun"; status: Status; hasReport: boolean; verificationStatus?: string }
  | { type: "finishedReport"; stopReason: unknown; hasOutcome: boolean }
  | { type: "idleFinishedWaiter"; allowed: boolean; status: Status }
  | { type: "parentCompleted"; evidence: GoalEvidence }
  | {
      type: "goalDone";
      assigned: boolean;
      status: string | null | undefined;
      parentCompleted: boolean;
    }
  | {
      type: "ownerCandidate";
      owner: string;
      workerSessionId?: string;
      assigned: boolean;
      reaped: boolean;
      kind: "goal" | "coordinator";
    }
  | {
      type: "finishedCoordinator";
      attention: boolean;
      observationError: boolean;
      finishedRun: boolean;
    }
  | {
      type: "stoppedCoordinator";
      status: Status;
      observationError: boolean;
      goalStatus?: string | null;
    }
  | { type: "stoppedGoalEvidence"; goalDone: boolean; coordinatorStopped: boolean }
  | {
      type: "finishedGoalEvidence";
      finishedRun: boolean;
      parentCompleted: boolean;
      observationError: boolean;
      assigned: boolean;
      status?: string | null;
    }
  | {
      type: "finishedGoalResponse";
      expectedGoalId: string;
      goalId?: string;
      status?: string;
      executionStopped: unknown;
    }
  | { type: "retryIdleCancel"; ok: boolean; code?: string; now: number; deadline: number };
export type Decision = boolean | "readReport" | "queryGoal" | "continue";
export type Result = { accepted: true; state: State; decision: Decision };
export function step(state: State, event: Event): Result {
  let decision: Decision;
  switch (event.type) {
    case "goalStopProof":
      decision =
        event.statusOk &&
        event.workerActive === false &&
        event.goalStatus !== "active" &&
        event.executionStopped === true;
      break;
    case "goalLaunchProof":
      decision =
        event.groupPresent &&
        event.childPresent &&
        event.childStatus !== "failed" &&
        event.childStatus !== "lost";
      break;
    case "retryGoalSettle":
      decision = event.now < event.deadline;
      break;
    case "finishedRun":
      decision = !["pending", "launching", "running", "waiting"].includes(event.status)
        ? true
        : event.status !== "waiting" || !event.hasReport || event.verificationStatus === "checking"
          ? false
          : "readReport";
      break;
    case "finishedReport":
      decision =
        (typeof event.stopReason === "string" && event.stopReason !== "toolUse") ||
        event.hasOutcome;
      break;
    case "idleFinishedWaiter":
      decision = event.allowed && event.status === "waiting";
      break;
    case "parentCompleted": {
      const exact = lifecycleStep(
        { kind: "child", status: "completed" },
        { type: "goalRecordsAttempt", evidence: event.evidence },
      );
      const entry =
        event.evidence.kind === "registry"
          ? event.evidence.entries.find((item) => item.id === event.evidence.expected.goalId)
          : undefined;
      decision = entry?.status === "complete" && "decision" in exact && exact.decision === true;
      break;
    }
    case "goalDone":
      decision = (event.assigned && event.status === "complete") || event.parentCompleted;
      break;
    case "ownerCandidate":
      decision =
        event.workerSessionId === event.owner &&
        !event.reaped &&
        (event.kind === "goal" ? event.assigned : !event.assigned);
      break;
    case "finishedCoordinator":
      decision = !event.attention && !event.observationError && event.finishedRun;
      break;
    case "stoppedCoordinator":
      decision =
        ["cancelled", "failed", "lost"].includes(event.status) ||
        (event.status === "waiting" &&
          !event.observationError &&
          ["paused", "blocked", "usage_limited", "budget_limited"].includes(
            event.goalStatus ?? "",
          ));
      break;
    case "stoppedGoalEvidence":
      decision = !event.goalDone && event.coordinatorStopped;
      break;
    case "finishedGoalEvidence":
      decision = !event.finishedRun
        ? "continue"
        : event.parentCompleted
          ? true
          : event.observationError || !event.assigned || event.status !== "complete"
            ? "continue"
            : "queryGoal";
      break;
    case "finishedGoalResponse":
      decision =
        event.goalId === event.expectedGoalId &&
        event.status === "complete" &&
        event.executionStopped === true;
      break;
    case "retryIdleCancel":
      decision = !event.ok && event.code === "busy" && event.now < event.deadline;
      break;
  }
  return { accepted: true, state, decision };
}
