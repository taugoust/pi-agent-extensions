import type { SubagentPermissionRequest, SubagentPermissionResult } from "./subagent-permission.ts";

export type AuthorityPhase =
  | "unbound"
  | "active"
  | "draining"
  | "reloading"
  | "inactive"
  | "failed";

export type PermissionTicketRecord<B> = {
  ticket: object;
  request: SubagentPermissionRequest;
  result: SubagentPermissionResult;
  binding: B;
  generation: number;
  status: "ready" | "committing";
};

export type AuthorityState<B> = {
  phase: AuthorityPhase;
  binding?: B;
  reloadOwner?: symbol;
  reloadSessionId: string;
  generation: number;
  activeCalls: number;
  tickets: readonly PermissionTicketRecord<B>[];
};

export type AuthorityEvent<B> =
  | { type: "bind"; owner: symbol; sessionId: string; binding: B }
  | { type: "begin-reload"; owner: symbol; sessionId: string }
  | { type: "finish-drain" }
  | { type: "lease-start" }
  | { type: "prepare"; record: Omit<PermissionTicketRecord<B>, "status"> }
  | { type: "prepare-failed" }
  | { type: "commit-check"; ticket: object; request: SubagentPermissionRequest }
  | { type: "commit"; ticket: object; request: SubagentPermissionRequest; validated: boolean }
  | { type: "abandon"; ticket: object }
  | { type: "deactivate-check"; owner: symbol }
  | { type: "terminate"; phase: "inactive" | "failed" };

export type AuthorityRejectionCode =
  | "invalid-ticket"
  | "ticket-committing"
  | "ticket-unreserved"
  | "stale-ticket"
  | "request-mismatch"
  | "authority-changed"
  | "policy-rejected";

export type AuthorityStep<B> =
  | {
      accepted: true;
      state: AuthorityState<B>;
      result?: SubagentPermissionResult;
      record?: PermissionTicketRecord<B>;
    }
  | {
      accepted: false;
      state: AuthorityState<B>;
      reason: string;
      code: AuthorityRejectionCode;
    };

export function initialAuthorityState<B>(): AuthorityState<B> {
  return {
    phase: "unbound",
    reloadSessionId: "",
    generation: 0,
    activeCalls: 0,
    tickets: [],
  };
}

function exactRequest(left: SubagentPermissionRequest, right: SubagentPermissionRequest): boolean {
  return (
    left.subagentId === right.subagentId &&
    left.label === right.label &&
    left.task === right.task &&
    left.toolCallId === right.toolCallId &&
    left.command === right.command &&
    left.cwd === right.cwd
  );
}

function reject<B>(
  state: AuthorityState<B>,
  reason: string,
  code: AuthorityRejectionCode = "policy-rejected",
): AuthorityStep<B> {
  return { accepted: false, state, reason, code };
}

