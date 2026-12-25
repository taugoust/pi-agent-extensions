import type { QuietStateReceipt, QuietStateReceiptState, QuietUpdate } from "./quiet-state.js";
import {
  step as controlStep,
  type State as ControlState,
  type Event as ControlEvent,
  type Result as ControlResult,
} from "./quiet-state-control-machine.js";

import {
  step as dispatchStep,
  isEvent as isDispatchEvent,
  type State as DispatchState,
  type Event as DispatchEvent,
  type Result as DispatchResult,
} from "./quiet-state-dispatch-machine.js";

import {
  step as policyStep,
  isEvent as isPolicyEvent,
  type State as PolicyState,
  type Event as PolicyEvent,
  type Result as PolicyResult,
} from "./quiet-state-policy-machine.js";

import {
  step as ackStep,
  type State as AckState,
  type Event as AckEvent,
  type Result as AckResult,
} from "./quiet-state-ack-machine.js";
import { MAX_QUIET_STATE_WAKE_BYTES } from "./notification-limits.js";

export type Event = ReceiptEvent | ControlEvent | DispatchEvent | PolicyEvent | AckEvent;
export type MachineState = State & ControlState & DispatchState & PolicyState & AckState;
export type ResultFor<E extends Event> = E extends ControlEvent
  ? ControlResult
  : E extends DispatchEvent
    ? DispatchResult
    : E extends PolicyEvent
      ? PolicyResult
      : E extends AckEvent
        ? AckResult
        : Result;

/** All policy enters here. Extra hub fields are retained, never copied into global ownership. */
export function step<E extends Event>(previous: State, event: E): ResultFor<E> {
  const controls = [
    "update-valid",
    "update-classification",
    "pending-revision",
    "hub-state",
    "notification-service",
    "notification-validation",
    "notification-identity",
    "update-budget",
    "enqueue-route",
    "control-resolved",
    "notification-receipt",
    "consume-target",
    "completion-consume-plan",
    "notification-plan",
    "notification-written",
    "notification-previous",
    "hub-policy",
    "environment-policy",
    "runtime-start",
    "message-observed",
    "command",
    "ui-observed",
    "compaction-observed",
    "restore-reset",
    "restore-prune",
    "offer-count",
    "receipt-write-check",
    "receipt-write-failed",
    "restore-control",
    "restore-pacing",
    "retain-wake",
    "guidance-targets",
    "retry-guidance-target",
    "set-enabled",
    "control-resolution-targets",
    "routine-written",
    "guidance-dismissed",
    "callback-registration",
    "receipt-callback",
  ];
  const result = controls.includes(event.type)
    ? controlStep(previous as ControlState, event as ControlEvent)
    : isDispatchEvent(event)
      ? dispatchStep(previous as DispatchState, event)
      : isPolicyEvent(event)
        ? policyStep(previous as PolicyState, event)
        : event.type.startsWith("ack-")
          ? ackStep(previous as AckState, event as AckEvent)
          : receiptStep(previous, event as ReceiptEvent);
  return { ...result, state: { ...previous, ...result.state } } as ResultFor<E>;
}

/** Identities, hashes, sizes and timestamps are observations supplied by the shell. */
export type Item = {
  key: string;
  revision: string;
  bytes: number;
  data: QuietUpdate;
  queuedAt: number;
};
export type State = {
  pending: Map<string, Item>;
  receipts: Map<string, QuietStateReceipt>;
  activityRetries?: Map<string, Item>;
  unsent?: Map<string, Item>;
};
export type Effect = {
  type: "write";
  item: Item;
  state: QuietStateReceiptState;
};
export type HistoryEntry =
  | { type: "receipt"; receipt: QuietStateReceipt }
  | { type: "message"; items: Item[]; at?: number };
export type ReceiptEvent =
  | { type: "restore-history"; entries: HistoryEntry[] }
  | { type: "offer"; item: Item; disabled: boolean; oversized: boolean; resolved: boolean }
  | { type: "receipt-observed"; receipt: QuietStateReceipt }
  | { type: "offer-written"; item: Item; wake: boolean; success: boolean }
  | { type: "activity"; item: Item }
  | { type: "activity-written"; item: Item; success: boolean }
  | { type: "supersede" }
  | { type: "consume-written"; item: Item; success: boolean; supersede: boolean }
  | { type: "delivery-observed"; item: Item }
  | { type: "requeue-written"; item: Item; success: boolean }
  | { type: "restore-begin"; reason: "reload" | "restart" | "branch-move" }
  | { type: "restore-open"; item: Item; receipt: QuietStateReceipt; restarting: boolean }
  | { type: "collect-wakes" }
  | { type: "settle-delay"; items: Item[]; pollMs: number; now: number }
  | { type: "fit-batch"; items: Item[]; batchBytes: number[] }
  | {
      type: "guidance-batch";
      admission: boolean;
      after?: string;
      prefixBytes: { structured: number; legacy: number };
    };
