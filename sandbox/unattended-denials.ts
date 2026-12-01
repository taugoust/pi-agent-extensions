import { closeSync, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { constants } from "node:fs";

export const UNATTENDED_ENV = "PI_AGENTSH_UNATTENDED";
export const EGRESS_EVENTS_FILE_ENV = "PI_AGENTSH_EGRESS_EVENTS_FILE";
export const EGRESS_SESSION_ID_ENV = "PI_AGENTSH_EGRESS_SESSION_ID";
export const UNATTENDED_STATE_ENTRY = "agentsh-unattended-denials-v1";
export const UNATTENDED_ESCALATION_ENTRY = "agentsh-unattended-escalation-v1";
export const CONSECUTIVE_DENIAL_LIMIT = 3;
export const TOTAL_DENIAL_LIMIT = 20;

const MAX_AUDIT_BYTES = 64 * 1024 * 1024;
const MAX_AUDIT_LINE_BYTES = 64 * 1024;
const RECENT_EVENT_LIMIT = 256;

export type NetworkDecisionEvent = {
  id: string;
  commandId?: string;
  decision: "allow" | "deny";
  reason?: string;
  rule?: string;
  target?: string;
};

export type UnattendedDenialState = {
  version: 1;
  sessionId: string;
  auditFile: string;
  device: number;
  inode: number;
  offset: number;
  recentEventIds: string[];
  totalDenials: number;
  consecutiveDenials: number;
  stopped: boolean;
};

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
  if (
    restored?.version === 1 &&
    (restored.sessionId !== sessionId || restored.auditFile !== auditFile)
  )
    throw new Error("Unattended denial state does not match the current Draft audit binding");
  const valid =
    restored?.version === 1 &&
    restored.sessionId === sessionId &&
    restored.auditFile === auditFile &&
    Number.isSafeInteger(restored.totalDenials) &&
    Number(restored.totalDenials) >= 0 &&
    Number(restored.totalDenials) <= TOTAL_DENIAL_LIMIT &&
    Number.isSafeInteger(restored.consecutiveDenials) &&
    Number(restored.consecutiveDenials) >= 0 &&
    Number(restored.consecutiveDenials) <= CONSECUTIVE_DENIAL_LIMIT &&
    Number.isSafeInteger(restored.offset) &&
    Number(restored.offset) >= 0 &&
    Number(restored.offset) <= MAX_AUDIT_BYTES &&
    Number.isSafeInteger(restored.device) &&
    Number(restored.device) >= 0 &&
    Number.isSafeInteger(restored.inode) &&
    Number(restored.inode) >= 0 &&
    Array.isArray(restored.recentEventIds);
  if (restored?.version === 1 && !valid)
    throw new Error("Unattended denial state has invalid counters or audit offset");
  return {
    version: 1,
    sessionId,
    auditFile,
    device: valid ? Number(restored.device) : 0,
    inode: valid ? Number(restored.inode) : 0,
    offset: valid ? Number(restored.offset) : 0,
    recentEventIds: valid
      ? restored
          .recentEventIds!.filter((id): id is string => typeof id === "string")
          .slice(-RECENT_EVENT_LIMIT)
      : [],
    totalDenials: valid ? Math.max(0, Number(restored.totalDenials)) : 0,
    consecutiveDenials: valid ? Math.max(0, Number(restored.consecutiveDenials)) : 0,
    stopped: valid && restored.stopped === true,
  };
}

