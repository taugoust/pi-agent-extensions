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
  readiness?: Readiness;
};
export type Readiness = {
  phase: "status" | "poll" | "inspect" | "pause" | "ready" | "timeout" | "exited";
  started: number;
  timeoutMs: number;
  deadline: number;
  inspectedAt: number;
  tries: number;
  answered: boolean;
  reportedReady: boolean;
};
type ReadyEvent =
  | { type: "readyBegin"; now: number; timeoutMs: number }
  | { type: "readyStatus"; answered: boolean; ready: boolean }
  | { type: "readyPoll"; now: number; reportedReady: boolean }
  | { type: "readyInspected"; now: number; dead: boolean }
  | { type: "readyPaused" };
export type Event =
  | { type: "authorize"; stage: Action }
  | { type: "completed"; stage: Action }
  | { type: "failed" }
  | ReadyEvent;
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
  if (event.type.startsWith("ready")) {
    if (state.stage !== "gateReleased" || state.pending) return reject();
    const e = event as ReadyEvent;
    const r = state.readiness;
    const accept = (readiness: Readiness): Result => ({
      ok: true,
      state: { ...state, readiness },
    });
    if (e.type === "readyBegin") {
      if (r) return reject();
      return accept({
        phase: "status",
        started: e.now,
        timeoutMs: e.timeoutMs,
        deadline: e.now + e.timeoutMs,
        inspectedAt: -Infinity,
        tries: 0,
        answered: false,
        reportedReady: false,
      });
    }
    if (!r) return reject();
    if (e.type === "readyStatus") {
      if (r.phase !== "status" || (e.ready && !e.answered)) return reject();
      return accept({
        ...r,
        tries: r.tries + 1,
        answered: r.answered || e.answered,
        phase: e.ready ? "ready" : "poll",
      });
    }
    if (e.type === "readyPoll") {
      if (r.phase !== "poll") return reject();
      const reportedReady = r.reportedReady || e.reportedReady;
      const deadline = reportedReady
        ? Math.max(r.deadline, r.started + r.timeoutMs + 60_000)
        : r.deadline;
      return accept({
        ...r,
        reportedReady,
        deadline,
        phase: e.now >= deadline ? "timeout" : e.now - r.inspectedAt >= 2000 ? "inspect" : "pause",
      });
    }
    if (e.type === "readyInspected") {
      if (r.phase !== "inspect") return reject();
      return accept({ ...r, inspectedAt: e.now, phase: e.dead ? "exited" : "pause" });
    }
    if (r.phase !== "pause") return reject();
    return accept({ ...r, phase: "status" });
  }
  if (event.type === "authorize") {
    const order = orders[state.transport];
    if (state.pending || order[order.indexOf(state.stage) + 1] !== event.stage) return reject();
    return { ok: true, state: { ...state, pending: event.stage } };
  }
  if (event.type === "failed") {
    // Failures in preparation between stages also fence all further launch I/O.
    return { ok: true, state: { transport: state.transport, stage: state.stage, failed: true } };
  }
  if (event.type !== "completed" || !state.pending || state.pending !== event.stage)
    return reject();
  return { ok: true, state: { transport: state.transport, stage: event.stage } };
}
