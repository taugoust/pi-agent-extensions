import * as headlessPolicy from "./headless-launch-machine.ts";
import * as nativePolicy from "./native-launch-machine.ts";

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
  failureKind?: "beforeProcess" | "uncertainProcess";
  readiness?: Readiness;
  recovery?: Recovery;
};
export type Recovery = {
  phase:
    | "abortKnown"
    | "readIntent"
    | "absent"
    | "abortSearch"
    | "search"
    | "serverBefore"
    | "panes"
    | "serverAfter"
    | "matched"
    | "identifyFound"
    | "stopFound"
    | "done";
  panePresent: boolean;
  pid?: number;
  token?: string;
  launchToken?: string;
  socketPath?: string;
  serverEpoch?: string;
};
type RecoveryEvent =
  | { type: "recoverPane"; panePresent: boolean; pid?: unknown; token?: unknown }
  | { type: "recoverIntent"; missing: boolean }
  | { type: "recoverAborted" }
  | { type: "recoverFound"; pid?: number; token?: string }
  | {
      type: "recoverIdentity";
      launchToken?: unknown;
      socketPath?: unknown;
      serverEpoch?: unknown;
      socketAbsolute: boolean;
    }
  | { type: "recoverServer"; expected: string; observed: string }
  | { type: "recoverMatches"; matches: string[][] }
  | { type: "recoverPanesRead" }
  | { type: "recoverStopped" };
export type Readiness = {
  phase: "status" | "poll" | "inspect" | "pause" | "ready" | "timeout" | "exited";
  started: number;
  timeoutMs: number;
  deadline: number;
  inspectedAt: number;
  tries: number;
  statusTimeoutMs?: number;
  answered: boolean;
  reportedReady: boolean;
  exitReason?: "worker-signaled-before-ready" | "worker-exited-before-ready";
  timeoutReason?:
    | "no-ready-report"
    | "status-unanswered"
    | "not-ready-for-prompts"
    | "project-trust-prompt";
};
type ReadyEvent =
  | { type: "readyBegin"; now: number; timeoutMs: number }
  | { type: "readyStatus"; answered: boolean; statusOk: boolean; readyForPrompts: boolean }
  | { type: "readyPoll"; now: number; reportedReady: boolean }
  | { type: "readyInspected"; now: number; dead: boolean; gone?: boolean }
  | { type: "readyPaused" }
  | { type: "readyTimeoutDiagnosed"; trustPrompt: boolean }
  | { type: "readyExitDiagnosed"; authorized: boolean; exitSignal?: number };
export type Event =
  | { type: "authorize"; stage: Action }
  | { type: "completed"; stage: Action }
  | { type: "failed"; processRequested?: boolean; exclusiveConflict?: boolean }
  | ReadyEvent
  | RecoveryEvent
  | { type: "headlessPolicy"; state: headlessPolicy.State; event: headlessPolicy.Event }
  | { type: "nativePolicy"; state: nativePolicy.State; event: nativePolicy.Event };
