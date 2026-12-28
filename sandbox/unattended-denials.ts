import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { constants } from "node:fs";
import { userInfo } from "node:os";

export const UNATTENDED_ENV = "PI_AGENTSH_UNATTENDED";
export const EGRESS_EVENTS_FILE_ENV = "PI_AGENTSH_EGRESS_EVENTS_FILE";
export const EGRESS_SESSION_ID_ENV = "PI_AGENTSH_EGRESS_SESSION_ID";
export const UNATTENDED_STATE_ENTRY = "agentsh-unattended-denials-v1";
export const UNATTENDED_ESCALATION_ENTRY = "agentsh-unattended-escalation-v1";
import {
  initialState,
  MAX_AUDIT_BYTES,
  step,
  type Event,
  type NetworkDecisionEvent,
  type UnattendedDenialState,
} from "./denial-budget-machine.js";
export {
  CONSECUTIVE_DENIAL_LIMIT,
  TOTAL_DENIAL_LIMIT,
  type NetworkDecisionEvent,
  type UnattendedDenialState,
} from "./denial-budget-machine.js";

export type AuditPoll = {
  events: NetworkDecisionEvent[];
  state: UnattendedDenialState;
};

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function nonempty(value: unknown, maximum: number): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= maximum
    ? value.trim()
    : undefined;
}

export function unattendedWorkerEnabled(env: Record<string, string | undefined> = process.env) {
  return env[UNATTENDED_ENV]?.trim() === "1";
}

export function initialUnattendedDenialState(
  sessionId: string,
  auditFile: string,
  restored?: Partial<UnattendedDenialState>,
): UnattendedDenialState {
  const result = step(initialState(), { type: "restore", sessionId, auditFile, restored });
  if (result.rejection) throw new Error(result.rejection);
  return result.state.budget!;
}

/** Goal counters survive Discard; the old Draft's audit cursor does not. */
export function goalDenialStateForDraft(
  sessionId: string,
  auditFile: string,
  budget: { total: number; consecutive: number; stopped: boolean },
  previous?: Partial<UnattendedDenialState>,
): UnattendedDenialState {
  const cursor =
    previous?.sessionId === sessionId && previous.auditFile === auditFile ? previous : undefined;
  return initialUnattendedDenialState(sessionId, auditFile, {
    device: 0,
    inode: 0,
    offset: 0,
    recentEventIds: [],
    ...cursor,
    version: 1,
    sessionId,
    auditFile,
    totalDenials: budget.total,
    consecutiveDenials: budget.consecutive,
    stopped: budget.stopped,
  });
}

function transition(state: UnattendedDenialState, event: Event) {
  const result = step(initialState(state), event);
  Object.assign(state, result.state.budget);
  if (result.rejection) throw new Error(result.rejection);
  return result;
}

/** Read only newly appended records from the wrapper-provided host audit file. */
export function pollHostEgressAudit(state: UnattendedDenialState): AuditPoll {
  const uid = userInfo().uid;
  let pathStat;
  try {
    pathStat = lstatSync(state.auditFile);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("AgentSH host egress audit file is unavailable");
    throw error;
  }
  if (
    !pathStat.isFile() ||
    pathStat.isSymbolicLink() ||
    pathStat.uid !== uid ||
    (pathStat.mode & 0o077) !== 0 ||
    pathStat.size > MAX_AUDIT_BYTES
  )
    throw new Error("AgentSH host egress audit file has an unsafe owner, mode, type, or size");
  let directParent = true;
  for (let directory = state.auditFile.slice(0, state.auditFile.lastIndexOf("/")); ; ) {
    const parent = lstatSync(directory || "/");
    const stickyRootTemp = parent.uid === 0 && (parent.mode & 0o1000) !== 0;
    if (
      !parent.isDirectory() ||
      parent.isSymbolicLink() ||
      (directParent && parent.uid !== uid) ||
      ((parent.mode & 0o022) !== 0 && !stickyRootTemp)
    )
      throw new Error("AgentSH host egress audit parent directory is unsafe");
    if (!directory || directory === "/") break;
    directParent = false;
    const slash = directory.lastIndexOf("/");
    directory = slash <= 0 ? "/" : directory.slice(0, slash);
  }

  const descriptor = openSync(state.auditFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile() ||
      opened.uid !== uid ||
      (opened.mode & 0o077) !== 0 ||
      opened.dev !== pathStat.dev ||
      opened.ino !== pathStat.ino
    )
      throw new Error("AgentSH host egress audit file identity changed while opening");
    if (opened.size > MAX_AUDIT_BYTES)
      throw new Error("AgentSH host egress audit file exceeds its size limit");
    const openedResult = transition(state, {
      type: "audit-opened",
      device: opened.dev,
      inode: opened.ino,
      size: opened.size,
    });
    const request = openedResult.effects.find((effect) => effect.type === "read");
    if (!request) return { events: [], state };
    const { start, length } = request;
    const bytes = Buffer.alloc(length);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(descriptor, bytes, read, bytes.length - read, start + read);
      if (count === 0) break;
      read += count;
    }
    const chunk = transition(state, { type: "audit-chunk", bytes: bytes.subarray(0, read) });
    return { events: chunk.events, state };
  } finally {
    closeSync(descriptor);
  }
}

/** Count only typed AgentSH denials, never words found in untrusted tool output. */
export function localDenialReason(toolName: string, details: unknown): string | undefined {
  const info = object(details);
  if (
    !["bash", "read", "write", "edit", "background_job"].includes(toolName) ||
    info?.backend !== "agentsh" ||
    info.failureKind !== "policy_or_approval_denial"
  )
    return undefined;
  return nonempty(info.message, 4096) || "AgentSH policy or approval denied the operation";
}

export function recordLocalDenial(state: UnattendedDenialState, eventId: string) {
  return transition(state, { type: "local-denial", id: eventId }).counted;
}

export function escalationMessage(state: UnattendedDenialState) {
  return (
    `Unattended AgentSH worker reached its denial limit (${state.consecutiveDenials} ` +
    `consecutive, ${state.totalDenials} total). Stop and escalate to the supervising user.`
  );
}
