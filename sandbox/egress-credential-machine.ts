// Credential authority only. File validation and HTTP transport stay in the shell.
export type EgressControlBinding = {
  schema_version: 1;
  session_id: string;
  socket_path: string;
  token: string;
};
export type FileIdentity = { device: number; inode: number; size: number; modifiedMs: number };
export type LoadedBinding = { binding: EgressControlBinding; identity: FileIdentity };
type Candidate = { loaded: LoadedBinding; fingerprint: string; generation: number };
const SESSION_ID_PATTERN = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type State = {
  expectedSessionId: string;
  phase: "unloaded" | "refreshing" | "valid" | "unavailable" | "cleared";
  cached?: Candidate;
  hellos: ReadonlyMap<number, Candidate>;
  refreshes: ReadonlyMap<number, number>;
  generation: number;
  nextRefresh: number;
  nextHello: number;
};

export type Configuration = {
  parentSession?: string;
  parentSocket?: string;
  parentToken?: string;
  parentCredentialFile?: string;
  controlFile?: string;
  sessionId?: string;
  unattended: boolean;
};

export type Event =
  | ({ type: "configure" } & Configuration)
  | { type: "refresh" }
  | {
      type: "binding-loaded";
      id: number;
      value: unknown;
      identity: FileIdentity;
      socketPathSafe: boolean;
    }
  | { type: "binding-unavailable"; id: number }
  | { type: "hello-completed"; id: number; sessionId: unknown }
  | { type: "hello-failed"; id: number }
  | { type: "require-binding" }
  | { type: "request-failed" }
  | { type: "clear" }
  | { type: "shutdown" };

export type Action =
  | { type: "none" }
  | { type: "skip" }
  | { type: "connect"; filePath: string; sessionId: string }
  | { type: "load"; id: number }
  | { type: "hello"; id: number; loaded: LoadedBinding }
  | { type: "ready"; loaded: LoadedBinding }
  | { type: "request"; binding: EgressControlBinding };

export type Result = {
  state: State;
  action: Action;
  rejection?: { code: string; message: string };
};

export function initialState(expectedSessionId: string): State {
  return {
    expectedSessionId,
    phase: "unloaded",
    hellos: new Map(),
    refreshes: new Map(),
    generation: 0,
    nextRefresh: 0,
    nextHello: 0,
  };
}

export function step(state: State, event: Event): Result {
  const accept = (next: State = state, action: Action = { type: "none" }): Result => ({
    state: next,
    action,
  });
  const reject = (code: string, message: string, next: State = state): Result => ({
    ...accept(next),
    rejection: { code, message },
  });
  switch (event.type) {
    case "configure": {
      const parentToken = event.parentToken || event.parentCredentialFile;
      if (event.parentSession || event.parentSocket || parentToken) {
        if (!event.parentSession || !event.parentSocket || !parentToken)
          return reject(
            "incomplete-parent",
            "AgentSH delegated host egress approval binding is incomplete",
          );
        return accept(state, { type: "skip" });
      }
      if (!event.controlFile) {
        if (event.unattended)
          return reject(
            "missing-file",
            "Unattended standalone Draft has no host egress control binding",
          );
        return accept(state, { type: "skip" });
      }
      if (!event.sessionId)
        return reject(
          "missing-session",
          "AgentSH standalone host egress approval has no Draft session identity",
        );
      return accept(state, {
        type: "connect",
        filePath: event.controlFile,
        sessionId: event.sessionId,
      });
    }
    case "refresh": {
      // Every caller reloads independently. Clear fences each load already in flight.
      const id = state.nextRefresh;
      const refreshes = new Map(state.refreshes);
      refreshes.set(id, state.generation);
      return accept({ ...state, refreshes, nextRefresh: id + 1 }, { type: "load", id });
    }
    case "binding-loaded": {
      const generation = state.refreshes.get(event.id);
      if (generation === undefined)
        return reject("unknown-refresh", "AgentSH host egress binding load is not pending");
      const refreshes = new Map(state.refreshes);
      refreshes.delete(event.id);
      if (generation !== state.generation) return accept({ ...state, refreshes });
      const raw =
        event.value && typeof event.value === "object" && !Array.isArray(event.value)
          ? (event.value as Record<string, unknown>)
          : undefined;
      if (
        !raw ||
        raw.schema_version !== 1 ||
        raw.session_id !== state.expectedSessionId ||
        !SESSION_ID_PATTERN.test(state.expectedSessionId) ||
        typeof raw.socket_path !== "string" ||
        !event.socketPathSafe ||
        typeof raw.token !== "string" ||
        !/^[0-9a-f]{64}$/.test(raw.token)
      )
        return reject("invalid-binding", "AgentSH host egress control binding is invalid", {
          ...state,
          refreshes,
          cached: undefined,
          phase: "unavailable",
        });
      const loaded: LoadedBinding = {
        identity: event.identity,
        binding: {
          schema_version: 1,
          session_id: state.expectedSessionId,
          socket_path: raw.socket_path,
          token: raw.token,
        },
      };
      const fingerprint = JSON.stringify([loaded.identity, loaded.binding]);
      if (fingerprint === state.cached?.fingerprint)
        return accept({ ...state, refreshes }, { type: "ready", loaded: state.cached.loaded });
      const id = state.nextHello;
      const hellos = new Map(state.hellos);
      hellos.set(id, { loaded, fingerprint, generation });
      return accept(
        {
          ...state,
          refreshes,
          cached: undefined,
          phase: "refreshing",
          hellos,
          nextHello: id + 1,
        },
        { type: "hello", id, loaded },
      );
    }
    case "hello-completed":
    case "hello-failed": {
      const candidate = state.hellos.get(event.id);
      if (!candidate)
        return reject("unknown-hello", "AgentSH host egress approval hello is not pending");
      const hellos = new Map(state.hellos);
      hellos.delete(event.id);
      const next = {
        ...state,
        hellos,
        phase:
          state.phase === "refreshing" && hellos.size === 0 ? ("cleared" as const) : state.phase,
      };
      // A failure leaves any binding installed by another concurrent hello untouched.
      if (event.type === "hello-failed") return accept(next);
      if (candidate.generation !== state.generation) return accept(next);
      if (event.sessionId !== state.expectedSessionId)
        return reject(
          "wrong-session",
          "AgentSH host egress approval hello returned a different Draft",
          next,
        );
      return accept(
        { ...next, cached: candidate, phase: "valid" },
        { type: "ready", loaded: candidate.loaded },
      );
    }
    case "binding-unavailable": {
      if (!state.refreshes.has(event.id))
        return reject("unknown-refresh", "AgentSH host egress binding load is not pending");
      const refreshes = new Map(state.refreshes);
      refreshes.delete(event.id);
      if (state.refreshes.get(event.id) !== state.generation)
        return accept({ ...state, refreshes });
      return accept({ ...state, refreshes, cached: undefined, phase: "unavailable" });
    }
    case "clear":
      return accept({
        ...state,
        generation: state.generation + 1,
        cached: undefined,
        phase: "cleared",
      });
    case "require-binding":
      if (!state.cached)
        return reject("not-attached", "AgentSH host egress approval client is not attached");
      return accept(state, { type: "request", binding: state.cached.loaded.binding });
    case "request-failed":
    case "shutdown":
      // HTTP rejection, transport failure and watcher shutdown never cleared the cache.
      return accept();
  }
}
