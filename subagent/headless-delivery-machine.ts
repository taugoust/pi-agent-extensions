import { MAX_PARENT_NOTIFICATION_BYTES } from "../shared/notification-limits.ts";

/** Notification transport policy. Reading artifacts and calling the notifier are shell effects. */
export type State = {
  cursor: number;
  pending?: { sequence: number; phase: "artifact" | "delivery" };
};
export type Event =
  | { type: "page"; oldestSequence?: number }
  | { type: "timeline"; sequences: readonly number[] }
  | { type: "event"; sequence: number; kind: string; hasNotifier: boolean }
  | {
      type: "artifact";
      sequence: number;
      pathFound: boolean;
      message?: unknown;
      messageBytes?: number;
      requiresGuidance?: unknown;
    }
  | { type: "notified"; sequence: number; delivered: boolean };
export type Decision =
  | "rpc-page"
  | "read-timeline"
  | "timeline-page"
  | "skip"
  | "advance"
  | "read-artifact"
  | "notify"
  | "stop";
export type Result = {
  state: State;
  decision?: Decision;
  rejection?: "pending" | "artifact" | "receipt";
  indices?: number[];
  message?: string;
  requiresGuidance?: boolean;
};
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "page":
      return {
        state,
        decision:
          Number.isSafeInteger(event.oldestSequence) && event.oldestSequence! > state.cursor + 1
            ? "read-timeline"
            : "rpc-page",
      };
    case "timeline": {
      const indices = event.sequences.flatMap((sequence, index) =>
        sequence > state.cursor ? [index] : [],
      );
      return { state, decision: indices.length ? "timeline-page" : "rpc-page", indices };
    }
    case "event":
      if (state.pending) return { state, rejection: "pending" };
      if (event.sequence <= state.cursor) return { state, decision: "skip" };
      if (event.kind === "notification" && event.hasNotifier)
        return {
          state: { ...state, pending: { sequence: event.sequence, phase: "artifact" } },
          decision: "read-artifact",
        };
      return { state: { cursor: event.sequence }, decision: "advance" };
    case "artifact":
      if (state.pending?.sequence !== event.sequence || state.pending?.phase !== "artifact")
        return { state, rejection: "artifact" };
      if (
        event.pathFound &&
        typeof event.message === "string" &&
        event.messageBytes !== undefined &&
        event.messageBytes <= MAX_PARENT_NOTIFICATION_BYTES
      )
        return {
          state: { ...state, pending: { sequence: event.sequence, phase: "delivery" } },
          decision: "notify",
          message: event.message,
          requiresGuidance: event.requiresGuidance === true,
        };
      return { state: { cursor: event.sequence }, decision: "advance" };
    case "notified":
      if (state.pending?.sequence !== event.sequence || state.pending?.phase !== "delivery")
        return { state, rejection: "receipt" };
      return event.delivered
        ? { state: { cursor: event.sequence }, decision: "advance" }
        : { state: { cursor: state.cursor }, decision: "stop" };
  }
}
