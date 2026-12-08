export type PermissionRelayState = Readonly<{
  hello: boolean;
  goodbye: boolean;
  closed: boolean;
  seen: ReadonlySet<string>;
  pending?: string;
}>;

export type PermissionRelayEvent =
  | { type: "hello" }
  | { type: "admit"; id: string; requestLimit: number }
  | { type: "authorize"; id: string; cwdMatches: boolean; requestLimit: number }
  | { type: "cancel"; id: string }
  | { type: "can-respond"; id: string }
  | { type: "responded"; id: string }
  | { type: "goodbye" }
  | { type: "close" };

export type PermissionRelayRejectionCode =
  | "relay-closed"
  | "relay-goodbye"
  | "duplicate-hello"
  | "request-before-hello"
  | "request-limit"
  | "concurrent-request"
  | "duplicate-request-id"
  | "cwd-mismatch"
  | "unknown-cancellation"
  | "stale-response"
  | "goodbye-before-hello"
  | "goodbye-pending";

export type PermissionRelayStep =
  | { state: PermissionRelayState; effects?: readonly { type: "abort"; id: string }[] }
  | {
      state: PermissionRelayState;
      rejection: { code: PermissionRelayRejectionCode; message: string };
    };

export const initialPermissionRelayState: PermissionRelayState = {
  hello: false,
  goodbye: false,
  closed: false,
  seen: new Set(),
};

function reject(
  state: PermissionRelayState,
  code: PermissionRelayRejectionCode,
  message: string,
): PermissionRelayStep {
  return { state, rejection: { code, message } };
}

/** Pure authorization-protocol transition. Socket and authority effects stay in the shell. */
export function stepPermissionRelay(
  state: PermissionRelayState,
  event: PermissionRelayEvent,
): PermissionRelayStep {
  if (state.closed) return reject(state, "relay-closed", "relay is closed");
  switch (event.type) {
    case "hello":
      if (state.hello) return reject(state, "duplicate-hello", "duplicate hello");
      return { state: { ...state, hello: true } };
    case "admit":
    case "authorize": {
      if (state.goodbye) return reject(state, "relay-goodbye", "goodbye already received");
      if (!state.hello)
        return reject(state, "request-before-hello", "request received before hello");
      if (state.seen.size >= event.requestLimit)
        return reject(state, "request-limit", "request limit exceeded");
      if (state.pending)
        return reject(state, "concurrent-request", "concurrent authorization request");
      if (state.seen.has(event.id))
        return reject(state, "duplicate-request-id", "duplicate request id");
      if (event.type === "admit") return { state };
      if (!event.cwdMatches) {
        return reject(state, "cwd-mismatch", "child working directory does not match launch cwd");
      }
      const seen = new Set(state.seen);
      seen.add(event.id);
      return { state: { ...state, seen, pending: event.id } };
    }
    case "cancel":
      if (!state.hello)
        return reject(state, "request-before-hello", "request received before hello");
      if (!state.pending || state.pending !== event.id) {
        return state.seen.has(event.id)
          ? { state }
          : reject(state, "unknown-cancellation", "cancellation has no known request");
      }
      return {
        state: { ...state, pending: undefined },
        effects: [{ type: "abort", id: event.id }],
      };
    case "can-respond":
    case "responded":
      if (state.pending !== event.id)
        return reject(state, "stale-response", "response has no pending authorization");
      if (event.type === "can-respond") return { state };
      return { state: { ...state, pending: undefined } };
    case "goodbye":
      if (!state.hello)
        return reject(state, "goodbye-before-hello", "goodbye received before hello");
      if (state.pending)
        return reject(state, "goodbye-pending", "goodbye received with a pending authorization");
      return { state: { ...state, goodbye: true } };
    case "close":
      return {
        state: { ...state, closed: true, pending: undefined },
        effects: state.pending ? [{ type: "abort", id: state.pending }] : [],
      };
  }
}
