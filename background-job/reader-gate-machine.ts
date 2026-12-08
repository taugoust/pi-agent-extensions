/** Promise waiters and the serialized removal tail belong to the shell. */
export type State = {
  readers: number;
  waiting: number;
  removals: number;
  phase: "open" | "closing" | "reopened";
};
export type Event =
  | { type: "reader-enter" }
  | { type: "reader-woke" }
  | { type: "reader-leave" }
  | { type: "removal-enqueue" }
  | { type: "removal-enter" }
  | { type: "removal-leave" }
  | { type: "waiters-drained" }
  | { type: "removal-release" };
export type Effect =
  | "wait-open"
  | "wake-idle"
  | "wake-waiting-idle"
  | "wake-open"
  | "wait-readers"
  | "wait-waiters"
  | "append-tail"
  | "release-tail"
  | "forget";
export type Result = { accepted: boolean; state: State; effects: Effect[] };
export const initialState = (): State => ({
  readers: 0,
  waiting: 0,
  removals: 0,
  phase: "open",
});

export function step(state: State, event: Event): Result {
  const next = { ...state };
  const effects: Effect[] = [];
  const reject = (): Result => ({ accepted: false, state, effects: [] });
  const forget = () => {
    if (next.readers === 0 && next.waiting === 0 && next.removals === 0) effects.push("forget");
  };
  switch (event.type) {
    case "reader-enter":
      if (state.phase === "closing") {
        next.waiting++;
        effects.push("wait-open");
      } else next.readers++;
      break;
    case "reader-woke":
      if (state.waiting === 0) return reject();
      next.waiting--;
      if (next.waiting === 0) effects.push("wake-waiting-idle");
      break;
    case "reader-leave":
      if (state.readers === 0) return reject();
      next.readers--;
      if (next.readers === 0) {
        effects.push("wake-idle");
        if (next.phase !== "closing") forget();
      }
      break;
    case "removal-enqueue":
      next.removals++;
      effects.push("append-tail");
      break;
    case "removal-enter":
      if (state.phase !== "open" || state.removals === 0) return reject();
      next.phase = "closing";
      if (state.readers > 0) effects.push("wait-readers");
      break;
    case "removal-leave":
      if (state.phase !== "closing" || state.readers !== 0) return reject();
      next.phase = "reopened";
      next.removals--;
      effects.push("wake-open");
      if (state.waiting > 0) effects.push("wait-waiters");
      break;
    case "waiters-drained":
      if (state.phase !== "reopened" || state.waiting !== 0) return reject();
      if (state.readers > 0) effects.push("wait-readers");
      break;
    case "removal-release":
      if (state.phase !== "reopened" || state.waiting !== 0) return reject();
      next.phase = "open";
      effects.push("release-tail");
      forget();
  }
  return { accepted: true, state: next, effects };
}