export type Result = {
  state: State;
  effects: Effect[];
  decision?: "duplicate" | "disabled" | "oversized" | "full" | "write" | "recorded";
  rejected?: "disabled" | "oversized" | "full" | "write-failed";
  items?: Item[];
  waitMs?: number;
};

export function isCompletion(data: QuietUpdate): boolean {
  return (data.kind === "subagent" || data.kind === "job") && data.completion === true;
}
export function completionIdentity(data: QuietUpdate): string {
  return data.child_id ?? JSON.stringify([data.kind, data.job_id ?? data.id, data.id]);
}
export function hasSequence(data: QuietUpdate): boolean {
  return Number.isSafeInteger(data.through_sequence) && data.through_sequence! >= 0;
}
/** A worker note that wakes the parent without asking it for guidance. The parent sets
 * wake_parent on a worker's turn-end report, and a worker may set it on a mid-turn note. */
export function isWakeNotice(data: QuietUpdate): boolean {
  return (
    data.kind === "notification" && data.wake_parent === true && data.requires_guidance !== true
  );
}
export function isIdleWake(data: QuietUpdate): boolean {
  return (
    isCompletion(data) ||
    (data.kind === "watch" && data.requires_guidance !== true && hasSequence(data)) ||
    isWakeNotice(data)
  );
}
export function alreadyHandled(state: State, key: string, rev: string): boolean {
  const receipt = state.receipts.get(key);
  return (
    !!receipt &&
    (key.startsWith("guidance:") || receipt.revision === rev) &&
    (receipt.state === "recorded" || receipt.state === "delivered" || receipt.state === "consumed")
  );
}
export function activityAlreadyRecorded(state: State, key: string, item: Item): boolean {
  const prior = state.receipts.get(key);
  return (
    prior?.update.activity === true &&
    hasSequence(prior.update) &&
    prior.update.through_sequence! >= item.data.through_sequence!
  );
}
/** Activity only needs a durable receipt while it makes an open worker notice stale.
 * Otherwise only the latest sequence per worker matters, and memory is enough. */
export function activityInvalidatesOpenCompletion(state: State, item: Item): boolean {
  const identity = completionIdentity(item.data),
    sequence = item.data.through_sequence!;
  const stale = (data: QuietUpdate) =>
    completionIdentity(data) === identity && hasSequence(data) && data.through_sequence! < sequence;
  for (const open of [...state.pending.values(), ...(state.unsent?.values() ?? [])])
    if (stale(open.data)) return true;
  for (const receipt of state.receipts.values())
    if ((receipt.state === "queued" || receipt.state === "dispatching") && stale(receipt.update))
      return true;
  return false;
}
export function hasActivityRetry(state: State, identity: string): boolean {
  return [...(state.activityRetries?.values() ?? [])].some(
    (retry) => completionIdentity(retry.data) === identity,
  );
}
export function completionSuperseded(state: State, data: QuietUpdate): boolean {
  if (!hasSequence(data)) return false;
  const identity = completionIdentity(data),
    sequence = data.through_sequence!;
  if (
    [...(state.activityRetries?.values() ?? [])].some(
      (item) =>
        completionIdentity(item.data) === identity && item.data.through_sequence! > sequence,
    )
  )
    return true;
  return [...state.receipts.values()].some((receipt) => {
    const update = receipt.update;
    if (completionIdentity(update) !== identity || !hasSequence(update)) return false;
    return (
      (update.activity === true &&
        receipt.state === "recorded" &&
        update.through_sequence! > sequence) ||
      ((receipt.state === "consumed" || receipt.state === "delivered") &&
        (update.through_sequence! > sequence ||
          (update.through_sequence === sequence && update.state === data.state)))
    );
  });
}
export function isControlRequest(data: QuietUpdate): boolean {
  return (
    data.kind === "notification" &&
    data.requires_guidance === true &&
    !!data.child_id &&
    /^subagent-child-[0-9a-f]{24}$/.test(data.child_id) &&
    data.admission_control?.kind === "idle-decision" &&
    /^idle:[0-9a-f]{32}$/.test(data.admission_control.request_id) &&
    /^[0-9a-f]{32}$/.test(data.admission_control.worker_epoch)
  );
}
function duplicate(state: State, item: Item): boolean {
  const data = item.data;
  if (completionSuperseded(state, data) || alreadyHandled(state, item.key, item.revision))
    return true;
  if (
    isCompletion(data) &&
    ["recorded", "delivered", "consumed"].includes(state.receipts.get(item.key)?.state ?? "")
  )
    return true;
  return data.guidance
    ? state.pending.has(item.key)
    : state.pending.get(item.key)?.revision === item.revision;
}

