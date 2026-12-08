/** Pure authorization for the next launch I/O stage. The shell reports its result.
 * Headless intentionally retains its legacy late intent write. Gate release is
 * the commit marker. Durable recovery remains in launch-record-machine. */
export type Transport = "tmux" | "headless";
export type Stage =
  | "reserved"
  | "locked"
  | "sessionPrepared"
  | "intentSaved"
  | "processCreated"
  | "manifestSaved"
  | "nameClaimed"
  | "gateReleased";
export type Action = Exclude<Stage, "reserved">;
export type State = {
  transport: Transport;
  stage: Stage;
  pending?: Action;
  failed?: boolean;
};
export type Event =
  | { type: "authorize"; stage: Action }
  | { type: "completed"; stage: Action }
  | { type: "failed" };
export type Result = { ok: true; state: State } | { ok: false; reason: string };
const orders: Record<Transport, readonly Stage[]> = {
  tmux: [
    "reserved",
    "locked",
    "sessionPrepared",
    "intentSaved",
    "processCreated",
    "manifestSaved",
    "nameClaimed",
    "gateReleased",
  ],
  headless: [
    "reserved",
    "locked",
    "sessionPrepared",
    "processCreated",
    "manifestSaved",
    "nameClaimed",
    "intentSaved",
    "gateReleased",
  ],
};
export function step(state: State, event: Event): Result {
  const reject = (): Result => ({ ok: false, reason: "Launch commit stage is not authorized" });
  if (state.failed) return reject();
  if (event.type === "authorize") {
    const order = orders[state.transport];
    if (state.pending || order[order.indexOf(state.stage) + 1] !== event.stage) return reject();
    return { ok: true, state: { ...state, pending: event.stage } };
  }
  if (event.type === "failed") {
    // Failures in preparation between stages also fence all further launch I/O.
    return { ok: true, state: { transport: state.transport, stage: state.stage, failed: true } };
  }
  if (!state.pending || state.pending !== event.stage) return reject();
  return { ok: true, state: { transport: state.transport, stage: event.stage } };
}
