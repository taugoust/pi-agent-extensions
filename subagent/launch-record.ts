import { readFileSync } from "node:fs";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import {
  step,
  launchStarted,
  type Event,
  type State,
  type LaunchState,
  type LaunchEvidence,
  type LaunchRecord,
  type InitialDispatch,
} from "./launch-record-machine.ts";
export { step, launchStarted } from "./launch-record-machine.ts";
export type {
  Event,
  State,
  LaunchState,
  LaunchEvidence,
  LaunchRecord,
  InitialDispatch,
} from "./launch-record-machine.ts";

export const LAUNCH_DEADLINE_MS = 30_000;
export const HEADLESS_LAUNCH_DEADLINE_MS = 45_000;
/** A pending native group waits this long for parent authority that allows its launch. */
export const LAUNCH_AUTHORITY_TIMEOUT_MS = 120_000;

export function parentEpoch(): string {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!/^\d+$/.test(started ?? "")) throw new Error("Parent process identity is unavailable");
  return `${process.pid}:${started}`;
}

/** This launch failed before it could ask for a process. */
export class LaunchFailedBeforeProcess extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

/** Read offline. Unreadable or ambiguous evidence throws rather than proving no effect. */
export function readInitialDispatch(
  directory: string,
  childId: string,
  expectedWorkerEpoch?: string,
): InitialDispatch {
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
    (expectedWorkerEpoch !== undefined && response.workerEpoch !== expectedWorkerEpoch) ||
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

/** Keep the old persisted field for readers that do not know about launch records. */
export function setLaunchRecord(
  child: { launch?: LaunchRecord; started: boolean },
  launch: LaunchRecord,
): void {
  child.launch = launch;
  child.started = launchStarted(launch);
}

function transition(state: State, event: Event): LaunchState {
  const result = step(state, event);
  if (!result.ok) throw new Error(result.reason);
  return result.state;
}

/** Old failures remain undecided here. Receipt recovery is a separate step. */
export function restoreLaunchRecord(
  child: { launch?: LaunchRecord; started: boolean },
  epoch: string,
  deadline: number,
  launching: boolean,
): void {
  const next = transition(undefined, {
    type: "restore",
    ...child,
    epoch,
    deadline,
    launching,
  });
  if (child.launch === undefined) setLaunchRecord(child, next.launch);
}

/** Old undecided records need a receipt, or proof that the process is gone. */
export function recoverLegacyLaunch(
  record: LaunchRecord,
  dispatch: InitialDispatch,
  processGone: boolean,
  epoch: string,
): LaunchRecord {
  return transition(
    { launch: record, failing: false },
    {
      type: "recoverLegacy",
      dispatch,
      processGone,
      epoch,
    },
  ).launch;
}

// Model action begin (spec/launch/launch.qnt).
export function doBegin(epoch: string, deadline: number): LaunchState {
  return transition(undefined, { type: "begin", epoch, deadline });
}

// Model action confirm (spec/launch/launch.qnt).
export function canConfirm(state: LaunchState, evidence: LaunchEvidence): boolean {
  return step(state, { type: "confirm", ...evidence }).ok;
}

export function doConfirm(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  return transition(state, { type: "confirm", ...evidence });
}

// Model action fail (spec/launch/launch.qnt).
export function canFail(state: LaunchState, evidence: LaunchEvidence): boolean {
  return step(state, { type: "fail", ...evidence }).ok;
}

export function doFail(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  return transition(state, { type: "fail", ...evidence });
}

// Model action stopFailed (spec/launch/launch.qnt).
// The caller must stop the process and then read the receipt again.
export function canStopFailed(state: LaunchState, evidence: LaunchEvidence): boolean {
  return step(state, { type: "stopFailed", ...evidence }).ok;
}

export function doStopFailed(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  return transition(state, { type: "stopFailed", ...evidence });
}

// Model action adopt (spec/launch/launch.qnt).
export function canAdopt(state: LaunchState, evidence: LaunchEvidence): boolean {
  return step(state, { type: "adopt", ...evidence }).ok;
}

export function doAdopt(state: LaunchState, evidence: LaunchEvidence): LaunchState {
  return transition(state, { type: "adopt", ...evidence });
}

export function resumable(record: LaunchRecord, processAlive: boolean): boolean {
  return (
    record.rec !== "launching" &&
    !processAlive &&
    (launchStarted(record) || (record.rec === "failed" && record.noEffect))
  );
}
