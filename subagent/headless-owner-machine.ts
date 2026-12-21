/** Process and filesystem observations are supplied by the caller, never collected here. */
export type OwnerState = {
  phase: "inactive" | "acquiring" | "active" | "closing" | "closed";
  owner?: string;
  lock?: string;
  token?: string;
  attempt?: number;
};
export type OwnerEvent =
  | {
      type: "activate";
      owner: string;
      lock: string;
      token?: string;
      registered: "absent" | "self" | "other" | "closing";
    }
  | { type: "acquired" }
  | {
      type: "acquisition-failed";
      exists: boolean;
      valid: boolean;
      proof: "alive" | "dead" | "unknown";
      selfIdentity: boolean;
    }
  | { type: "shutdown-lock"; pid: unknown; token: unknown; currentPid: number }
  | { type: "shutdown-registration"; self: boolean }
  | { type: "shutdown-start" }
  | { type: "shutdown-finish" };
export type OwnerEffect =
  | "acquire"
  | "reclaim"
  | "observe"
  | "wait"
  | "none"
  | "shutdown"
  | "release-lock"
  | "unregister";
export type OwnerResult =
  | { accepted: true; state: OwnerState; effect: OwnerEffect }
  | { accepted: false; state: OwnerState; error: string };
export const OCCUPIED_OWNER_ERROR = "Another live parent owns this session's headless task service";
const occupied = OCCUPIED_OWNER_ERROR;
export function step(state: OwnerState, event: OwnerEvent): OwnerResult {
  const accept = (next: OwnerState, effect: OwnerEffect): OwnerResult => ({
    accepted: true,
    state: next,
    effect,
  });
  const reject = (error: string): OwnerResult => ({ accepted: false, state, error });
  switch (event.type) {
    case "activate": {
      if (event.registered !== "absent") {
        if (event.registered === "closing") return accept(state, "wait");
        if (event.registered === "self") return accept(state, "none");
        return reject(occupied);
      }
      if (state.phase !== "acquiring" && state.lock && state.lock !== event.lock)
        return reject("Headless manager already owns another session");
      if (!event.token) return reject("Cannot verify foreground owner process identity");
      return accept(
        {
          phase: "acquiring",
          owner: event.owner,
          lock: event.lock,
          token: event.token,
          attempt: 0,
        },
        "acquire",
      );
    }
    case "acquired":
      if (state.phase !== "acquiring") return reject("Owner acquisition is not pending");
      return accept({ ...state, phase: "active", attempt: undefined }, "observe");
    case "acquisition-failed":
      if (state.phase !== "acquiring") return reject("Owner acquisition is not pending");
      if (
        !event.exists ||
        (state.attempt ?? 0) >= 2 ||
        !event.valid ||
        (event.proof === "alive" && !event.selfIdentity)
      )
        return reject(occupied);
      // Preserve the existing lock protocol. An unavailable /proc token is reclaimable,
      // but is recorded separately from a positively disproven identity.
      return accept({ ...state, attempt: (state.attempt ?? 0) + 1 }, "reclaim");
    case "shutdown-lock":
      if (state.phase !== "closing") return reject("Owner shutdown is not pending");
      return accept(
        state,
        event.pid === event.currentPid && event.token === state.token ? "release-lock" : "none",
      );
    case "shutdown-registration":
      if (state.phase !== "closing") return reject("Owner shutdown is not pending");
      return accept(state, event.self ? "unregister" : "none");
    case "shutdown-start":
      if (state.phase === "closing" || state.phase === "closed") return accept(state, "none");
      return accept({ ...state, phase: "closing" }, "shutdown");
    case "shutdown-finish":
      if (state.phase !== "closing") return reject("Owner shutdown is not pending");
      return accept({ ...state, phase: "closed", lock: undefined }, "none");
  }
}
