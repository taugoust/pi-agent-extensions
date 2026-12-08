import type { QuietStateReceipt } from "./quiet-state.js";
import type { Item } from "./quiet-state-machine.js";

/** The acknowledgement machine owns only these durable delivery maps from the Hub. */
export type State = {
  pending: Map<string, Item>;
  receipts: Map<string, QuietStateReceipt>;
  unsent?: Map<string, Item>;
  activityRetries?: Map<string, Item>;
  stats?: { guidanceDelivered: number };
};

export type Event =
  | { type: "ack-producer-acknowledged"; key: string; callbackKeys: string[] }
  | { type: "ack-requeue-written"; item: Item; success: boolean }
  | { type: "ack-retry-activity" }
  | { type: "ack-activity-retry-written"; item: Item; success: boolean }
  | { type: "ack-retry-unsent"; now: number; retryAt: number }
  | { type: "ack-logged-dispatches"; loggedItems: Item[] }
  | { type: "ack-delivery-observed"; item: Item }
  | { type: "ack-mark-dispatching"; items: Item[]; failedAt?: number }
  | { type: "ack-send-error"; items: Item[]; safe: boolean }
  | {
      type: "ack-check";
      now: number;
      retryAt: number;
      safeBoundary: boolean;
      diagnosticKeys: string[];
    }
  | { type: "ack-start-timer"; items: Item[] }
  | {
      type: "ack-schedule-activity";
      timerExists: boolean;
      retryCount: number;
      available: boolean;
    }
  | { type: "ack-timer-expired"; items: Item[] }
  | { type: "ack-consume-older-wakes"; latest: Map<string, Item> };

export type Effect =
  | { type: "invoke-producer"; key: string }
  | { type: "report-send-error"; items: Item[]; safe: boolean }
  | { type: "clear-failure" }
  | { type: "report-uncertain"; keys: string[] }
  | { type: "arm-ack-timer"; items: Item[] }
  | { type: "consume"; item: Item };

export type Result = {
  state: State;
  effects: Effect[];
  items?: Item[];
  requeue?: Item[];
  retryRecorded?: Item[];
  loggedDispatches?: Item[];
  clearFailure?: boolean;
  uncertainKeys?: string[];
  schedule?: boolean;
  prepared?: boolean;
  rejected?: "nothing-to-do";
};

function alreadyHandled(state: State, key: string, revision: string): boolean {
  const receipt = state.receipts.get(key);
  return (
    !!receipt &&
    (key.startsWith("guidance:") || receipt.revision === revision) &&
    ["recorded", "delivered", "consumed"].includes(receipt.state)
  );
}
function activityAlreadyRecorded(state: State, key: string, item: Item): boolean {
  const prior = state.receipts.get(key);
  return (
    prior?.update.activity === true &&
    Number.isSafeInteger(prior.update.through_sequence) &&
    prior.update.through_sequence! >= 0 &&
    prior.update.through_sequence! >= item.data.through_sequence!
  );
}
function isIdleWake(data: Item["data"]): boolean {
  return (
    ((data.kind === "subagent" || data.kind === "job") && data.completion === true) ||
    (data.kind === "watch" &&
      data.requires_guidance !== true &&
      Number.isSafeInteger(data.through_sequence) &&
      data.through_sequence! >= 0) ||
    (data.kind === "notification" && data.wake_parent === true && data.requires_guidance !== true)
  );
}
function completionIdentity(data: Item["data"]): string {
  return JSON.stringify([data.kind, data.job_id ?? data.id, data.child_id ?? data.id]);
}
function logged(hub: State, item: Item, journal: Item[]): boolean {
  return journal.some(
    (entry) => entry.key === item.key && (!!item.data.guidance || entry.revision === item.revision),
  );
}
function uncertainKeys(state: State, now: number): string[] {
  return [...state.pending.values()]
    .filter(
      (item) =>
        state.receipts.get(item.key)?.state === "dispatching" &&
        !state.unsent?.has(item.key) &&
        now - state.receipts.get(item.key)!.at >= 10_000,
    )
    .map((item) => item.key)
    .slice(0, 16);
}