function parseEvent(line: Buffer, expectedSessionId: string): NetworkDecisionEvent | undefined {
  if (line.length === 0 || line.length > MAX_AUDIT_LINE_BYTES) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString("utf8"));
  } catch {
    return undefined;
  }
  const raw = object(parsed);
  if (raw?.type !== "net_egress_outcome" || raw.session_id !== expectedSessionId) return undefined;
  const id = nonempty(raw.id, 256);
  const policy = object(raw.policy);
  const fields = object(raw.fields);
  if (!id || !policy || !fields) return undefined;
  let decision: NetworkDecisionEvent["decision"];
  if (fields.outcome_class === "policy_denial") decision = "deny";
  else if (fields.outcome_class === "success") decision = "allow";
  else return undefined;
  return {
    id,
    ...(nonempty(raw.command_id, 256) ? { commandId: nonempty(raw.command_id, 256) } : {}),
    decision,
    reason: nonempty(policy.message, 4096) || nonempty(fields?.proxy_error, 4096),
    rule: nonempty(policy.rule, 1024),
    target: nonempty(raw.remote, 1024) || nonempty(raw.domain, 1024),
  };
}

function applyDecision(state: UnattendedDenialState, event: NetworkDecisionEvent) {
  if (state.recentEventIds.includes(event.id)) return false;
  state.recentEventIds.push(event.id);
  if (state.recentEventIds.length > RECENT_EVENT_LIMIT)
    state.recentEventIds.splice(0, state.recentEventIds.length - RECENT_EVENT_LIMIT);
  if (event.decision === "allow") state.consecutiveDenials = 0;
  else {
    state.totalDenials += 1;
    state.consecutiveDenials += 1;
    if (
      state.consecutiveDenials >= CONSECUTIVE_DENIAL_LIMIT ||
      state.totalDenials >= TOTAL_DENIAL_LIMIT
    )
      state.stopped = true;
  }
  return true;
}

/** Read only newly appended records from the wrapper-provided host audit file. */
export function pollHostEgressAudit(state: UnattendedDenialState): AuditPoll {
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
    pathStat.uid !== process.geteuid() ||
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
      (directParent && parent.uid !== process.geteuid()) ||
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
      opened.uid !== process.geteuid() ||
      (opened.mode & 0o077) !== 0 ||
      opened.dev !== pathStat.dev ||
      opened.ino !== pathStat.ino
    )
      throw new Error("AgentSH host egress audit file identity changed while opening");
    if (opened.size > MAX_AUDIT_BYTES)
      throw new Error("AgentSH host egress audit file exceeds its size limit");
    if (state.device !== opened.dev || state.inode !== opened.ino) {
      state.device = opened.dev;
      state.inode = opened.ino;
      state.offset = 0;
      state.recentEventIds = [];
    }
    const start = state.offset;
    const end = opened.size;
    if (end < start) throw new Error("AgentSH host egress audit file was truncated");
    if (end === start) return { events: [], state };
    const bytes = Buffer.alloc(end - start);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(descriptor, bytes, read, bytes.length - read, start + read);
      if (count === 0) break;
      read += count;
    }
    const completeLength = bytes.subarray(0, read).lastIndexOf(0x0a) + 1;
    if (completeLength === 0) {
      if (read > MAX_AUDIT_LINE_BYTES)
        throw new Error("AgentSH host egress audit record exceeds its line limit");
      return { events: [], state };
    }
    const complete = bytes.subarray(0, completeLength);
    const emitted: NetworkDecisionEvent[] = [];
    let lineStart = 0;
    while (lineStart < complete.length) {
      const newline = complete.indexOf(0x0a, lineStart);
      if (newline < 0) break;
      const line = complete.subarray(lineStart, newline);
      if (line.length > MAX_AUDIT_LINE_BYTES)
        throw new Error("AgentSH host egress audit record exceeds its line limit");
      const event = parseEvent(line, state.sessionId);
      if (event && applyDecision(state, event)) emitted.push(event);
      lineStart = newline + 1;
    }
    state.offset += completeLength;
    return { events: emitted, state };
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
  if (state.stopped) return false;
  return applyDecision(state, {
    id: eventId,
    decision: "deny",
  });
}

export function escalationMessage(state: UnattendedDenialState) {
  return (
    `Unattended AgentSH worker reached its denial limit (${state.consecutiveDenials} ` +
    `consecutive, ${state.totalDenials} total). Stop and escalate to the supervising user.`
  );
}
