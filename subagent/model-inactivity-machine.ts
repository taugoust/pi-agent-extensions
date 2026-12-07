export type State = {
  phase: "stopped" | "armed" | "fired";
  generation: number;
};

export type Event =
  | { type: "start" | "progress" | "end" | "shutdown" }
  | { type: "timeout"; generation: number };

export type Effect = "clear-status" | "cancel-timer" | "arm-timer" | "stall";
export type Result =
  | { accepted: true; state: State; effects: Effect[] }
  | { accepted: false; state: State; reason: "stopped" | "stale-timer" };

export const initialState: State = { phase: "stopped", generation: 0 };

/** Timer identities and observations are data. This function performs no effects. */
export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "start":
    case "progress":
      if (event.type === "progress" && state.phase === "stopped") {
        return { accepted: false, state, reason: "stopped" };
      }
      return {
        accepted: true,
        state: { phase: "armed", generation: state.generation + 1 },
        effects: ["clear-status", "cancel-timer", "arm-timer"],
      };
    case "end":
    case "shutdown":
      return {
        accepted: true,
        state: { ...state, phase: "stopped" },
        effects: ["cancel-timer", "clear-status"],
      };
    case "timeout":
      if (state.phase !== "armed" || event.generation !== state.generation) {
        return { accepted: false, state, reason: "stale-timer" };
      }
      return {
        accepted: true,
        state: { ...state, phase: "fired" },
        effects: ["stall"],
      };
  }
}
