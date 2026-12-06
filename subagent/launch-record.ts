import { readFileSync } from "node:fs";
import { TuiWorkerStore } from "./tui-worker-store.ts";

export const LAUNCH_DEADLINE_MS = 30_000;
export const HEADLESS_LAUNCH_DEADLINE_MS = 45_000;

export function parentEpoch(): string {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!/^\d+$/.test(started ?? "")) throw new Error("Parent process identity is unavailable");
  return `${process.pid}:${started}`;
}

/** The manager's durable decision. Failure is decided only after process death. */
export type LaunchRecord =
  | { rec: "launching"; epoch: string; deadline: number }
  | { rec: "started"; confirmedBy: string }
  | { rec: "failed"; started: boolean; noEffect: boolean };

export type InitialDispatch = "dispatched" | "queued" | "notDispatched" | "none";

/** This launch failed before it could ask for a process. */
export class LaunchFailedBeforeProcess extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Read offline. Unreadable or ambiguous evidence throws rather than proving no effect. */
export function readInitialDispatch(directory: string, childId: string): InitialDispatch {
  const requestId = `initial:${childId}`;
  const state = new TuiWorkerStore(directory).readState(false);
  // The protocol request ID is initial:<childId>. The server namespaces model requests.
  const key = `model:${requestId}`;
  if (!Object.hasOwn(state.receipts, key)) return "none";
  const receipt = state.receipts[key];
  const response = receipt?.response;
  if (
    !receipt ||
    typeof receipt.digest !== "string" ||
    !response ||
    response.protocol !== 1 ||
    response.requestId !== requestId ||
    typeof response.ok !== "boolean"
  ) {
    throw new Error("Initial prompt dispatch is undecided");
  }
  if (response.ok && response.receipt === "accepted") return "dispatched";
  if (response.ok && response.receipt === "queued") return "queued";
  if (!response.ok && response.receipt === "failed") return "notDispatched";
  if (
    !response.ok &&
    (response.data as { status?: string } | undefined)?.status === "not_dispatched"
  )
    return "notDispatched";
  throw new Error("Initial prompt dispatch is undecided");
}

export function launchDidNothing(record?: LaunchRecord): boolean {
  return record?.rec === "failed" && record.noEffect;
}

export function launchStarted(record: LaunchRecord): boolean {
  return record.rec === "started" || (record.rec === "failed" && record.started);
}

/** Keep the old persisted field for readers that do not know about launch records. */
export function setLaunchRecord(
  child: { launch?: LaunchRecord; started: boolean },
  launch: LaunchRecord,
): void {
  child.launch = launch;
  child.started = launchStarted(launch);
}

function validateLaunchRecord(value: LaunchRecord): void {
  if (!value || typeof value !== "object") throw new Error("Invalid launch record");
  if (value.rec === "launching") {
    if (
      typeof value.epoch !== "string" ||
      !value.epoch ||
      !Number.isSafeInteger(value.deadline) ||
      value.deadline < 0
    )
      throw new Error("Invalid launching record");
  } else if (value.rec === "started") {
    if (typeof value.confirmedBy !== "string" || !value.confirmedBy)
      throw new Error("Invalid started record");
  } else if (value.rec === "failed") {
    if (
      typeof value.started !== "boolean" ||
      typeof value.noEffect !== "boolean" ||
      (value.started && value.noEffect)
    )
      throw new Error("Invalid failed launch record");
  } else throw new Error("Invalid launch record");
}

/** Old failures remain undecided here. Receipt recovery is a separate step. */
export function restoreLaunchRecord(
  child: { launch?: LaunchRecord; started: boolean },
  epoch: string,
  deadline: number,
  launching: boolean,
): void {
  if (child.launch !== undefined) {
    validateLaunchRecord(child.launch);
    if (child.started !== launchStarted(child.launch))
      throw new Error("Launch record and started flag disagree");
    return;
  }
  if (child.started) setLaunchRecord(child, { rec: "started", confirmedBy: "legacy" });
  else if (launching) setLaunchRecord(child, doBegin(epoch, deadline).launch);
  else setLaunchRecord(child, { rec: "failed", started: false, noEffect: false });
}

/** Old undecided records need a receipt, or proof that the process is gone. */
export function recoverLegacyLaunch(
  record: LaunchRecord,
  dispatch: InitialDispatch,
  processGone: boolean,
  epoch: string,
): LaunchRecord {
  if (record.rec !== "failed" || record.started || record.noEffect) return record;
  if (dispatch === "dispatched") return { rec: "started", confirmedBy: epoch };
  if (processGone) return { rec: "failed", started: false, noEffect: true };
  return record;
}

/** failing is not saved. After a restart the next observer decides again from the receipt. */
export type LaunchState = { launch: LaunchRecord; failing: boolean };
export type LaunchEvidence = {
  epoch: string;
  dispatch: InitialDispatch;
  processAlive: boolean;
};

// Model action begin (spec/launch/launch.qnt).
export function doBegin(epoch: string, deadline: number): LaunchState {
  if (!epoch || !Number.isSafeInteger(deadline) || deadline < 0)
    throw new Error("Invalid launch identity or deadline");
  return { launch: { rec: "launching", epoch, deadline }, failing: false };
}

// Model action confirm (spec/launch/launch.qnt).
export function canConfirm(state: LaunchState, evidence: LaunchEvidence): boolean {
  return state.launch.rec === "launching" && !state.failing && evidence.dispatch === "dispatched";
}

export function doConfirm(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  if (!canConfirm(state, evidence)) throw new Error("Launch dispatch is not confirmed");
  return { launch: { rec: "started", confirmedBy: evidence.epoch }, failing: false };
}

// Model action fail (spec/launch/launch.qnt).
export function canFail(state: LaunchState, evidence: LaunchEvidence): boolean {
  return (
    state.launch.rec === "launching" &&
    !state.failing &&
    (state.launch.epoch === evidence.epoch || evidence.processAlive)
  );
}

export function doFail(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  if (!canFail(state, evidence)) throw new Error("Launch cannot fail in this epoch");
  return { launch: state.launch, failing: true };
}

// Model action stopFailed (spec/launch/launch.qnt).
// The caller must stop the process and then read the receipt again.
export function canStopFailed(state: LaunchState, evidence: LaunchEvidence): boolean {
  return state.launch.rec === "launching" && state.failing && !evidence.processAlive;
}

export function doStopFailed(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  if (!canStopFailed(state, evidence)) throw new Error("Failed launch process is not stopped");
  const started = evidence.dispatch === "dispatched";
  return { launch: { rec: "failed", started, noEffect: !started }, failing: false };
}

// Model action adopt (spec/launch/launch.qnt).
export function canAdopt(state: LaunchState, evidence: LaunchEvidence): boolean {
  return (
    state.launch.rec === "launching" &&
    state.launch.epoch !== evidence.epoch &&
    !state.failing &&
    evidence.dispatch !== "dispatched" &&
    !evidence.processAlive
  );
}

export function doAdopt(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  if (!canAdopt(state, evidence)) throw new Error("Launch cannot be adopted");
  return { launch: { rec: "failed", started: false, noEffect: true }, failing: false };
}

export function resumable(record: LaunchRecord, processAlive: boolean): boolean {
  return (
    record.rec !== "launching" &&
    !processAlive &&
    (launchStarted(record) || (record.rec === "failed" && record.noEffect))
  );
}