/** Pure receipt and queue transitions. The caller executes writes and reports their outcomes.
 * A successful send is deliberately not a delivery observation. Only journal evidence is.
 */
function receiptStep(previous: State, event: ReceiptEvent): Result {
  const state: State = {
    pending: [
      "offer",
      "offer-written",
      "activity-written",
      "supersede",
      "consume-written",
      "delivery-observed",
      "restore-begin",
      "restore-open",
      "collect-wakes",
    ].includes(event.type)
      ? new Map(previous.pending)
      : previous.pending,
    receipts: ["receipt-observed", "restore-begin", "restore-history"].includes(event.type)
      ? new Map(previous.receipts)
      : previous.receipts,
    activityRetries:
      ["activity", "activity-written"].includes(event.type) && previous.activityRetries
        ? new Map(previous.activityRetries)
        : previous.activityRetries,
    unsent:
      event.type === "requeue-written" && previous.unsent
        ? new Map(previous.unsent)
        : previous.unsent,
  };
  const result: Result = { state, effects: [] };
  switch (event.type) {
    case "offer": {
      const { item } = event;
      if (event.resolved) return { ...result, decision: "duplicate" };
      if (event.disabled) return { ...result, decision: "disabled", rejected: "disabled" };
      if (event.oversized) return { ...result, decision: "oversized", rejected: "oversized" };
      if (duplicate(state, item)) return { ...result, decision: "duplicate" };
      if (state.pending.size >= 512 && !state.pending.has(item.key))
        return { ...result, decision: "full", rejected: "full" };
      const wake = item.data.requires_guidance === true || isIdleWake(item.data);
      if (!wake) state.pending.delete(item.key);
      result.effects.push({ type: "write", item, state: wake ? "queued" : "recorded" });
      result.decision = "write";
      return result;
    }
    case "receipt-observed":
      state.receipts.set(event.receipt.key, event.receipt);
      return result;
    case "restore-history":
      for (const entry of event.entries) {
        if (entry.type === "receipt") {
          const receipt = entry.receipt;
          state.receipts.set(receipt.key, receipt);
          continue;
        }
        for (const item of entry.items) {
          const prior = state.receipts.get(item.key);
          const priorStillOpen =
            !!prior &&
            ["queued", "dispatching"].includes(prior.state) &&
            prior.revision === item.revision;
          if (prior && !priorStillOpen) continue;
          state.receipts.set(item.key, {
            v: 1,
            key: item.key,
            revision: item.revision,
            state: "delivered",
            at: entry.at ?? prior?.at ?? 0,
            update: item.data,
          });
        }
      }
      return result;
    case "offer-written":
      if (!event.success) return { ...result, rejected: "write-failed" };
      if (event.wake) state.pending.set(event.item.key, event.item);
      return result;
    case "activity": {
      let item = event.item;
      const retries = (state.activityRetries ??= new Map());
      const retry = retries.get(item.key);
      if (retry && retry.data.through_sequence! > item.data.through_sequence!) item = retry;
      if (activityAlreadyRecorded(state, item.key, item)) {
        retries.delete(item.key);
        return { ...result, decision: "recorded" };
      }
      retries.set(item.key, item);
      result.effects.push({ type: "write", item, state: "recorded" });
      return result;
    }
    case "activity-written":
      if (event.success) state.activityRetries?.delete(event.item.key);
      for (const [key, item] of state.pending)
        if (completionSuperseded(state, item.data)) state.pending.delete(key);
      return result;
    case "supersede":
      for (const [key, item] of state.pending)
        if (completionSuperseded(state, item.data)) state.pending.delete(key);
      return result;
    case "consume-written":
      if (event.success === false) return { ...result, rejected: "write-failed" };
      for (const [key, item] of state.pending)
        if (key === event.item.key || (event.supersede && completionSuperseded(state, item.data)))
          state.pending.delete(key);
      return result;
    case "delivery-observed":
      state.pending.delete(event.item.key);
      return result;
    case "requeue-written":
      if (event.success) state.unsent?.delete(event.item.key);
      else (state.unsent ??= new Map()).set(event.item.key, event.item);
      return result;
    case "restore-begin":
      state.receipts.clear();
      state.pending.clear();
      return result;
    case "restore-open": {
      const { receipt, item } = event;
      if (event.restarting && receipt.state === "dispatching" && isIdleWake(receipt.update))
        result.effects.push({ type: "write", item, state: "queued" });
      const open = receipt.state === "queued" || receipt.state === "dispatching";
      const wakesModel = receipt.update.requires_guidance === true || isIdleWake(receipt.update);
      if (open && wakesModel) state.pending.set(receipt.key, item);
      return result;
    }
    case "collect-wakes": {
      const latest = new Map<string, Item>();
      for (const [key, item] of state.pending) {
        if (!isIdleWake(item.data) || state.receipts.get(key)?.state === "dispatching") continue;
        if (completionSuperseded(state, item.data)) {
          state.pending.delete(key);
          continue;
        }
        const identity = completionIdentity(item.data);
        if (hasActivityRetry(state, identity)) continue;
        const prior = latest.get(identity);
        const newer =
          !prior ||
          (hasSequence(prior.data) && hasSequence(item.data)
            ? prior.data.through_sequence! <= item.data.through_sequence!
            : prior.queuedAt <= item.queuedAt);
        if (newer) latest.set(identity, item);
      }
      return { ...result, items: [...latest.values()] };
    }
    case "settle-delay": {
      if (!event.items.length) return { ...result, waitMs: 0 };
      const newest = Math.max(...event.items.map((item) => item.queuedAt));
      const oldest = Math.min(...event.items.map((item) => item.queuedAt));
      return {
        ...result,
        waitMs: Math.max(
          0,
          Math.min(newest + 3 * event.pollMs - event.now, oldest + 15 * event.pollMs - event.now),
        ),
      };
    }
    case "guidance-batch": {
      const controls = [...state.pending.values()].some((item) => isControlRequest(item.data));
      const candidates = [...state.pending.values()]
        .filter(
          (item) =>
            item.data.requires_guidance &&
            !isCompletion(item.data) &&
            state.receipts.get(item.key)?.state !== "dispatching" &&
            (controls ? isControlRequest(item.data) : !event.admission),
        )
        .sort((a, b) => a.queuedAt - b.queuedAt);
      const groups = new Map<string, Item[]>();
      for (const item of candidates) {
        const group = item.data.guidance?.childId ?? item.data.child_id ?? item.data.id;
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group)!.push(item);
      }
      const keys = [...groups.keys()];
      const after = event.after ? keys.indexOf(event.after) : -1;
      if (after >= 0) keys.push(...keys.splice(0, after + 1));
      const ordered: Item[] = [];
      while (ordered.length < candidates.length)
        for (const key of keys) {
          const group = groups.get(key)!;
          if (group.length) ordered.push(group.shift()!);
        }
      const items: Item[] = [];
      for (const item of ordered) {
        if (items.length >= 16) break;
        const next = [...items, item];
        const prefix = next.some((i) => i.data.guidance)
          ? event.prefixBytes.structured
          : event.prefixBytes.legacy;
        const arrayBytes = 2 + next.reduce((sum, i) => sum + i.bytes, 0) + next.length - 1;
        if (prefix + 2 * arrayBytes + 12 > MAX_QUIET_STATE_WAKE_BYTES) {
          if (items.length) continue;
          // Too large even alone. It goes out by itself and the wake text shortens it.
          items.push(item);
          break;
        }
        items.push(item);
      }
      return { ...result, items };
    }
    case "fit-batch": {
      const items: Item[] = [];
      for (const [index, item] of event.items.entries()) {
        // The first wake always goes. Its size was bounded when it was offered.
        if (
          items.length >= 16 ||
          (items.length && event.batchBytes[index] > MAX_QUIET_STATE_WAKE_BYTES)
        )
          break;
        items.push(item);
      }
      return { ...result, items };
    }
  }
}