/** Pure authority and ticket policy. The shell supplies observations and performs effects. */
export function stepAuthority<B>(
  state: AuthorityState<B>,
  event: AuthorityEvent<B>,
): AuthorityStep<B> {
  switch (event.type) {
    case "bind": {
      if (state.phase !== "unbound" && state.phase !== "reloading") {
        return reject(state, `Subagent Permission Gate authority cannot bind while ${state.phase}`);
      }
      if (
        state.phase === "reloading" &&
        (state.reloadOwner === undefined ||
          state.reloadOwner === event.owner ||
          state.reloadSessionId !== event.sessionId)
      ) {
        const reason =
          state.reloadSessionId !== event.sessionId
            ? "Subagent Permission Gate reload tried to bind a different Pi session"
            : "Subagent Permission Gate reload tried to reuse the stale extension owner";
        return {
          accepted: false,
          state: {
            ...state,
            phase: "failed",
            binding: undefined,
            reloadOwner: undefined,
            reloadSessionId: "",
          },
          reason,
        };
      }
      return {
        accepted: true,
        state: {
          ...state,
          phase: "active",
          binding: event.binding,
          generation: state.generation + 1,
          reloadOwner: undefined,
          reloadSessionId: "",
        },
      };
    }
    case "begin-reload":
      if (
        state.phase !== "active" ||
        !state.binding ||
        (state.binding as { owner?: symbol; sessionId?: string }).owner !== event.owner ||
        (state.binding as { sessionId?: string }).sessionId !== event.sessionId
      ) {
        return reject(state, "reload owner or session does not match the active binding");
      }
      return {
        accepted: true,
        state: {
          ...state,
          phase: "draining",
          reloadOwner: event.owner,
          reloadSessionId: event.sessionId,
        },
      };
    case "finish-drain":
      if (state.phase !== "draining") return reject(state, "authority is not draining");
      if (state.activeCalls !== 0)
        return reject(state, "authority still has active permission leases");
      return { accepted: true, state: { ...state, phase: "reloading", binding: undefined } };
    case "lease-start":
      if (state.phase !== "active" || !state.binding)
        return reject(state, "authority is not active");
      return { accepted: true, state: { ...state, activeCalls: state.activeCalls + 1 } };
    case "prepare": {
      if (state.phase !== "active" && state.phase !== "draining")
        return reject(state, "authority changed during authorization", "authority-changed");
      if (
        !state.binding ||
        event.record.binding !== state.binding ||
        event.record.generation !== state.generation
      ) {
        return reject(state, "authority changed during authorization", "authority-changed");
      }
      if (state.activeCalls <= state.tickets.length)
        return reject(state, "prepare has no active lease");
      if (state.tickets.some((ticket) => ticket.ticket === event.record.ticket)) {
        return reject(state, "authorization ticket is already registered");
      }
      const ready = { ...event.record, status: "ready" as const };
      return {
        accepted: true,
        state: {
          ...state,
          tickets: [...state.tickets, ready],
        },
        record: ready,
      };
    }
    case "prepare-failed":
      if (state.activeCalls <= state.tickets.length)
        return reject(state, "prepare has no active lease");
      return { accepted: true, state: { ...state, activeCalls: state.activeCalls - 1 } };
    case "commit-check": {
      const record = state.tickets.find((ticket) => ticket.ticket === event.ticket);
      if (!record)
        return reject(
          state,
          "Subagent Permission Gate authorization ticket is invalid or already used",
          "invalid-ticket",
        );
      if (record.status !== "ready")
        return reject(
          state,
          "Subagent Permission Gate authorization ticket is already committing",
          "ticket-committing",
        );
      const consumed = {
        ...state,
        tickets: state.tickets.filter((ticket) => ticket !== record),
        activeCalls: Math.max(0, state.activeCalls - 1),
      };
      if (!exactRequest(record.request, event.request))
        return reject(
          consumed,
          "Subagent Permission Gate authorization ticket does not match the exact request",
          "request-mismatch",
        );
      if (
        (state.phase !== "active" && state.phase !== "draining") ||
        state.binding !== record.binding ||
        state.generation !== record.generation
      ) {
        return reject(
          consumed,
          "Subagent Permission Gate authorization ticket is stale",
          "stale-ticket",
        );
      }
      const reserved = { ...record, status: "committing" as const };
      return {
        accepted: true,
        state: {
          ...state,
          tickets: state.tickets.map((ticket) => (ticket === record ? reserved : ticket)),
        },
        record: reserved,
      };
    }
    case "commit": {
      const record = state.tickets.find((ticket) => ticket.ticket === event.ticket);
      if (!record)
        return reject(
          state,
          "Subagent Permission Gate authorization ticket is invalid or already used",
          "invalid-ticket",
        );
      if (record.status !== "committing")
        return reject(
          state,
          "Subagent Permission Gate authorization ticket was not reserved",
          "ticket-unreserved",
        );
      const remaining = state.tickets.filter((ticket) => ticket !== record);
      const consumed = {
        ...state,
        tickets: remaining,
        activeCalls: Math.max(0, state.activeCalls - 1),
      };
      if (!exactRequest(record.request, event.request))
        return reject(
          consumed,
          "Subagent Permission Gate authorization ticket does not match the exact request",
          "request-mismatch",
        );
      if (
        (state.phase !== "active" && state.phase !== "draining") ||
        state.binding !== record.binding ||
        state.generation !== record.generation
      ) {
        return reject(
          consumed,
          "Subagent Permission Gate authorization ticket is stale",
          "stale-ticket",
        );
      }
      if (!event.validated)
        return {
          accepted: false,
          state: {
            ...consumed,
            phase: "failed",
            binding: undefined,
            reloadOwner: undefined,
            reloadSessionId: "",
          },
          reason: "permission commit validation failed",
        };
      return { accepted: true, state: consumed, result: record.result, record };
    }
    case "abandon": {
      const record = state.tickets.find((ticket) => ticket.ticket === event.ticket);
      if (!record) return reject(state, "authorization ticket is invalid or already used");
      if (record.status === "committing")
        return reject(state, "authorization ticket is committing");
      return {
        accepted: true,
        state: {
          ...state,
          tickets: state.tickets.filter((ticket) => ticket !== record),
          activeCalls: Math.max(0, state.activeCalls - 1),
        },
      };
    }
    case "deactivate-check":
      if (
        (state.binding as { owner?: symbol } | undefined)?.owner !== event.owner &&
        state.reloadOwner !== event.owner
      )
        return reject(state, "deactivation owner does not match the authority");
      return { accepted: true, state };
    case "terminate":
      if (state.phase === "inactive" || state.phase === "failed") return { accepted: true, state };
      return {
        accepted: true,
        state: {
          ...state,
          phase: event.phase,
          binding: undefined,
          reloadOwner: undefined,
          reloadSessionId: "",
        },
      };
  }
}
