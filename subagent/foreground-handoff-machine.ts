export type Settled<TResult> = { ok: true; result: TResult } | { ok: false; error: unknown };

export type State<TResult, TDetached> = {
  phase: "active" | "detaching" | "detached" | "completed";
  settled?: Settled<TResult>;
  detachedValue?: TDetached;
};

export type Event<TResult, TDetached> =
  | { kind: "start" }
  | { kind: "request-detach" }
  | { kind: "detach-success"; value: TDetached }
  | { kind: "detach-failure" }
  | { kind: "completion"; settled: Settled<TResult> };

export type Effect<TResult, TDetached> =
  | { kind: "adopt" }
  | { kind: "join-detach" }
  | { kind: "return-detached"; value: TDetached | undefined }
  | { kind: "deliver-detached"; value: TDetached }
  | { kind: "deliver-completion"; settled: Settled<TResult> };

export type Transition<TResult, TDetached> =
  | { accepted: true; state: State<TResult, TDetached>; effects: Effect<TResult, TDetached>[] }
  | {
      accepted: false;
      reason: "not-started" | "already-started" | "not-detaching" | "already-settled";
    };

/** All execution and promise handling belongs to the shell. */
export function step<TResult, TDetached>(
  state: State<TResult, TDetached> | undefined,
  event: Event<TResult, TDetached>,
): Transition<TResult, TDetached> {
  if (event.kind === "start") {
    if (state) return { accepted: false, reason: "already-started" };
    return { accepted: true, state: { phase: "active" }, effects: [] };
  }
  if (!state) return { accepted: false, reason: "not-started" };
  switch (event.kind) {
    case "request-detach":
      switch (state.phase) {
        case "active":
          return {
            accepted: true,
            state: { ...state, phase: "detaching" },
            effects: [{ kind: "adopt" }],
          };
        case "detaching":
          return { accepted: true, state, effects: [{ kind: "join-detach" }] };
        case "detached":
          return {
            accepted: true,
            state,
            effects: [{ kind: "return-detached", value: state.detachedValue }],
          };
        case "completed":
          return {
            accepted: true,
            state,
            effects: [{ kind: "return-detached", value: undefined }],
          };
      }
    case "detach-success":
      if (state.phase !== "detaching") return { accepted: false, reason: "not-detaching" };
      return {
        accepted: true,
        state: { ...state, phase: "detached", detachedValue: event.value },
        effects: [{ kind: "deliver-detached", value: event.value }],
      };
    case "detach-failure":
      if (state.phase !== "detaching") return { accepted: false, reason: "not-detaching" };
      return {
        accepted: true,
        state: { ...state, phase: state.settled ? "completed" : "active" },
        effects: state.settled ? [{ kind: "deliver-completion", settled: state.settled }] : [],
      };
    case "completion":
      if (state.settled) return { accepted: false, reason: "already-settled" };
      return {
        accepted: true,
        state: {
          ...state,
          phase: state.phase === "active" ? "completed" : state.phase,
          settled: event.settled,
        },
        effects:
          state.phase === "active" ? [{ kind: "deliver-completion", settled: event.settled }] : [],
      };
  }
}
