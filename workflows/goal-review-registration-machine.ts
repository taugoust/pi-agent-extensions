import type { GoalReviewFileVersion } from "./goal-review.ts";
import type { GoalReviewReference } from "./goal-review-contract.ts";
import type { GoalReferenceRequest, WorkerReviewState } from "./goal-review-contract.ts";

export type Receipt = { fingerprint: string; referenceId: string };
export type State = {
  refs: GoalReviewReference[];
  receipts: Map<string, Receipt>;
  closed: boolean;
  uncertain: boolean;
  pending?: { goal: WorkerReviewState; request: GoalReferenceRequest; fingerprint: string };
  phase: "idle" | "authorizing" | "registering" | "persisting";
};
export type Event =
  | {
      type: "check";
      entryId: string;
      current: WorkerReviewState;
      readEnabled: boolean;
      expected?: WorkerReviewState;
      aborted?: boolean;
    }
  | { type: "begin"; request: GoalReferenceRequest; fingerprint: string; goal: WorkerReviewState }
  | { type: "authorized"; contained: boolean; authorized: boolean; version?: GoalReviewFileVersion }
  | { type: "prepare"; refs: GoalReviewReference[]; receipts: Map<string, Receipt> }
  | { type: "persisted"; refs: GoalReviewReference[]; receipts: Map<string, Receipt> }
  | { type: "persistenceFailed" }
  | { type: "reset" }
  | { type: "close" };
export type Result = { state: State; reference?: GoalReviewReference; rejection?: string };

/** Observations, including containment and file versions, are supplied by the shell. */
export function step(state: State, event: Event): Result {
  const reject = (rejection: string): Result => ({ state, rejection });
  switch (event.type) {
    case "check": {
      if (state.closed) return reject("Goal reference worker closed");
      if (state.uncertain)
        return reject("Goal reference receipt durability uncertain. Reload required");
      const current = event.current;
      if (
        current.entryId !== event.entryId ||
        !current.childGoalId ||
        !current.childActivationId ||
        current.goal?.status !== "active" ||
        (event.expected &&
          (current.childGoalId !== event.expected.childGoalId ||
            current.childActivationId !== event.expected.childActivationId))
      )
        return reject("Goal reference goal or activation changed");
      if (!event.readEnabled) return reject("Goal reference read capability unavailable");
      if (event.aborted) return reject("Goal reference cancelled");
      return { state };
    }
    case "begin": {
      if (state.phase !== "idle") return reject("Goal reference registration already in progress");
      const receipt = state.receipts.get(event.request.request_id);
      if (receipt) {
        if (receipt.fingerprint !== event.fingerprint)
          return reject("Reference request ID conflict");
        const reference = state.refs.find((ref) => ref.id === receipt.referenceId);
        if (!reference) return reject("Reference receipt no longer retained");
        return { state, reference };
      }
      if (state.refs.length >= 16 || state.receipts.size >= 256)
        return reject("Goal reference capacity reached");
      return {
        state: {
          ...state,
          phase: "authorizing",
          pending: {
            goal: event.goal,
            request: event.request,
            fingerprint: event.fingerprint,
          },
        },
      };
    }
    case "authorized":
      if (state.phase !== "authorizing") return reject("No reference awaiting authorization");
      if (!event.contained) return reject("Review path outside goal workspace");
      if (!event.authorized) return reject("Goal reference read was not authorized");
      return { state: { ...state, phase: "registering" } };
    case "prepare":
      if (state.phase !== "registering" && state.phase !== "idle")
        return reject("No reference ready to persist");
      return { state: { ...state, phase: "persisting" } };
    case "persisted":
      if (state.phase !== "persisting") return reject("No reference awaiting persistence");
      return {
        state: {
          ...state,
          refs: event.refs,
          receipts: event.receipts,
          pending: undefined,
          phase: "idle",
        },
      };
    case "persistenceFailed":
      return { state: { ...state, uncertain: true } };
    case "reset":
      return { state: { ...state, pending: undefined, phase: "idle" } };
    case "close":
      return { state: { ...state, closed: true } };
  }
}
