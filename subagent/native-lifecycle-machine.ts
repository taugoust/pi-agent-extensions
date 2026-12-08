/** Native lifecycle decisions. Process evidence never follows from a terminal status. */
export type Status =
  | "pending"
  | "launching"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "skipped";
export type State = { kind: "child"; status: Status } | { kind: "group"; reaping: boolean };
export type Event =
  | {
      type: "settleRetained";
      error: boolean;
      stopReason?: string;
      cancelled: boolean;
      waiting: boolean;
    }
  | {
      type: "admitReap";
      children: Array<{ status: Status; finishedGoal: boolean }>;
      allowFinishedWaiters: boolean;
      descendantBlockers: string[];
    };
export type Result =
  | { accepted: true; state: State }
  | {
      accepted: false;
      reason: "wrongState" | "alreadyReaping" | "busy" | "pending" | "descendants";
    };

/** Report and Goal facts are authenticated by the shell before entering this reducer.
 * Admission does not prove any process stopped and does not authorize physical removal.
 */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "settleRetained":
      if (state.kind !== "child") return { accepted: false, reason: "wrongState" };
      return {
        accepted: true,
        state: {
          ...state,
          status:
            event.error || event.stopReason === "error"
              ? "failed"
              : event.stopReason === "aborted" || event.cancelled
                ? "cancelled"
                : event.waiting
                  ? "waiting"
                  : "completed",
        },
      };
    case "admitReap":
      if (state.kind !== "group") return { accepted: false, reason: "wrongState" };
      if (state.reaping) return { accepted: false, reason: "alreadyReaping" };
      if (
        event.children.some(
          (child) =>
            child.status === "running" ||
            (child.status === "waiting" && !(event.allowFinishedWaiters && child.finishedGoal)),
        )
      )
        return { accepted: false, reason: "busy" };
      if (
        event.children.some((child) => child.status === "pending" || child.status === "launching")
      )
        return { accepted: false, reason: "pending" };
      if (event.descendantBlockers.length) return { accepted: false, reason: "descendants" };
      return { accepted: true, state: { ...state, reaping: true } };
  }
}
