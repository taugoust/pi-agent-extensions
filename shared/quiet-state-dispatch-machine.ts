import type { State as ReceiptState, Item } from "./quiet-state-machine.js";
import type { QuietUpdate } from "./quiet-state.js";
import {
  completionIdentity,
  completionSuperseded,
  hasSequence,
  isCompletion,
  isControlRequest,
  isIdleWake,
} from "./quiet-state-machine.js";

/** The receipt maps needed to make dispatch decisions. The caller may pass a full Hub. */
export type State = ReceiptState & {
  lastGuidanceAt?: number;
  lastGuidanceChild?: string;
  retryAt?: number;
  dispatching?: boolean;
  claimingCompletions?: boolean;
  stats?: { guidanceBytes: number; schedulingAttempts: number; [key: string]: number };
};

type Gate = {
  ui: boolean;
  compacting: boolean;
  pi: boolean;
  context: boolean;
  disabled: boolean;
  held: boolean;
  admission: boolean;
};

export type Event =
  | { type: "revoke-consumed-wake"; wakeAdmission: boolean; wakeItems?: Map<string, string> }
  | { type: "admission-start"; wakeAdmission: boolean; context: boolean }
  | { type: "admission-failed" }
  | { type: "guidance-scheduling-attempt" }
  | {
      type: "dispatch-start";
      kind: "guidance" | "completion";
      at: number;
      child?: string;
      bytes: number;
    }
  | { type: "dispatch-state"; dispatching: boolean }
  | { type: "dispatch-mode"; idle: boolean }
  | { type: "dispatch-tail"; kind: "guidance" | "completion"; items: Item[]; delayMs: number }
  | { type: "admission-consume-written"; item: Item; success: boolean }
  | { type: "claiming-completions"; claiming: boolean; writerCurrent: boolean }
  | { type: "poll-delay"; delayMs: number }
  | { type: "schedule-reconcile"; dispatching: boolean; retryAt: number; now: number }
  | { type: "completion-writer-current"; writerCurrent: boolean }
  | { type: "claim-source"; item: Item; available: boolean }
  | { type: "claim-consume-written"; item: Item; success: boolean }
  | {
      type: "guidance-predicate";
      query: "needs-guidance" | "pending" | "controls";
      item?: Item;
    }
  | { type: "trusted-updates"; items: Item[] }
  | {
      type: "admission-finish";
      items: Item[];
      aborted: boolean;
      writerCurrent: boolean;
      context: boolean;
      sameSession: boolean;
      decision: "continue" | "cancel";
    }
  | {
      type: "guidance-timer-blocked";
      gate: Gate & { timer: boolean; dispatching: boolean; guidanceDisabled: boolean };
      controls: boolean;
      guidancePending: boolean;
      retryAt: number;
    }
  | {
      type: "guidance-wait";
      controls: boolean;
      delayMs: number;
      lastGuidanceAt: number;
      now: number;
      minIntervalMs: number;
      retryAt: number;
    }
  | { type: "busy-for-guidance"; idle: boolean; pendingMessages: boolean; controls: boolean }
  | {
      type: "guidance-send-blocked";
      gate: Gate;
      items: Item[];
      idle: boolean;
      pendingMessages: boolean;
    }
  | {
      type: "guidance-run-start";
      gate: Gate;
      controls: boolean;
      retryAt: number;
      now: number;
      delayMs: number;
    }
  | {
      type: "guidance-run-after-reconcile";
      busy: boolean;
      pending: boolean;
      retryAt: number;
    }
  | {
      type: "guidance-run-after-admission";
      admitted: boolean;
      blocked: boolean;
      items: Item[];
      brokerReady: boolean;
      retryWaitMs: number;
      normalWaitMs: number;
    }
  | {
      type: "completion-timer-blocked";
      gate: Gate & { timer: boolean; claiming: boolean };
    }
  | {
      type: "completion-send-blocked";
      gate: Gate;
      pendingMessages: boolean;
      idle: boolean;
      retryAt: number;
      now: number;
    }
  | {
      type: "completion-run-start";
      gate: Gate;
      claiming: boolean;
      idle: boolean;
      pendingMessages: boolean;
    }
  | { type: "completion-run-after-settle"; waitMs: number; count: number }
  | { type: "completion-filter"; items: Item[] }
  | { type: "completion-batch-work"; items: Item[] }
  | { type: "completion-superseded-items"; latest: Item[] }
  | { type: "completion-admission-gate"; admitted: boolean; claiming: boolean }
  | { type: "completion-run-after-admission"; items: Item[]; sendBlocked: boolean }
  | { type: "completion-run-after-claim"; items: Item[]; blocked: boolean }
  | { type: "schedule-guidance"; blocked: boolean; delayMs: number; waitMs: number }
  | { type: "schedule-completions"; blocked: boolean; delayMs: number }
  | {
      type: "claim-completion";
      item: Item;
      decision?: "send" | "retry later" | "already delivered";
      writerCurrent: boolean;
    };

