// The audit binding and file identity are observations, never resolved here.
export const CONSECUTIVE_DENIAL_LIMIT = 3;
export const TOTAL_DENIAL_LIMIT = 20;
export const MAX_AUDIT_BYTES = 64 * 1024 * 1024;
export const MAX_AUDIT_LINE_BYTES = 64 * 1024;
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

export type State = {
  budget?: UnattendedDenialState;
  stopNotified: boolean;
  endedToolCalls: readonly string[];
  pendingDenials: readonly NetworkDecisionEvent[];
};

export type Event =
  | {
      type: "restore";
      sessionId: string;
      auditFile: string;
      restored?: Partial<UnattendedDenialState>;
    }
  | { type: "binding"; enabled: boolean; sessionId: string; auditFile: string }
  | { type: "audit-opened"; device: number; inode: number; size: number }
  | { type: "audit-chunk"; bytes: Buffer }
  | { type: "local-denial"; id: string }
  | { type: "poll" }
  | {
      type: "audit-result";
      before: UnattendedDenialState;
      budget: UnattendedDenialState;
      events: readonly NetworkDecisionEvent[];
      initial: boolean;
    }
  | { type: "unavailable" }
  | { type: "report"; enabled: boolean; reasons: readonly string[] }
  | { type: "tool-result"; toolCallId: string; localReason?: string }
  | {
      type: "tool-end";
      toolCallId: string;
      durationMs?: number;
      isError: boolean;
      localReason?: string;
    };

export type Effect =
  | { type: "restore" }
  | { type: "missing-binding" }
  | { type: "read"; start: number; length: number }
  | { type: "poll" }
  | { type: "persist" }
  | { type: "stop" }
  | { type: "report"; reasons: string[]; budget: UnattendedDenialState }
  | { type: "host-denials"; denials: readonly NetworkDecisionEvent[] }
  | { type: "escalation" };

export type Result = {
  state: State;
  effects: Effect[];
  events: NetworkDecisionEvent[];
  counted: boolean;
  rejection?: string;
};

export function initialState(budget?: UnattendedDenialState): State {
  return { budget, stopNotified: false, endedToolCalls: [], pendingDenials: [] };
}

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
    reason: nonempty(policy.message, 4096) || nonempty(fields.proxy_error, 4096),
    rule: nonempty(policy.rule, 1024),
    target: nonempty(raw.remote, 1024) || nonempty(raw.domain, 1024),
  };
}

// Mutates only the private budget copy made by step. Audit batches deliberately finish
// counting after exhaustion. Local events cannot change an already stopped budget.
function applyDecision(budget: UnattendedDenialState, event: NetworkDecisionEvent) {
  if (budget.recentEventIds.includes(event.id)) return false;
  budget.recentEventIds.push(event.id);
  if (budget.recentEventIds.length > RECENT_EVENT_LIMIT)
    budget.recentEventIds.splice(0, budget.recentEventIds.length - RECENT_EVENT_LIMIT);
  if (event.decision === "allow") budget.consecutiveDenials = 0;
  else {
    budget.totalDenials += 1;
    budget.consecutiveDenials += 1;
    if (
      budget.consecutiveDenials >= CONSECUTIVE_DENIAL_LIMIT ||
      budget.totalDenials >= TOTAL_DENIAL_LIMIT
    )
      budget.stopped = true;
  }
  return true;
}

