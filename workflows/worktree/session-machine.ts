/** Pure protocol. Session files are prepared by the shell before switching and never deleted. */
export type State =
  | { phase: "idle" }
  | { phase: "preparing" }
  | { phase: "switching"; sessionPath: string }
  | { phase: "switched" | "cancelled" | "failed"; sessionPath?: string };

export type Event =
  | { type: "prepare" }
  | { type: "prepared"; sessionPath: string }
  | { type: "switch-result"; cancelled: boolean }
  | { type: "failed" };

export type Result = { accepted: true; state: State } | { accepted: false; state: State };

export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "prepare":
      if (state.phase === "idle") return { accepted: true, state: { phase: "preparing" } };
      break;
    case "prepared":
      if (state.phase === "preparing") {
        return { accepted: true, state: { phase: "switching", sessionPath: event.sessionPath } };
      }
      break;
    case "switch-result":
      if (state.phase === "switching") {
        return {
          accepted: true,
          state: {
            phase: event.cancelled ? "cancelled" : "switched",
            sessionPath: state.sessionPath,
          },
        };
      }
      break;
    case "failed":
      if (state.phase !== "idle" && state.phase !== "failed") {
        return {
          accepted: true,
          state: {
            phase: "failed",
            sessionPath: "sessionPath" in state ? state.sessionPath : undefined,
          },
        };
      }
  }
  return { accepted: false, state };
}