type FlatResult = State & {
  decision?:
    | "abort"
    | "allow"
    | "stale"
    | "consume"
    | "blocked"
    | "ready"
    | "wait"
    | "idle"
    | "attempt"
    | "stop"
    | "retry"
    | "dispatch"
    | "no-op"
    | "claim"
    | "skip"
    | "call"
    | "check";
  effects?: DispatchEffect[];
  deliverAs?: "followUp" | "steer";
  startAckTimer?: boolean;
  scheduleKind?: "guidance" | "completion";
  scheduleDelayMs?: number;
  abortAdmission?: boolean;
  consumeItems?: Item[];
  item?: Item;
  waitMs?: number;
  predicate?: boolean;
};

export type DispatchEffect = { type: "retire-callback"; key: string };
export type Result = {
  state: State;
  effects: DispatchEffect[];
  decision?: FlatResult["decision"];
  abortAdmission?: boolean;
  consumeItems?: Item[];
  item?: Item;
  waitMs?: number;
  predicate?: boolean;
  items?: Item[];
  deliverAs?: "followUp" | "steer";
  startAckTimer?: boolean;
  scheduleKind?: "guidance" | "completion";
  scheduleDelayMs?: number;
};

const result = (state: State, decision: FlatResult["decision"]): FlatResult => ({
  ...state,
  decision,
});

