export type State = {
  runningGeneration: number;
  markerGeneration?: number;
};

export type Event =
  | { type: "generation"; generation: number }
  | { type: "mark"; generation: number; goalAssigned: boolean; available: boolean }
  | { type: "consume" | "clear"; generation: number; goalAssigned: boolean };

export type Result = {
  state: State;
  matched: boolean;
  accepted: boolean;
};

/** Transient one-turn interrupt ownership after shell authentication. */
export function step(state: State, event: Event): Result {
  if (!Number.isSafeInteger(event.generation) || event.generation < 0)
    return { state, matched: false, accepted: false };
  if (event.type === "generation")
    return {
      state: { ...state, runningGeneration: event.generation },
      matched: false,
      accepted: true,
    };
  if (event.type === "mark") {
    const matched =
      event.goalAssigned && event.available && event.generation === state.runningGeneration;
    return {
      state: { ...state, markerGeneration: matched ? event.generation : state.markerGeneration },
      matched,
      accepted: true,
    };
  }
  if (event.type === "consume") {
    const matched =
      event.goalAssigned &&
      event.generation === state.runningGeneration &&
      state.markerGeneration === event.generation;
    return {
      state: { ...state, markerGeneration: matched ? undefined : state.markerGeneration },
      matched,
      accepted: true,
    };
  }
  const matched = event.goalAssigned && state.markerGeneration === event.generation;
  return {
    state: { ...state, markerGeneration: matched ? undefined : state.markerGeneration },
    matched,
    accepted: true,
  };
}
