import { completionIdentity, isIdleWake, type Item } from "./quiet-state-machine.js";

export type State = {
  pending: Map<string, Item>;
  activityRetries?: Map<string, Item>;
};

export type Event =
  | { type: "ack-producer-acknowledged"; key: string; callbackKeys: string[] }
  | { type: "ack-activity-retry-written"; item: Item; success: boolean }
  | { type: "ack-logged-dispatches"; loggedItems: Item[] }
  | { type: "ack-consume-older-wakes"; latest: Map<string, Item> };

export type Effect = { type: "invoke-producer"; key: string } | { type: "consume"; item: Item };

export type Result = {
  state: State;
  effects: Effect[];
  items?: Item[];
  loggedDispatches?: Item[];
};

/** Callback and supersession decisions that do not participate in message delivery. */
export function step(previous: State, event: Event): Result {
  const state: State = {
    pending: new Map(previous.pending),
    activityRetries: previous.activityRetries ? new Map(previous.activityRetries) : undefined,
  };
  const result: Result = { state, effects: [] };
  switch (event.type) {
    case "ack-producer-acknowledged":
      if (event.callbackKeys.includes(event.key))
        result.effects.push({ type: "invoke-producer", key: event.key });
      return result;
    case "ack-activity-retry-written":
      if (event.success) state.activityRetries?.delete(event.item.key);
      return result;
    case "ack-logged-dispatches": {
      const journal = new Set(
        event.loggedItems.map((item) => JSON.stringify([item.key, item.revision])),
      );
      result.loggedDispatches = [...state.pending.values()].filter((item) =>
        journal.has(JSON.stringify([item.key, item.revision])),
      );
      return result;
    }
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