/** Pure timer, admission and completion-claim decisions. All observed facts arrive in events. */
function reduce(previous: State, event: Event): FlatResult {
  const state = previous;
  switch (event.type) {
    case "poll-delay":
      return { ...state, decision: "wait", waitMs: Math.max(event.delayMs, 1000) };
    case "schedule-reconcile":
      return { ...state, predicate: !event.dispatching && event.now >= event.retryAt };
    case "completion-writer-current":
      return result(state, event.writerCurrent ? "allow" : "stale");
    case "claim-source": {
      const completion = event.item.data.kind === "job" && event.item.data.completion === true;
      if (!completion) return { ...state, decision: "claim", item: event.item };
      return result(state, event.available ? "call" : "skip");
    }
    case "claim-consume-written": {
      if (!event.success) return { ...state, effects: [] };
      const pending = new Map(state.pending);
      pending.delete(event.item.key);
      return {
        ...state,
        pending,
        effects: [{ type: "retire-callback", key: event.item.key }],
      };
    }
    case "guidance-predicate": {
      const predicate =
        event.query === "needs-guidance"
          ? !!event.item && needsGuidance(event.item.data)
          : event.query === "pending"
            ? guidancePending(state)
            : controlPending(state);
      return { ...state, predicate };
    }
    case "trusted-updates":
      return {
        ...state,
        predicate:
          event.items.length > 0 && event.items.every((item) => trustedAutonomousUpdate(item.data)),
      };
    case "guidance-scheduling-attempt":
      return {
        ...state,
        stats: {
          ...state.stats,
          guidanceBytes: state.stats?.guidanceBytes ?? 0,
          schedulingAttempts: (state.stats?.schedulingAttempts ?? 0) + 1,
        },
      };
    case "dispatch-start":
      return {
        ...state,
        ...(event.kind === "guidance"
          ? {
              lastGuidanceAt: event.at,
              lastGuidanceChild: event.child,
              stats: {
                ...state.stats,
                guidanceBytes: (state.stats?.guidanceBytes ?? 0) + event.bytes,
                schedulingAttempts: state.stats?.schedulingAttempts ?? 0,
              },
            }
          : {}),
      };
    case "dispatch-state":
      return { ...state, dispatching: event.dispatching };
    case "dispatch-mode":
      return { ...state, deliverAs: event.idle ? "followUp" : "steer" };
    case "dispatch-tail":
      return {
        ...state,
        startAckTimer: event.items.some(
          (item) => state.receipts.get(item.key)?.state === "dispatching",
        ),
        scheduleKind: event.kind,
        scheduleDelayMs:
          event.kind === "completion" ? Math.max(event.delayMs, 1000) : event.delayMs,
      };
    case "admission-consume-written": {
      if (!event.success) return { ...state };
      const pending = new Map(state.pending);
      pending.delete(event.item.key);
      return { ...state, pending };
    }
    case "claiming-completions":
      return {
        ...state,
        claimingCompletions: event.claiming
          ? true
          : event.writerCurrent
            ? false
            : state.claimingCompletions,
      };
    case "revoke-consumed-wake": {
      const remainsPending = [...(event.wakeItems?.entries() ?? [])].some(
        ([key, revision]) => state.pending.get(key)?.revision === revision,
      );
      const abortAdmission = event.wakeAdmission && !!event.wakeItems && !remainsPending;
      return {
        ...state,
        decision: abortAdmission ? "abort" : "no-op",
        abortAdmission,
      };
    }
    case "admission-start":
      return result(state, event.wakeAdmission || !event.context ? "blocked" : "allow");
    case "admission-failed":
      return result(state, "retry");
    case "admission-finish": {
      if (event.aborted || !event.writerCurrent || !event.context || !event.sameSession)
        return result(state, "stale");
      if (event.decision === "continue") return result(state, "allow");
      const allTrusted =
        event.items.length > 0 && event.items.every((item) => trustedAutonomousUpdate(item.data));
      const consumeItems = allTrusted
        ? []
        : event.items.filter((item) => state.pending.get(item.key)?.revision === item.revision);
      return { ...state, decision: consumeItems.length ? "consume" : "no-op", consumeItems };
    }
    case "guidance-timer-blocked": {
      const { gate } = event;
      const blocked =
        gate.timer ||
        gate.dispatching ||
        gate.compacting ||
        !gate.pi ||
        !gate.context ||
        gate.disabled;
      const heldByPolicy =
        !event.controls && (gate.ui || gate.guidanceDisabled || gate.admission || gate.held);
      return result(
        state,
        blocked || heldByPolicy || (!event.guidancePending && !event.retryAt) ? "blocked" : "ready",
      );
    }
    case "guidance-wait": {
      const paced = event.controls
        ? event.delayMs
        : Math.max(event.delayMs, event.minIntervalMs - (event.now - event.lastGuidanceAt), 0);
      return { ...state, decision: "wait", waitMs: Math.max(paced, event.retryAt - event.now) };
    }
    case "busy-for-guidance":
      // Steering is queued until the next turn boundary. Existing queued messages may
      // absorb this notice, so neither busy nor pending-message state should starve it.
      return result(state, "allow");
    case "guidance-send-blocked": {
      const { gate } = event;
      const blocked =
        !gate.pi ||
        !gate.context ||
        gate.compacting ||
        gate.disabled ||
        (!event.items.every((item) => isControlRequest(item.data)) && (gate.held || gate.ui));
      return result(state, blocked ? "blocked" : "allow");
    }
    case "guidance-run-start": {
      const { gate } = event;
      if (
        !gate.pi ||
        !gate.context ||
        (gate.ui && !event.controls) ||
        gate.compacting ||
        gate.disabled
      )
        return result(state, "stop");
      if (gate.held && !event.controls) return result(state, "stop");
      if (event.retryAt && event.now < event.retryAt)
        return {
          ...state,
          decision: "retry",
          waitMs: Math.max(event.delayMs, event.retryAt - event.now),
        };
      return event.retryAt ? { ...state, retryAt: 0, decision: "ready" } : result(state, "ready");
    }
    case "guidance-run-after-reconcile":
      return result(
        state,
        event.busy ? "wait" : event.pending ? "attempt" : event.retryAt ? "retry" : "idle",
      );
    case "guidance-run-after-admission": {
      const items = event.items.filter(
        (item) =>
          state.pending.get(item.key)?.revision === item.revision &&
          (!isBrokerGuidance(item.data) || event.brokerReady),
      );
      if (!event.admitted) return { ...state, decision: "retry", waitMs: event.retryWaitMs };
      if (event.blocked || !items.length)
        return { ...state, decision: "retry", waitMs: event.normalWaitMs, items };
      return { ...state, decision: "dispatch", items };
    }
    case "completion-timer-blocked": {
      const { gate } = event;
      return result(
        state,
        gate.timer ||
          gate.claiming ||
          gate.held ||
          gate.admission ||
          gate.ui ||
          gate.compacting ||
          !gate.pi ||
          !gate.context ||
          gate.disabled
          ? "blocked"
          : "ready",
      );
    }
    case "completion-send-blocked": {
      const { gate } = event;
      return result(
        state,
        gate.held ||
          !gate.pi ||
          !gate.context ||
          gate.ui ||
          gate.compacting ||
          gate.disabled ||
          event.pendingMessages ||
          event.now < event.retryAt ||
          !event.idle
          ? "blocked"
          : "allow",
      );
    }
    case "completion-run-start": {
      const { gate } = event;
      if (
        event.claiming ||
        gate.ui ||
        gate.compacting ||
        !gate.pi ||
        !gate.context ||
        gate.disabled
      )
        return result(state, "stop");
      return event.pendingMessages || !event.idle ? result(state, "wait") : result(state, "ready");
    }
    case "completion-run-after-settle":
      return result(state, event.waitMs > 0 ? "wait" : event.count ? "attempt" : "idle");
    case "completion-superseded-items": {
      const latest = new Map(event.latest.map((item) => [completionIdentity(item.data), item]));
      const items = [...state.pending.values()].filter((item) => {
        if (!isIdleWake(item.data)) return false;
        const current = latest.get(completionIdentity(item.data));
        return !!current && current.revision !== item.revision;
      });
      return { ...state, items };
    }
    case "completion-batch-work":
      return result(state, event.items.length ? "attempt" : "idle");
    case "completion-admission-gate":
      return result(state, !event.admitted || event.claiming ? "retry" : "check");
    case "completion-filter": {
      const items = event.items.filter(
        (item) =>
          state.pending.get(item.key)?.revision === item.revision &&
          !completionSuperseded(state, item.data),
      );
      return { ...state, decision: items.length ? "attempt" : "retry", items };
    }
    case "completion-run-after-admission": {
      const items = event.items.filter(
        (item) =>
          state.pending.get(item.key)?.revision === item.revision &&
          !completionSuperseded(state, item.data),
      );
      return {
        ...state,
        decision: event.sendBlocked || !items.length ? "retry" : "claim",
        items,
      };
    }
    case "completion-run-after-claim": {
      const items = event.items.filter(
        (item) =>
          state.pending.get(item.key)?.revision === item.revision &&
          !completionSuperseded(state, item.data),
      );
      return { ...state, decision: !items.length || event.blocked ? "retry" : "dispatch", items };
    }
    case "schedule-guidance":
      return event.blocked
        ? result(state, "blocked")
        : { ...state, decision: "ready", waitMs: event.waitMs ?? event.delayMs };
    case "schedule-completions":
      return result(
        state,
        event.blocked || ![...state.pending.values()].some((item) => isIdleWake(item.data))
          ? "blocked"
          : "ready",
      );
    case "claim-completion": {
      const item = event.item;
      if (item.data.kind !== "job" || item.data.completion !== true)
        return { ...state, decision: "claim", item };
      if (!event.writerCurrent) return result(state, "stale");
      if (state.pending.get(item.key)?.revision !== item.revision) return result(state, "skip");
      if (event.decision === "send") return { ...state, decision: "claim", item };
      if (event.decision === "already delivered") return { ...state, decision: "consume", item };
      return result(state, "skip");
    }
  }
}

