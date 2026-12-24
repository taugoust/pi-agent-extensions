// Supervisor approval ownership. Clients and prompt tokens are opaque identities.
// Only the shell performs effects or observes AbortSignals.
import type { ApprovalResolution } from "./approval-model.js";
import type { AutoDecision } from "./auto-approval.js";

export type Status = "inactive" | "starting" | "connecting" | "connected" | "pending" | "error";
type Flight = {
  id: string;
  mode: "human" | "auto" | "watch";
  handled: boolean;
  resolution?: "approve" | "deny";
  outcome?: "ok" | "missing" | "error";
  standalone?: boolean;
};

export type State<Client, Token> = {
  status: Status;
  lastError: string;
  terminalError: boolean;
  shuttingDown: boolean;
  pendingCount: number;
  pendingIds: ReadonlySet<string>;
  seenApprovals: ReadonlySet<string>;
  resolving: ReadonlySet<string>;
  approvalClientsById: ReadonlyMap<string, Client>;
  egressApprovalIds: ReadonlySet<string>;
  promptAbortControllers: ReadonlyMap<string, Token>;
  approvalFlights: ReadonlyMap<Token, Flight>;
};

export type Event<Client, Token> =
  | { type: "connected" }
  | { type: "watcher-error"; error: string; reconnectable: boolean }
  | { type: "enqueue"; id: string; client?: Client; egress: boolean }
  | { type: "snapshot"; ids: readonly string[]; client?: Client }
  | { type: "client"; id: string }
  | { type: "require-client"; client?: Client; active: boolean }
  | { type: "queue"; id: string; hasUI: boolean }
  | { type: "human-start"; id: string; token: Token; hasUI: boolean }
  | { type: "human-choice"; aborted: boolean }
  | { type: "human-resolved"; id: string; aborted: boolean; session: boolean }
  | { type: "human-complete"; id: string }
  | { type: "human-error"; id: string; missing: boolean; error: string }
  | { type: "human-finish"; id: string; token: Token }
  | { type: "auto-route"; id: string }
  | {
      type: "auto-start";
      id: string;
      token: Token;
      watchGranted: boolean;
      hasApprover: boolean;
    }
  | {
      type: "classifier-result";
      id: string;
      token: Token;
      aborted: boolean;
      decision: AutoDecision;
      delegatedEgress: boolean;
      /** Routed from a Pi Auto VM Goal. The user decides what the classifier does not approve. */
      goalEgress?: boolean;
      unattended: boolean;
      hasUI: boolean;
      kind: string;
    }
  | { type: "auto-result"; token: Token; outcome: "ok" | "missing" | "error" }
  | { type: "auto-audited"; token: Token; aborted: boolean }
  | { type: "auto-finish"; id: string; token: Token }
  | { type: "watch-result"; token: Token; outcome: "ok" | "missing" | "error" }
  | { type: "watch-finish"; id: string; token: Token }
  | { type: "reset" }
  | { type: "shutdown" }
  | { type: "start" };

export type Effect<Token> =
  | { type: "abort"; token: Token }
  | { type: "external"; id: string }
  | { type: "status" };
export type Route =
  | "auto"
  | "queue"
  | "prompt"
  | "resolve"
  | "reconcile"
  | "complete"
  | "external"
  | "error"
  | "check-watch"
  | "watch"
  | "classify"
  | "approve"
  | "deny"
  | "ask"
  | "audit"
  | "warning"
  | "approved"
  | "denied"
  | "denial-error"
  | "default-client";
export type Rejection =
  | "terminal"
  | "shutdown"
  | "seen"
  | "resolving"
  | "headless"
  | "not-pending"
  | "aborted"
  | "stale-token"
  | "wrong-flight"
  | "not-attached";
export type Result<Client, Token> = {
  state: State<Client, Token>;
  effects: Effect<Token>[];
  rejection?: Rejection;
  route?: Route;
  client?: Client;
  audit?: boolean;
  standalone?: boolean;
  resolution?: ApprovalResolution;
};

export function initialState<Client, Token>(): State<Client, Token> {
  return {
    status: "inactive",
    lastError: "",
    terminalError: false,
    shuttingDown: false,
    pendingCount: 0,
    pendingIds: new Set(),
    seenApprovals: new Set(),
    resolving: new Set(),
    approvalClientsById: new Map(),
    egressApprovalIds: new Set(),
    promptAbortControllers: new Map(),
    approvalFlights: new Map(),
  };
}