export function step(current: State, event: Event): Result {
  const budget = current.budget && {
    ...current.budget,
    recentEventIds: [...current.budget.recentEventIds],
  };
  let state: State = { ...current, budget };
  const result: Result = { state, effects: [], events: [], counted: false };
  const reject = (rejection: string) => ({ ...result, rejection });
  switch (event.type) {
    case "restore": {
      const { sessionId, auditFile, restored } = event;
      if (
        restored?.version === 1 &&
        (restored.sessionId !== sessionId || restored.auditFile !== auditFile)
      )
        return reject("Unattended denial state does not match the current Draft audit binding");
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
        return reject("Unattended denial state has invalid counters or audit offset");
      state.budget = {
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
      break;
    }
    case "binding":
      if (!event.enabled) break;
      if (
        event.auditFile.startsWith("/") &&
        /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
          event.sessionId,
        )
      ) {
        result.effects.push({ type: "restore" });
      } else {
        state = step(state, {
          type: "restore",
          sessionId: event.sessionId || "unbound",
          auditFile: event.auditFile || "unbound",
        }).state;
        state.budget!.stopped = true;
        result.state = state;
        result.effects.push({ type: "missing-binding" });
      }
      break;
    case "audit-opened":
      if (!budget) break;
      if (budget.device !== event.device || budget.inode !== event.inode) {
        budget.device = event.device;
        budget.inode = event.inode;
        budget.offset = 0;
        budget.recentEventIds = [];
      }
      if (event.size < budget.offset) return reject("AgentSH host egress audit file was truncated");
      if (event.size !== budget.offset)
        result.effects.push({
          type: "read",
          start: budget.offset,
          length: event.size - budget.offset,
        });
      break;
    case "audit-chunk": {
      if (!budget) break;
      const completeLength = event.bytes.lastIndexOf(0x0a) + 1;
      if (completeLength === 0) {
        if (event.bytes.length > MAX_AUDIT_LINE_BYTES)
          return reject("AgentSH host egress audit record exceeds its line limit");
        break;
      }
      const complete = event.bytes.subarray(0, completeLength);
      let lineStart = 0;
      while (lineStart < complete.length) {
        const newline = complete.indexOf(0x0a, lineStart);
        if (newline < 0) break;
        const line = complete.subarray(lineStart, newline);
        if (line.length > MAX_AUDIT_LINE_BYTES)
          return reject("AgentSH host egress audit record exceeds its line limit");
        const decision = parseEvent(line, budget.sessionId);
        if (decision && applyDecision(budget, decision)) result.events.push(decision);
        lineStart = newline + 1;
      }
      budget.offset += completeLength;
      break;
    }
    case "local-denial":
      if (budget && !budget.stopped)
        result.counted = applyDecision(budget, { id: event.id, decision: "deny" });
      break;
    case "poll":
      if (budget && !budget.stopped) result.effects.push({ type: "poll" });
      break;
    case "audit-result":
      state.budget = { ...event.budget, recentEventIds: [...event.budget.recentEventIds] };
      state.pendingDenials = [
        ...state.pendingDenials,
        ...event.events.filter((candidate) => candidate.decision === "deny"),
      ];
      if (
        event.initial
          ? event.budget.offset !== event.before.offset
          : JSON.stringify(event.budget) !== JSON.stringify(event.before)
      )
        result.effects.push({ type: "persist" });
      if (event.budget.stopped) result.effects.push({ type: "stop" });
      break;
    case "unavailable":
      if (budget) {
        budget.stopped = true;
        result.effects.push({ type: "persist" }, { type: "stop" });
      }
      break;
    case "report":
      if (event.enabled && budget?.stopped === true && !state.stopNotified) {
        state.stopNotified = true;
        result.effects.push({
          type: "report",
          budget,
          reasons: Array.from(
            new Set([
              ...event.reasons,
              ...state.pendingDenials.map((denial) => denial.reason).filter(Boolean),
            ]),
          ) as string[],
        });
      }
      break;
    case "tool-result": {
      if (!budget) break;
      const hostDenials = state.pendingDenials;
      state.pendingDenials = [];
      if (
        event.localReason &&
        !budget.stopped &&
        hostDenials.length === 0 &&
        !state.endedToolCalls.includes(event.toolCallId)
      ) {
        applyDecision(budget, { id: `local:${event.toolCallId}`, decision: "deny" });
        state.endedToolCalls = [...state.endedToolCalls, event.toolCallId];
        result.effects.push({ type: "persist" });
      }
      if (hostDenials.length) result.effects.push({ type: "host-denials", denials: hostDenials });
      if (budget.stopped) result.effects.push({ type: "escalation" });
      break;
    }
    case "tool-end":
      if (
        !budget ||
        budget.stopped ||
        event.durationMs !== undefined ||
        !event.isError ||
        state.endedToolCalls.includes(event.toolCallId) ||
        !event.localReason
      )
        break;
      applyDecision(budget, { id: `local:${event.toolCallId}`, decision: "deny" });
      state.endedToolCalls = [...state.endedToolCalls, event.toolCallId];
      result.effects.push({ type: "persist" });
      if (budget.stopped) result.effects.push({ type: "stop" });
      break;
  }
  return result;
}