/** Put decision outputs beside a state snapshot for the root transition adapter. */
export function step(previous: State, event: Event): Result {
  const flat = reduce(previous, event);
  const state: State = {
    pending: flat.pending,
    receipts: flat.receipts,
    ...(flat.activityRetries ? { activityRetries: flat.activityRetries } : {}),
    ...(flat.unsent ? { unsent: flat.unsent } : {}),
    ...(flat.lastGuidanceAt !== undefined ? { lastGuidanceAt: flat.lastGuidanceAt } : {}),
    ...(flat.lastGuidanceChild !== undefined ? { lastGuidanceChild: flat.lastGuidanceChild } : {}),
    ...(flat.retryAt !== undefined ? { retryAt: flat.retryAt } : {}),
    ...(flat.dispatching !== undefined ? { dispatching: flat.dispatching } : {}),
    ...(flat.claimingCompletions !== undefined
      ? { claimingCompletions: flat.claimingCompletions }
      : {}),
    ...(flat.stats ? { stats: flat.stats } : {}),
  };
  const {
    pending: _pending,
    receipts: _receipts,
    activityRetries: _activityRetries,
    unsent: _unsent,
    lastGuidanceAt: _lastGuidanceAt,
    lastGuidanceChild: _lastGuidanceChild,
    retryAt: _retryAt,
    dispatching: _dispatching,
    claimingCompletions: _claimingCompletions,
    stats: _stats,
    ...outputs
  } = flat;
  return { ...outputs, state, effects: flat.effects ?? [] };
}