export type Result =
  | {
      ok: true;
      state: State;
      headlessPolicy?: headlessPolicy.Result;
      nativePolicy?: nativePolicy.Result;
    }
  | { ok: false; reason: string };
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
  if (event.type === "headlessPolicy")
    return { ok: true, state, headlessPolicy: headlessPolicy.step(event.state, event.event) };
  if (event.type === "nativePolicy")
    return { ok: true, state, nativePolicy: nativePolicy.step(event.state, event.event) };
  if (event.type.startsWith("recover")) {
    const e = event as RecoveryEvent;
    const r = state.recovery;
    const accept = (recovery: Recovery): Result => ({ ok: true, state: { ...state, recovery } });
    if (e.type === "recoverPane") {
      if (r) return reject();
      if (e.pid !== undefined || e.token !== undefined) {
        if (
          typeof e.pid !== "number" ||
          !Number.isSafeInteger(e.pid) ||
          e.pid < 1 ||
          typeof e.token !== "string" ||
          !/^[a-zA-Z0-9:._-]{1,256}$/.test(e.token)
        )
          return { ok: false, reason: "Launch process identity is unknown" };
        return accept({
          phase: "abortKnown",
          panePresent: e.panePresent,
          pid: e.pid,
          token: e.token,
        });
      }
      return accept({ phase: "readIntent", panePresent: e.panePresent });
    }
    if (!r) return reject();
    if (e.type === "recoverIntent") {
      if (r.phase !== "readIntent") return reject();
      if (e.missing && r.panePresent) return { ok: false, reason: "Launch intent is unavailable" };
      return accept({ ...r, phase: e.missing ? "absent" : "abortSearch" });
    }
    if (e.type === "recoverAborted") {
      if (r.phase !== "abortKnown" && r.phase !== "abortSearch") return reject();
      return accept({ ...r, phase: r.phase === "abortKnown" ? "stopFound" : "search" });
    }
    if (e.type === "recoverIdentity") {
      if (r.phase !== "search") return reject();
      if (
        typeof e.launchToken !== "string" ||
        !/^[a-f0-9]{64}$/.test(e.launchToken) ||
        typeof e.socketPath !== "string" ||
        !e.socketAbsolute ||
        typeof e.serverEpoch !== "string"
      )
        return { ok: false, reason: "Launch server identity is unknown" };
      return accept({
        ...r,
        phase: "serverBefore",
        launchToken: e.launchToken,
        socketPath: e.socketPath,
        serverEpoch: e.serverEpoch,
      });
    }
    if (e.type === "recoverPanesRead") {
      if (r.phase !== "panes") return reject();
      return accept({ ...r, phase: "serverAfter" });
    }
    if (e.type === "recoverServer") {
      if (r.phase !== "serverBefore" && r.phase !== "serverAfter") return reject();
      if (e.expected !== r.serverEpoch || e.expected !== e.observed)
        return { ok: false, reason: "Launch server identity changed" };
      return accept({ ...r, phase: r.phase === "serverBefore" ? "panes" : "matched" });
    }
    if (e.type === "recoverMatches") {
      if (r.phase !== "matched") return reject();
      const matches = e.matches.filter(([token]) => token === r.launchToken);
      if (!matches.length) return accept({ ...r, phase: "done" });
      if (matches.length !== 1) return { ok: false, reason: "Launch pane identity is not unique" };
      const [, pidText, dead] = matches[0];
      if (dead === "1") return accept({ ...r, phase: "done" });
      const pid = Number(pidText);
      if (dead !== "0" || !Number.isSafeInteger(pid) || pid < 1)
        return { ok: false, reason: "Launch pane process identity is unknown" };
      return accept({ ...r, pid, phase: "identifyFound" });
    }
    if (e.type === "recoverFound") {
      if (r.phase !== "search" && r.phase !== "identifyFound") return reject();
      if (r.phase === "identifyFound" && r.pid !== e.pid) return reject();
      if (e.pid === undefined && e.token === undefined) return accept({ ...r, phase: "done" });
      if (!Number.isSafeInteger(e.pid) || (e.pid ?? 0) < 1 || !e.token) return reject();
      return accept({ ...r, phase: "stopFound", pid: e.pid, token: e.token });
    }
    if (r.phase !== "stopFound") return reject();
    return accept({ ...r, phase: "done" });
  }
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
        statusTimeoutMs: 1000,
        answered: false,
        reportedReady: false,
      });
    }
    if (!r) return reject();
    if (e.type === "readyStatus") {
      if (r.phase !== "status" || (!e.answered && (e.statusOk || e.readyForPrompts)))
        return reject();
      const ready = e.statusOk && e.readyForPrompts;
      return accept({
        ...r,
        tries: r.tries + 1,
        answered: r.answered || e.answered,
        phase: ready ? "ready" : "poll",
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
    if (e.type === "readyExitDiagnosed") {
      if (r.phase !== "exited" || r.exitReason) return reject();
      if (!e.authorized)
        return {
          ok: false,
          reason:
            "Worker exited before control became ready. Startup diagnostics were not retained " +
            "because pane ownership changed.",
        };
      return accept({
        ...r,
        exitReason: e.exitSignal ? "worker-signaled-before-ready" : "worker-exited-before-ready",
      });
    }
    if (e.type === "readyTimeoutDiagnosed") {
      if (r.phase !== "timeout" || r.timeoutReason) return reject();
      return accept({
        ...r,
        timeoutReason: e.trustPrompt
          ? "project-trust-prompt"
          : r.answered
            ? "not-ready-for-prompts"
            : r.reportedReady
              ? "status-unanswered"
              : "no-ready-report",
      });
    }
    if (r.phase !== "pause") return reject();
    const timeouts = [1000, 2000, 5000, 10_000];
    return accept({
      ...r,
      phase: "status",
      statusTimeoutMs: timeouts[Math.min(r.tries, timeouts.length - 1)],
    });
  }
  if (event.type === "authorize") {
    if (state.recovery || state.readiness) return reject();
    const order = orders[state.transport];
    if (state.pending || order[order.indexOf(state.stage) + 1] !== event.stage) return reject();
    return { ok: true, state: { ...state, pending: event.stage } };
  }
  if (event.type === "failed") {
    // Failures in preparation between stages also fence all further launch I/O.
    return {
      ok: true,
      state: {
        transport: state.transport,
        stage: state.stage,
        failed: true,
        ...(event.processRequested === undefined
          ? {}
          : {
              failureKind:
                !event.processRequested && !event.exclusiveConflict
                  ? ("beforeProcess" as const)
                  : ("uncertainProcess" as const),
            }),
      },
    };
  }
  if (event.type !== "completed" || !state.pending || state.pending !== event.stage)
    return reject();
  return { ok: true, state: { transport: state.transport, stage: event.stage } };
}
