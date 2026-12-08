/** Promise handles are opaque identities. Only the shell creates or awaits them. */
export type Handle = object;
export type State = {
  serial?: Handle;
  refresh?: Handle;
  observations: Readonly<Record<string, Handle>>;
  generations: Readonly<Record<string, number>>;
  launches: readonly Handle[];
  executions: readonly Handle[];
  resumes: readonly string[];
  reapReserved: boolean;
};
export const initial = (): State => ({
  observations: {},
  generations: {},
  launches: [],
  executions: [],
  resumes: [],
  reapReserved: false,
});
export type Event =
  | { type: "serial-enqueued"; handle: Handle }
  | { type: "refresh-admit"; closed: boolean }
  | { type: "refresh-started"; handle: Handle }
  | { type: "refresh-finished"; handle: Handle }
  | { type: "observe-admit"; child: string }
  | { type: "observe-started"; child: string; handle: Handle }
  | { type: "observe-finished"; child: string; handle: Handle }
  | { type: "generation"; child: string; bump: boolean }
  | { type: "observation-current"; child: string; generation: number }
  | {
      type: "launch-started" | "launch-finished" | "execution-started" | "execution-finished";
      handle: Handle;
    }
  | { type: "resume-admit" | "resume-started" | "resume-finished"; task: string }
  | { type: "reap-admit"; ownerMatches: boolean; closed: boolean }
  | { type: "reap-idle" }
  | { type: "reap-released" };
export type Result = { state: State; value?: Handle | number; rejection?: string };
export function step(state: State, event: Event): Result {
  const reject = (rejection: string): Result => ({ state, rejection });
  switch (event.type) {
    case "serial-enqueued":
      return { state: { ...state, serial: event.handle }, value: state.serial };
    case "refresh-admit":
      if (event.closed) return reject("closed");
      return { state, value: state.refresh };
    case "refresh-started":
      return { state: { ...state, refresh: event.handle } };
    case "refresh-finished":
      return { state: state.refresh === event.handle ? { ...state, refresh: undefined } : state };
    case "observe-admit":
      return { state, value: state.observations[event.child] };
    case "observe-started":
      return {
        state: { ...state, observations: { ...state.observations, [event.child]: event.handle } },
      };
    case "observe-finished": {
      if (state.observations[event.child] !== event.handle) return { state };
      const observations = { ...state.observations };
      delete observations[event.child];
      return { state: { ...state, observations } };
    }
    case "observation-current":
      return (state.generations[event.child] ?? 0) === event.generation
        ? { state }
        : reject("stale-observation");
    case "generation": {
      const value = (state.generations[event.child] ?? 0) + (event.bump ? 1 : 0);
      return {
        state: event.bump
          ? { ...state, generations: { ...state.generations, [event.child]: value } }
          : state,
        value,
      };
    }
    case "launch-started":
    case "execution-started": {
      const key = event.type === "launch-started" ? "launches" : "executions";
      return {
        state: {
          ...state,
          [key]: state[key].includes(event.handle) ? state[key] : [...state[key], event.handle],
        },
      };
    }
    case "launch-finished":
    case "execution-finished": {
      const key = event.type === "launch-finished" ? "launches" : "executions";
      return { state: { ...state, [key]: state[key].filter((handle) => handle !== event.handle) } };
    }
    case "resume-admit":
      return state.resumes.includes(event.task) ? reject("resuming") : { state };
    case "resume-started":
      return {
        state: {
          ...state,
          resumes: state.resumes.includes(event.task)
            ? state.resumes
            : [...state.resumes, event.task],
        },
      };
    case "resume-finished":
      return { state: { ...state, resumes: state.resumes.filter((task) => task !== event.task) } };
    case "reap-admit":
      if (!event.ownerMatches || event.closed || state.reapReserved) return reject("unavailable");
      return { state: { ...state, reapReserved: true } };
    case "reap-idle":
      return state.launches.length || state.executions.length || state.resumes.length
        ? reject("busy")
        : { state };
    case "reap-released":
      return { state: { ...state, reapReserved: false } };
  }
}