export function step<Client, Token>(
  state: State<Client, Token>,
  event: Event<Client, Token>,
): Result<Client, Token> {
  // Copy only this machine's state, never the shell's clients, promises or context.
  const next = {
    status: state.status,
    lastError: state.lastError,
    terminalError: state.terminalError,
    shuttingDown: state.shuttingDown,
    pendingCount: state.pendingCount,
    pendingIds: new Set(state.pendingIds),
    seenApprovals: new Set(state.seenApprovals),
    resolving: new Set(state.resolving),
    approvalClientsById: new Map(state.approvalClientsById),
    egressApprovalIds: new Set(state.egressApprovalIds),
    promptAbortControllers: new Map(state.promptAbortControllers),
    approvalFlights: new Map(state.approvalFlights),
  };
  const result: Result<Client, Token> = { state: next, effects: [] };
  const reject = (rejection: Rejection): Result<Client, Token> => ({
    state,
    effects: [],
    rejection,
  });
  const status = () => result.effects.push({ type: "status" });
  const pendingChanged = (delta: number) => {
    next.pendingCount = Math.max(0, next.pendingCount + delta);
    if (!["error", "connecting", "starting"].includes(next.status))
      next.status = next.pendingCount > 0 ? "pending" : "connected";
    status();
  };
  const remove = (id: string) => {
    next.approvalClientsById.delete(id);
    next.egressApprovalIds.delete(id);
    if (next.pendingIds.delete(id)) pendingChanged(-1);
  };
  const reserve = (id: string, token: Token, mode: Flight["mode"]) => {
    next.resolving.add(id);
    next.approvalFlights.set(token, { id, mode, handled: false });
    if (mode !== "watch") next.promptAbortControllers.set(id, token);
  };
  const flightFor = (token: Token) => next.approvalFlights.get(token);

  switch (event.type) {
    case "connected":
      if (state.terminalError) return reject("terminal");
      next.lastError = "";
      next.status = state.pendingCount > 0 ? "pending" : "connected";
      status();
      break;
    case "watcher-error":
      if (state.terminalError) return reject("terminal");
      next.lastError = event.error;
      next.status = event.reconnectable ? "connecting" : "error";
      status();
      break;
    case "enqueue":
      if (state.shuttingDown) return reject("shutdown");
      if (state.seenApprovals.has(event.id)) return reject("seen");
      if (state.resolving.has(event.id)) return reject("resolving");
      next.seenApprovals.add(event.id);
      if (event.client !== undefined) {
        next.approvalClientsById.set(event.id, event.client);
        if (event.egress) next.egressApprovalIds.add(event.id);
      }
      next.pendingIds.add(event.id);
      pendingChanged(1);
      result.route = "auto";
      break;
    case "snapshot": {
      const current = new Set(event.ids.filter(Boolean));
      for (const id of state.pendingIds) {
        if (state.approvalClientsById.get(id) !== event.client || current.has(id)) continue;
        const token = state.promptAbortControllers.get(id);
        if (token !== undefined) result.effects.push({ type: "abort", token });
        result.effects.push({ type: "external", id });
        remove(id);
      }
      break;
    }
    case "client":
      result.client = state.approvalClientsById.get(event.id);
      if (result.client === undefined) result.route = "default-client";
      break;
    case "require-client":
      if (
        !event.client ||
        !event.active ||
        !["connecting", "connected", "pending"].includes(state.status)
      )
        return reject("not-attached");
      result.client = event.client;
      break;
    case "queue":
      if (!event.hasUI) return reject("headless");
      if (!state.pendingIds.has(event.id)) return reject("not-pending");
      result.route = "queue";
      break;
    case "human-start":
      if (!event.hasUI) return reject("headless");
      if (state.resolving.has(event.id)) return reject("resolving");
      if (!state.pendingIds.has(event.id)) return reject("not-pending");
      reserve(event.id, event.token, "human");
      result.route = "prompt";
      break;
    case "human-choice":
      if (event.aborted) return reject("aborted");
      result.route = "resolve";
      break;
    case "human-resolved":
      if (event.aborted) return reject("aborted");
      if (state.shuttingDown) return reject("shutdown");
      if (event.session) remove(event.id);
      result.route = event.session ? "reconcile" : "complete";
      break;
    case "human-complete":
      remove(event.id);
      break;
    case "human-error":
      if (event.missing) {
        remove(event.id);
        result.route = "external";
      } else {
        next.status = "error";
        next.lastError = event.error;
        result.route = "error";
        status();
      }
      break;
    case "human-finish":
      // Human cleanup was unconditional, unlike classifier cleanup. Preserve that distinction.
      next.promptAbortControllers.delete(event.id);
      next.resolving.delete(event.id);
      next.approvalFlights.delete(event.token);
      break;
    case "auto-route":
      result.route = state.resolving.has(event.id) ? "queue" : "check-watch";
      break;
    case "auto-start":
      if (!state.resolving.has(event.id) && event.watchGranted) {
        reserve(event.id, event.token, "watch");
        result.route = "watch";
      } else if (!event.hasApprover || state.resolving.has(event.id)) {
        result.route = "queue";
      } else {
        reserve(event.id, event.token, "auto");
        result.route = "classify";
      }
      break;
    case "classifier-result": {
      const flight = flightFor(event.token);
      if (!flight || flight.mode !== "auto") return reject("wrong-flight");
      if (event.aborted) return reject("aborted");
      if (state.shuttingDown) return reject("shutdown");
      if (!state.pendingIds.has(event.id)) return reject("not-pending");
      const standalone =
        event.unattended &&
        !event.hasUI &&
        state.egressApprovalIds.has(event.id) &&
        ["network", "dns"].includes(event.kind.trim().toLowerCase());
      const resolution =
        event.decision.action === "approve"
          ? "approve"
          : (event.delegatedEgress && !event.goalEgress) || standalone
            ? "deny"
            : undefined;
      next.approvalFlights.set(event.token, { ...flight, resolution, standalone });
      result.route = resolution || "ask";
      result.audit = !resolution && !["disabled", "never-auto"].includes(event.decision.source);
      if (event.decision.action === "approve") result.resolution = event.decision.resolution;
      else if (resolution === "deny")
        result.resolution = { decision: "deny", scope: "once", reason: event.decision.reason };
      break;
    }
    case "auto-result": {
      const flight = flightFor(event.token);
      if (!flight || flight.mode !== "auto" || !flight.resolution) return reject("wrong-flight");
      const handled = event.outcome !== "error" || flight.resolution === "deny";
      next.approvalFlights.set(event.token, { ...flight, handled, outcome: event.outcome });
      if (event.outcome === "missing") remove(flight.id);
      else result.route = handled ? "audit" : "warning";
      break;
    }
    case "auto-audited": {
      const flight = flightFor(event.token);
      if (!flight || flight.mode !== "auto" || !flight.resolution || !flight.outcome)
        return reject("wrong-flight");
      if (flight.resolution === "approve") {
        if (event.aborted) return reject("aborted");
        if (state.shuttingDown) return reject("shutdown");
        result.route = "approved";
      } else {
        result.route = flight.outcome === "error" ? "denial-error" : "denied";
        result.standalone = flight.standalone;
      }
      remove(flight.id);
      break;
    }
    case "auto-finish": {
      const flight = flightFor(event.token);
      next.approvalFlights.delete(event.token);
      if (state.promptAbortControllers.get(event.id) !== event.token) {
        result.rejection = "stale-token";
        break;
      }
      next.promptAbortControllers.delete(event.id);
      next.resolving.delete(event.id);
      if (!flight?.handled) result.route = "queue";
      break;
    }
    case "watch-result": {
      const flight = flightFor(event.token);
      if (!flight || flight.mode !== "watch") return reject("wrong-flight");
      // Success is recorded before audit I/O. An audit failure must not undo it.
      next.approvalFlights.set(event.token, {
        ...flight,
        handled: flight.handled || event.outcome !== "error",
      });
      break;
    }
    case "watch-finish": {
      const flight = flightFor(event.token);
      if (!flight || flight.mode !== "watch") return reject("wrong-flight");
      next.approvalFlights.delete(event.token);
      next.resolving.delete(event.id);
      if (flight.handled) remove(event.id);
      else result.route = "queue";
      break;
    }
    case "reset":
      next.status = "inactive";
      next.pendingCount = 0;
      next.pendingIds.clear();
      next.seenApprovals.clear();
      next.approvalClientsById.clear();
      next.egressApprovalIds.clear();
      for (const token of state.promptAbortControllers.values())
        result.effects.push({ type: "abort", token });
      next.promptAbortControllers.clear();
      next.resolving.clear();
      next.terminalError = false;
      // Awaiting flights survive reset just as their original local variables did.
      break;
    case "shutdown":
      next.shuttingDown = true;
      for (const token of state.promptAbortControllers.values())
        result.effects.push({ type: "abort", token });
      break;
    case "start":
      next.shuttingDown = false;
      break;
  }
  return result;
}
