/** Exact identity facts are supplied by the shell after reading the manifest. */
export type Identity = {
  execution: string;
  taskId: string;
  childId: string;
  ownerSessionId: string;
  groupId: string;
  attempt: number;
  ownerToken?: string;
  activityCwd?: string;
  cleanupWorktreesOnReap?: boolean;
  automaticWorktrees?: boolean;
  workerEpoch?: string;
};
export type State = { expected: Identity } | { operatorOwner: string };
export type Event =
  | { type: "manifest"; observed: Identity }
  | { type: "target"; taskId: string; childId: string; workerEpoch: string; owner: string }
  | { type: "operator-service"; version: unknown; hasStatus: boolean }
  | { type: "operator-mode"; sessionId: unknown; enabled: unknown };
export type Result = {
  state: State;
  enabled?: boolean;
  rejection?:
    | "identity"
    | "checkout"
    | "cleanup-policy"
    | "automatic-policy"
    | "ownership"
    | "epoch"
    | "context"
    | "operator-unavailable"
    | "operator-invalid";
};
export function step(state: State, event: Event): Result {
  if (event.type === "operator-service" || event.type === "operator-mode") {
    if (!("operatorOwner" in state)) return { state, rejection: "context" };
    if (event.type === "operator-service")
      return event.version === 1 && event.hasStatus
        ? { state }
        : { state, rejection: "operator-unavailable" };
    return event.sessionId === state.operatorOwner && typeof event.enabled === "boolean"
      ? { state, enabled: event.enabled }
      : { state, rejection: "operator-invalid" };
  }
  if (!("expected" in state)) return { state, rejection: "context" };
  const expected = state.expected;
  switch (event.type) {
    case "manifest": {
      const observed = event.observed;
      if (
        observed.execution !== "rpc-headless" ||
        observed.taskId !== expected.taskId ||
        observed.childId !== expected.childId ||
        observed.ownerSessionId !== expected.ownerSessionId ||
        observed.groupId !== expected.groupId ||
        observed.attempt !== expected.attempt ||
        observed.ownerToken !== expected.ownerToken
      )
        return { state, rejection: "identity" };
      if (expected.activityCwd !== undefined && observed.activityCwd !== expected.activityCwd)
        return { state, rejection: "checkout" };
      if ((observed.cleanupWorktreesOnReap === true) !== (expected.cleanupWorktreesOnReap === true))
        return { state, rejection: "cleanup-policy" };
      if ((observed.automaticWorktrees === true) !== (expected.automaticWorktrees === true))
        return { state, rejection: "automatic-policy" };
      return { state };
    }
    case "target":
      if (
        event.owner !== expected.ownerSessionId ||
        event.taskId !== expected.taskId ||
        event.childId !== expected.childId
      )
        return { state, rejection: "ownership" };
      return {
        state,
        ...(event.workerEpoch !== expected.workerEpoch ? { rejection: "epoch" as const } : {}),
      };
  }
}