/** Keep helper predicates alongside the event machine for callers preparing observations. */
function needsGuidance(data: QuietUpdate): boolean {
  return data.requires_guidance === true && !isCompletion(data);
}
function guidancePending(state: State): boolean {
  return [...state.pending.values()].some((item) => needsGuidance(item.data));
}
function isBrokerGuidance(data: QuietUpdate): boolean {
  return !!data.guidance || (data.kind === "notification" && data.id.startsWith("guidance:"));
}
function controlPending(state: State): boolean {
  return [...state.pending.values()].some((item) => isControlRequest(item.data));
}
function trustedAutonomousUpdate(data: QuietUpdate): boolean {
  if (isCompletion(data) || isControlRequest(data)) return true;
  if (data.kind === "notification" && data.wake_parent === true && data.requires_guidance !== true)
    return !!data.child_id && /^subagent-child-[0-9a-f]{24}$/.test(data.child_id);
  if (data.kind === "watch" && data.requires_guidance !== true && hasSequence(data))
    return /^watch-[0-9a-f]{24}$/.test(data.id);
  if (data.requires_guidance !== true) return false;
  const validChild =
    typeof data.child_id === "string" && /^subagent-child-[0-9a-f]{24}$/.test(data.child_id);
  const validJob = /^(?:job|subagent-job)-[0-9a-f]{24}$/.test(String(data.job_id ?? data.id));
  if (data.kind === "subagent") return validChild && validJob;
  if (data.kind === "job") return validJob;
  return data.kind === "notification" && validChild;
}
const EVENT_TYPES = [
  "guidance-scheduling-attempt",
  "dispatch-start",
  "dispatch-state",
  "dispatch-mode",
  "dispatch-tail",
  "admission-consume-written",
  "claiming-completions",
  "poll-delay",
  "schedule-reconcile",
  "completion-writer-current",
  "claim-source",
  "claim-consume-written",
  "guidance-predicate",
  "trusted-updates",
  "revoke-consumed-wake",
  "admission-start",
  "admission-failed",
  "admission-finish",
  "guidance-timer-blocked",
  "guidance-wait",
  "busy-for-guidance",
  "guidance-send-blocked",
  "guidance-run-start",
  "guidance-run-after-reconcile",
  "guidance-run-after-admission",
  "completion-timer-blocked",
  "completion-send-blocked",
  "completion-run-start",
  "completion-run-after-settle",
  "completion-run-after-admission",
  "completion-run-after-claim",
  "schedule-guidance",
  "schedule-completions",
  "completion-filter",
  "completion-batch-work",
  "completion-superseded-items",
  "completion-admission-gate",
  "claim-completion",
] as const;
export function isEvent(event: { type: string }): event is Event {
  return EVENT_TYPES.includes(event.type as (typeof EVENT_TYPES)[number]);
}

export { completionSuperseded, isControlRequest, isIdleWake };
