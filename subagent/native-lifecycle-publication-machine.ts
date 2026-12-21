import { step as verificationProjectionStep } from "./verification-projection-machine.ts";

/** Completion publication and in-memory flight ownership. Tokens are opaque shell identities. */
export type Retry = { token: string; attempts: number; error: string; retryAt?: number };
export type Failure = Omit<Retry, "retryAt">;
export type Publication = {
  kind: "publication";
  delivered?: string;
  retry?: Retry;
  failure?: Failure;
};
export type Flights<T> = { kind: "flights"; refresh?: T; reaps: readonly T[] };
export type State<T = unknown> =
  | Publication
  | Flights<T>
  | { kind: "context"; owner?: string; closed: boolean; reapReserved: boolean }
  | {
      kind: "refresh";
      closed: boolean;
      owner: string;
    };
export type Event<T = unknown> =
  | { type: "context"; expectedOwner?: string; aborted: boolean; checkReservation?: boolean }
  | {
      type: "groupLimit";
      owner: string;
      groups: Array<{ owner: string; statuses: string[] }>;
      limit: number;
    }
  | {
      type: "identifyToken";
      report?: string;
      attempt?: number;
      sequence?: number;
      waiting?: boolean;
      waitingSummary?: string;
      verificationRequired: boolean;
      verificationStatus?: string;
    }
  | {
      type: "notificationState";
      status: string;
      verificationRequired: boolean;
      deliveredClaim: boolean;
      verificationStatus?: string;
    }
  | { type: "eligible"; reaped: boolean; finished: boolean; activeGoal: boolean }
  | {
      type: "prepare";
      token: string;
      now: number;
      reaped: boolean;
      finished: boolean;
      activeGoal: boolean;
      background: boolean;
      guidanceYielded: boolean;
    }
  | { type: "published"; token: string; accepted: boolean; error: string; now: number }
  | {
      type: "scanGroup";
      owner: string;
      reaping: boolean;
    }
  | {
      type: "foregroundLease";
      background: boolean;
      parentOwnerToken: string;
      currentParentToken: string | undefined;
      cancelled: boolean;
    }
  | { type: "inspectRefresh" }
  | { type: "beginRefresh"; flight: T }
  | { type: "endRefresh"; flight: T }
  | { type: "beginReap"; flight: T }
  | { type: "endReap"; flight: T };
export type Result<T> =
  | {
      accepted: true;
      state: State<T>;
      effect?: "notify" | "saveFailure";
      cancelForeground?: boolean;
      token?: string;
      notificationStatus?: string;
    }
  | {
      accepted: false;
      reason:
        | "wrongState"
        | "unfinished"
        | "activeGoal"
        | "alreadyPublished"
        | "retryLater"
        | "refreshOwned"
        | "notOwner"
        | "alreadyOwned"
        | "closed"
        | "otherOwner"
        | "reaping"
        | "aborted"
        | "cleanupReserved"
        | "groupLimit";
    };
