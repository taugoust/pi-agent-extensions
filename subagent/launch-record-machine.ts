/** The manager's durable decision. Failure is decided only after process death. */
export type LaunchRecord =
  | { rec: "launching"; epoch: string; deadline: number }
  | { rec: "started"; confirmedBy: string }
  | { rec: "failed"; started: boolean; noEffect: boolean };

export type InitialDispatch = "dispatched" | "queued" | "notDispatched" | "none";
/** failing is transient. A restarted observer reads the receipt again. */
export type LaunchState = { launch: LaunchRecord; failing: boolean };
export type LaunchEvidence = { epoch: string; dispatch: InitialDispatch; processAlive: boolean };
export type State = LaunchState | undefined;
export type Event =
  | { type: "begin"; epoch: string; deadline: number }
  | ({ type: "confirm" | "fail" | "stopFailed" | "adopt" } & LaunchEvidence)
  | {
      type: "restore";
      launch?: LaunchRecord;
      started: boolean;
      epoch: string;
      deadline: number;
      launching: boolean;
    }
  | { type: "recoverLegacy"; dispatch: InitialDispatch; processGone: boolean; epoch: string };
export type Result = { ok: true; state: LaunchState } | { ok: false; reason: string };

export function launchStarted(record: LaunchRecord | undefined): boolean {
  return record?.rec === "started" || (record?.rec === "failed" && record.started);
}

function invalidRecord(value: LaunchRecord): string | undefined {
  if (!value || typeof value !== "object") return "Invalid launch record";
  if (value.rec === "launching") {
    if (
      typeof value.epoch !== "string" ||
      !value.epoch ||
      !Number.isSafeInteger(value.deadline) ||
      value.deadline < 0
    )
      return "Invalid launching record";
  } else if (value.rec === "started") {
    if (typeof value.confirmedBy !== "string" || !value.confirmedBy)
      return "Invalid started record";
  } else if (value.rec === "failed") {
    if (
      typeof value.started !== "boolean" ||
      typeof value.noEffect !== "boolean" ||
      (value.started && value.noEffect)
    )
      return "Invalid failed launch record";
  } else return "Invalid launch record";
  return undefined;
}

/** Pure launch decisions. Unreadable receipts and unknown process facts stay in the shell. */
export function step(state: State, event: Event): Result {
  const accept = (launch: LaunchRecord, failing = false): Result => ({
    ok: true,
    state: { launch, failing },
  });
  const reject = (reason: string): Result => ({ ok: false, reason });
  switch (event.type) {
    case "begin":
      if (!event.epoch || !Number.isSafeInteger(event.deadline) || event.deadline < 0)
        return reject("Invalid launch identity or deadline");
      return accept({ rec: "launching", epoch: event.epoch, deadline: event.deadline });
    case "restore": {
      if (event.launch !== undefined) {
        const reason = invalidRecord(event.launch);
        if (reason) return reject(reason);
        if (event.started !== launchStarted(event.launch))
          return reject("Launch record and started flag disagree");
        return accept(event.launch);
      }
      if (event.started) return accept({ rec: "started", confirmedBy: "legacy" });
      if (event.launching)
        return step(state, { type: "begin", epoch: event.epoch, deadline: event.deadline });
      return accept({ rec: "failed", started: false, noEffect: false });
    }
    case "confirm":
      if (
        !state ||
        state.launch.rec !== "launching" ||
        state.failing ||
        event.dispatch !== "dispatched"
      )
        return reject("Launch dispatch is not confirmed");
      return accept({ rec: "started", confirmedBy: event.epoch });
    case "fail":
      if (
        !state ||
        state.launch.rec !== "launching" ||
        state.failing ||
        (state.launch.epoch !== event.epoch && !event.processAlive)
      )
        return reject("Launch cannot fail in this epoch");
      return accept(state.launch, true);
    case "stopFailed": {
      if (!state || state.launch.rec !== "launching" || !state.failing || event.processAlive)
        return reject("Failed launch process is not stopped");
      const started = event.dispatch === "dispatched";
      return accept({ rec: "failed", started, noEffect: !started });
    }
    case "adopt":
      if (
        !state ||
        state.launch.rec !== "launching" ||
        state.launch.epoch === event.epoch ||
        state.failing ||
        event.dispatch === "dispatched" ||
        event.processAlive
      )
        return reject("Launch cannot be adopted");
      return accept({ rec: "failed", started: false, noEffect: true });
    case "recoverLegacy":
      if (!state) return reject("Launch record is unavailable");
      if (state.launch.rec !== "failed" || state.launch.started || state.launch.noEffect)
        return accept(state.launch);
      if (event.dispatch === "dispatched")
        return accept({ rec: "started", confirmedBy: event.epoch });
      if (event.processGone) return accept({ rec: "failed", started: false, noEffect: true });
      return accept(state.launch);
  }
}