/** Pure acknowledgement and retry decisions. The shell performs all writes and timers. */
export function step(previous: State, event: Event): Result {
  const state: State = {
    pending: new Map(previous.pending),
    receipts: previous.receipts,
    unsent: previous.unsent ? new Map(previous.unsent) : undefined,
    activityRetries: previous.activityRetries ? new Map(previous.activityRetries) : undefined,
    stats: previous.stats ? { ...previous.stats } : undefined,
  };
  const result: Result = { state, effects: [] };
  switch (event.type) {
    case "ack-producer-acknowledged":
      if (event.callbackKeys.includes(event.key))
        result.effects.push({ type: "invoke-producer", key: event.key });
      return result;
    case "ack-requeue-written":
      if (event.success) state.unsent?.delete(event.item.key);
      else (state.unsent ??= new Map()).set(event.item.key, event.item);
      return result;
    case "ack-activity-retry-written":
      if (event.success) state.activityRetries?.delete(event.item.key);
      return result;
    case "ack-retry-activity": {
      const retries = (state.activityRetries ??= new Map());
      const write: Item[] = [];
      for (const [key, item] of retries) {
        if (activityAlreadyRecorded(state, key, item)) retries.delete(key);
        else write.push(item);
      }
      result.retryRecorded = write;
      return result;
    }
    case "ack-retry-unsent": {
      const retry: Item[] = [];
      for (const [key, item] of state.unsent ?? []) {
        if (alreadyHandled(state, key, item.revision)) state.unsent!.delete(key);
        else if (event.now >= event.retryAt) retry.push(item);
      }
      result.requeue = retry;
      return result;
    }
    case "ack-logged-dispatches": {
      result.loggedDispatches = [...state.pending.values()].filter(
        (item) =>
          state.receipts.get(item.key)?.state === "dispatching" &&
          logged(state, item, event.loggedItems),
      );
      return result;
    }
    case "ack-delivery-observed":
      if (
        state.stats &&
        event.item.data.requires_guidance === true &&
        !(
          (event.item.data.kind === "job" || event.item.data.kind === "subagent") &&
          event.item.data.completion === true
        )
      )
        state.stats.guidanceDelivered++;
      return result;
    case "ack-mark-dispatching":
      result.prepared = event.failedAt === undefined;
      result.requeue = event.failedAt === undefined ? [] : event.items.slice(0, event.failedAt);
      return result;
    case "ack-send-error": {
      if (!event.items.some((item) => state.pending.has(item.key))) {
        result.rejected = "nothing-to-do";
        return result;
      }
      if (event.safe) result.requeue = event.items;
      result.effects.push({ type: "report-send-error", items: event.items, safe: event.safe });
      result.items = event.items;
      return result;
    }
    case "ack-check": {
      result.clearFailure =
        event.diagnosticKeys.length > 0 &&
        event.diagnosticKeys.every((key) => {
          const receipt = state.receipts.get(key);
          return !!receipt && ["delivered", "consumed", "recorded"].includes(receipt.state);
        });
      result.uncertainKeys =
        event.safeBoundary && event.now >= event.retryAt ? uncertainKeys(state, event.now) : [];
      if (result.clearFailure) result.effects.push({ type: "clear-failure" });
      if (result.uncertainKeys.length)
        result.effects.push({ type: "report-uncertain", keys: result.uncertainKeys });
      return result;
    }
    case "ack-start-timer":
      result.effects.push({ type: "arm-ack-timer", items: event.items });
      result.items = event.items;
      return result;
    case "ack-schedule-activity":
      result.schedule = !event.timerExists && event.retryCount > 0 && event.available;
      return result;
    case "ack-timer-expired":
      result.items = event.items.filter((item) => state.pending.has(item.key));
      result.uncertainKeys = result.items.map((item) => item.key);
      return result;
    case "ack-consume-older-wakes":
      result.items = [...state.pending.values()].filter((item) => {
        if (!isIdleWake(item.data)) return false;
        const current = event.latest.get(completionIdentity(item.data));
        return !!current && current.revision !== item.revision;
      });
      result.effects = result.items.map((item) => ({ type: "consume", item }));
      return result;
  }
}
