/** Stage one of continuation extraction. The shell supplies all clock observations. */
export interface State {
  generation: number;
  deadline?: number;
}

export type Event =
  | { type: "clear" }
  | { type: "schedule"; deadline: number; now: number; maxDelay: number }
  | { type: "timer"; generation: number; now: number; maxDelay: number };

export type Effect =
  | { type: "cancel_timer" }
  | { type: "schedule_timer"; generation: number; delay: number }
  | { type: "wake_due" };

export interface Result {
  state: State;
  effects: Effect[];
  rejection?: "stale_timer";
}

function scheduled(state: State, deadline: number, now: number, maxDelay: number): Result {
  const generation = state.generation + 1;
  return {
    state: { generation, deadline },
    effects: [
      { type: "cancel_timer" },
      {
        type: "schedule_timer",
        generation,
        delay: Math.max(0, Math.min(maxDelay, deadline - now)),
      },
    ],
  };
}

export function step(state: State, event: Event): Result {
  switch (event.type) {
    case "clear":
      return {
        state: { generation: state.generation + 1 },
        effects: [{ type: "cancel_timer" }],
      };
    case "schedule":
      return scheduled(state, event.deadline, event.now, event.maxDelay);
    case "timer":
      if (event.generation !== state.generation || state.deadline === undefined) {
        return { state, effects: [], rejection: "stale_timer" };
      }
      if (event.now < state.deadline) {
        return scheduled(state, state.deadline, event.now, event.maxDelay);
      }
      return {
        state: { generation: state.generation },
        effects: [{ type: "wake_due" }],
      };
  }
}