export function step<T>(state: State<T>, event: Event<T>): Result<T> {
  switch (event.type) {
    case "context":
      if (state.kind !== "context") return { accepted: false, reason: "wrongState" };
      if (event.aborted) return { accepted: false, reason: "aborted" };
      if (state.closed) return { accepted: false, reason: "closed" };
      if (state.reapReserved && event.checkReservation !== false)
        return { accepted: false, reason: "cleanupReserved" };
      if (event.expectedOwner !== undefined && state.owner !== event.expectedOwner)
        return { accepted: false, reason: "otherOwner" };
      return { accepted: true, state };
    case "groupLimit":
      if (state.kind !== "context") return { accepted: false, reason: "wrongState" };
      return event.groups.filter(
        (group) =>
          group.owner === event.owner &&
          group.statuses.some((status) =>
            ["pending", "launching", "running", "waiting"].includes(status),
          ),
      ).length >= event.limit
        ? { accepted: false, reason: "groupLimit" }
        : { accepted: true, state };
    case "identifyToken": {
      if (state.kind !== "publication") return { accepted: false, reason: "wrongState" };
      const run = event.waiting
        ? `waiting:${event.attempt ?? 1}:${event.waitingSummary ?? ""}`
        : (event.report ?? `terminal:${event.attempt ?? 1}:${event.sequence ?? 0}`);
      const token = verificationProjectionStep(
        {
          configured: event.verificationRequired,
          verification: { status: event.verificationStatus },
        },
        { type: "terminal", childState: "", run },
      ).value.token;
      return { accepted: true, state, token };
    }
    case "notificationState":
      if (state.kind !== "publication") return { accepted: false, reason: "wrongState" };
      return {
        accepted: true,
        state,
        notificationStatus: verificationProjectionStep(
          {
            configured: event.verificationRequired,
            verification: { status: event.verificationStatus },
          },
          {
            type: "terminal",
            outcome: event.deliveredClaim ? "delivered" : undefined,
            childState: event.status,
            run: "",
          },
        ).value.notificationState,
      };
    case "scanGroup":
      if (state.kind !== "refresh") return { accepted: false, reason: "wrongState" };
      if (state.closed) return { accepted: false, reason: "closed" };
      if (state.owner !== event.owner) return { accepted: false, reason: "otherOwner" };
      if (event.reaping) return { accepted: false, reason: "reaping" };
      return { accepted: true, state };
    case "foregroundLease":
      if (state.kind !== "refresh") return { accepted: false, reason: "wrongState" };
      return {
        accepted: true,
        state,
        cancelForeground:
          !event.background &&
          event.parentOwnerToken !== event.currentParentToken &&
          !event.cancelled,
      };
    case "eligible":
      if (state.kind !== "publication") return { accepted: false, reason: "wrongState" };
      if (event.reaped || !event.finished) return { accepted: false, reason: "unfinished" };
      if (event.activeGoal) return { accepted: false, reason: "activeGoal" };
      return { accepted: true, state };
    case "prepare": {
      if (state.kind !== "publication") return { accepted: false, reason: "wrongState" };
      if (event.reaped || !event.finished) return { accepted: false, reason: "unfinished" };
      if (event.activeGoal) return { accepted: false, reason: "activeGoal" };
      if (state.delivered === event.token || state.failure?.token === event.token)
        return { accepted: false, reason: "alreadyPublished" };
      if (state.retry?.token === event.token && state.retry.retryAt! > event.now)
        return { accepted: false, reason: "retryLater" };
      const next = {
        ...state,
        retry: state.retry?.token === event.token ? state.retry : undefined,
        failure: undefined,
      };
      if (!event.background && !event.guidanceYielded)
        return { accepted: true, state: { ...next, delivered: event.token } };
      return { accepted: true, state: next, effect: "notify" };
    }
    case "published": {
      if (state.kind !== "publication") return { accepted: false, reason: "wrongState" };
      if (event.accepted)
        return {
          accepted: true,
          state: { ...state, delivered: event.token, retry: undefined },
        };
      const attempts = state.retry?.token === event.token ? state.retry.attempts + 1 : 1;
      const delay = [1000, 5000, 15000, 60000][attempts - 1];
      const failure = { token: event.token, attempts, error: event.error };
      return delay !== undefined
        ? {
            accepted: true,
            state: { ...state, retry: { ...failure, retryAt: event.now + delay } },
          }
        : {
            accepted: true,
            state: { ...state, retry: undefined, failure },
            effect: "saveFailure",
          };
    }
    case "inspectRefresh":
      if (state.kind !== "flights") return { accepted: false, reason: "wrongState" };
      if (state.refresh !== undefined) return { accepted: false, reason: "refreshOwned" };
      return { accepted: true, state };
    case "beginRefresh":
      if (state.kind !== "flights") return { accepted: false, reason: "wrongState" };
      if (state.refresh !== undefined) return { accepted: false, reason: "refreshOwned" };
      return { accepted: true, state: { ...state, refresh: event.flight } };
    case "endRefresh":
      if (state.kind !== "flights") return { accepted: false, reason: "wrongState" };
      if (state.refresh !== event.flight) return { accepted: false, reason: "notOwner" };
      return { accepted: true, state: { ...state, refresh: undefined } };
    case "beginReap":
      if (state.kind !== "flights") return { accepted: false, reason: "wrongState" };
      if (state.reaps.includes(event.flight)) return { accepted: false, reason: "alreadyOwned" };
      return { accepted: true, state: { ...state, reaps: [...state.reaps, event.flight] } };
    case "endReap":
      if (state.kind !== "flights") return { accepted: false, reason: "wrongState" };
      if (!state.reaps.includes(event.flight)) return { accepted: false, reason: "notOwner" };
      return {
        accepted: true,
        state: { ...state, reaps: state.reaps.filter((flight) => flight !== event.flight) },
      };
  }
}
