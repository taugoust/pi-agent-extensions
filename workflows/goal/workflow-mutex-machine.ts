export const AGENT_WORKFLOW_GROUP = "agent-workflow";
export type WorkflowMutexOwner = symbol;

export interface State {
  readonly session: object | undefined;
  readonly generation: number;
  readonly heldGroups: ReadonlyMap<string, WorkflowMutexOwner>;
}

export type Event =
  | { type: "bind"; session: object }
  | { type: "unbind"; session: object }
  | { type: "acquire"; group: string }
  | {
      type: "acquire-result";
      session: object;
      generation: number;
      group: string;
      observedSession: unknown;
      observedGroup: unknown;
      busy: unknown;
      emitted: boolean;
      owner: WorkflowMutexOwner;
    }
  | { type: "release"; group: string; owner: WorkflowMutexOwner | undefined }
  | { type: "answer"; session: unknown; group: unknown; busy: unknown };

export type Rejection =
  | "session-mismatch"
  | "unbound"
  | "held"
  | "emit-failed"
  | "superseded"
  | "invalid-response"
  | "not-owner"
  | "unsupported-group"
  | "invalid-busy"
  | "not-held";

export type Result = { state: State; rejection?: Rejection };

export function initialState(): State {
  return { session: undefined, generation: 0, heldGroups: new Map() };
}

export function isOwner(
  state: State,
  owner: WorkflowMutexOwner | undefined,
  group: string,
): boolean {
  return owner !== undefined && state.heldGroups.get(group) === owner;
}

// Probe emission and symbol creation belong to the shell. Its result is checked against
// the current generation so synchronous listeners may safely replace the session.
export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection });
  switch (event.type) {
    case "bind":
      return {
        state: { session: event.session, generation: state.generation + 1, heldGroups: new Map() },
      };
    case "unbind":
      if (state.session !== event.session) return reject("session-mismatch");
      return {
        state: { session: undefined, generation: state.generation + 1, heldGroups: new Map() },
      };
    case "acquire":
      if (!state.session) return reject("unbound");
      if (state.heldGroups.has(event.group)) return reject("held");
      return { state };
    case "acquire-result": {
      if (!event.emitted) return reject("emit-failed");
      if (state.session !== event.session || state.generation !== event.generation) {
        return reject("superseded");
      }
      if (
        event.observedSession !== event.session ||
        event.observedGroup !== event.group ||
        event.busy !== false
      ) {
        return reject("invalid-response");
      }
      if (state.heldGroups.has(event.group)) return reject("held");
      const heldGroups = new Map(state.heldGroups);
      heldGroups.set(event.group, event.owner);
      return { state: { ...state, heldGroups } };
    }
    case "release": {
      if (!isOwner(state, event.owner, event.group)) return reject("not-owner");
      const heldGroups = new Map(state.heldGroups);
      heldGroups.delete(event.group);
      return { state: { ...state, heldGroups } };
    }
    case "answer":
      if (event.session !== state.session) return reject("session-mismatch");
      if (event.group !== AGENT_WORKFLOW_GROUP) return reject("unsupported-group");
      if (typeof event.busy !== "boolean") return reject("invalid-busy");
      if (!state.heldGroups.has(event.group)) return reject("not-held");
      return { state };
  }
}
