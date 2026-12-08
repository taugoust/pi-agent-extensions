import type { QuietStateReceipt, QuietStateReceiptState, QuietUpdate } from "./quiet-state.js";
import type { Item } from "./quiet-state-machine.js";

export type Diagnostic = {
  cause: string;
  keys: string[];
  affected?: Array<{
    key: string;
    id: string;
    child_id?: string;
    guidance?: QuietUpdate["guidance"];
  }>;
  at: number;
  nextRetryAt: number;
  attempt: number;
};

export type State = {
  pending: Map<string, Item>;
  receipts: Map<string, QuietStateReceipt>;
  unsent?: Map<string, Item>;
  brokerUpdates?: Map<string, QuietUpdate>;
  brokerReady?: boolean;
  brokerPending?: number;
  diagnostic?: Diagnostic;
  retryAt?: number;
  deliveryFailures?: number;
};

export type BrokerCandidate = { data: QuietUpdate; item: Item; batchBytes: number };

export type Event =
  | { type: "policy-restore-diagnostic"; data: unknown }
  | {
      type: "policy-report-failure";
      cause: string;
      keys: string[];
      retry: boolean;
      updates: Array<{ key: string; data: QuietUpdate }>;
      now: number;
      maxRetryMs: number;
      maxBatchItems: number;
    }
  | { type: "policy-clear-failure" }
  | { type: "policy-diagnostic-persistence-failed" }
  | { type: "policy-diagnostic-keys-settled"; settledKeys: string[] }
  | {
      type: "policy-uncertain-dispatch-keys";
      expiredOnly: boolean;
      now: number;
      ackTimeoutMs: number;
      maxBatchItems: number;
    }
  | { type: "policy-report-uncertain-dispatch"; cause: string; keys: string[] }
  | {
      type: "policy-broker-snapshot";
      available: boolean;
      updates?: BrokerCandidate[];
      ownerSessionId?: string;
      maxInventory: number;
    }
  | {
      type: "policy-order-broker-updates";
      updates: BrokerCandidate[];
      groups: string[];
      after?: string;
    }
  | { type: "policy-broker-diagnostic-keys-settled"; live: string[] }
  | { type: "policy-retire-stale-guidance"; live: string[]; updates: BrokerCandidate[] }
  | { type: "policy-upgrade-legacy-request"; item: Item; updates: BrokerCandidate[] }
  | {
      type: "policy-queue-new-broker-requests";
      updates: BrokerCandidate[];
      maxPending: number;
      maxUpdateBytes: number;
      maxBatchBytes: number;
    }
  | { type: "policy-adopt-legacy-receipt"; data: QuietUpdate; item: Item }
  | { type: "policy-broker-queue-written"; item: Item; success: boolean }
  | {
      type: "policy-broker-replacement-written";
      item: Item;
      state: QuietStateReceiptState;
      success: boolean;
      retiring?: Item;
    };

export type Effect =
  | { type: "persist-diagnostic"; diagnostic: Diagnostic }
  | { type: "persist-resolved-diagnostic" }
  | { type: "report-failure"; cause: string; keys: string[]; retry: boolean }
  | { type: "broker-consume"; item: Item }
  | { type: "broker-replace"; item: Item; state: QuietStateReceiptState; retiring?: Item }
  | { type: "broker-queue"; item: Item }
  | { type: "broker-failure"; cause: string; key: string };

export type Result = {
  state: State;
  effects: Effect[];
  affected?: Array<{
    key: string;
    id: string;
    child_id?: string;
    guidance?: QuietUpdate["guidance"];
  }>;
  attempt?: number;
  rejected?: "write-failed";
  decision?: boolean | string[] | "adopted" | "queued" | "skip";
  ordered?: BrokerCandidate[];
  brokerSnapshot?: BrokerCandidate[];
};

function cloneState(previous: State, event: Event): State {
  const state = {
    ...previous,
    diagnostic: previous.diagnostic
      ? {
          ...previous.diagnostic,
          keys: [...previous.diagnostic.keys],
          affected: previous.diagnostic.affected?.map((item) => ({ ...item })),
        }
      : undefined,
  };
  if (
    ["policy-restore-diagnostic", "policy-report-failure", "policy-clear-failure"].includes(
      event.type,
    )
  )
    return state;
  if (event.type === "policy-broker-snapshot") return state;
  if (["policy-broker-queue-written", "policy-broker-replacement-written"].includes(event.type))
    state.pending = new Map(previous.pending);
  return state;
}

function latestReceipt(state: State, key: string): QuietStateReceipt | undefined {
  return state.receipts.get(key);
}
function handled(state: State, key: string, revision: string): boolean {
  const receipt = state.receipts.get(key);
  return (
    !!receipt &&
    (key.startsWith("guidance:") || receipt.revision === revision) &&
    ["recorded", "delivered", "consumed"].includes(receipt.state)
  );
}
function isBrokerGuidance(data: QuietUpdate): boolean {
  return !!data.guidance || (data.kind === "notification" && data.id.startsWith("guidance:"));
}
function legacyUpgrade(item: Item, updates: BrokerCandidate[]): BrokerCandidate | undefined {
  if (item.data.guidance) return undefined;
  return updates.find(
    ({ data }) => data.guidance?.requestId === item.data.id && data.child_id === item.data.child_id,
  );
}

export function isEvent(event: { type: string }): event is Event {
  return event.type.startsWith("policy-");
}

/** Pure decisions for diagnostic reporting and broker reconciliation. */
export function step(previous: State, event: Event): Result {
  const state = cloneState(previous, event);
  const result: Result = { state, effects: [] };
  switch (event.type) {
    case "policy-restore-diagnostic": {
      const data = event.data as Partial<Diagnostic> | undefined;
      state.diagnostic = data?.cause ? (data as Diagnostic) : undefined;
      state.retryAt = state.diagnostic?.nextRetryAt ?? 0;
      return result;
    }
    case "policy-report-failure": {
      const cause = event.cause.replace(/[\x00-\x1f\x7f]/g, " ").slice(0, 500);
      const attempt = (state.diagnostic?.cause === cause ? state.diagnostic.attempt : 0) + 1;
      const affected = event.keys.slice(0, event.maxBatchItems).flatMap((key) => {
        const data =
          event.updates.find((update) => update.key === key)?.data ??
          state.pending.get(key)?.data ??
          state.receipts.get(key)?.update ??
          state.brokerUpdates?.get(key);
        return data ? [{ key, id: data.id, child_id: data.child_id, guidance: data.guidance }] : [];
      });
      const retryAt = event.retry
        ? event.now + Math.min(event.maxRetryMs, 1000 * 2 ** Math.min(attempt - 1, 9))
        : 0;
      const diagnostic: Diagnostic = {
        cause,
        keys: event.keys.slice(0, event.maxBatchItems),
        affected,
        at: event.now,
        nextRetryAt: retryAt,
        attempt,
      };
      state.diagnostic = diagnostic;
      state.retryAt = retryAt;
      result.affected = affected;
      result.attempt = attempt;
      result.effects.push({ type: "persist-diagnostic", diagnostic });
      return result;
    }
    case "policy-clear-failure":
      state.diagnostic = undefined;
      state.retryAt = 0;
      state.deliveryFailures = 0;
      result.effects.push({ type: "persist-resolved-diagnostic" });
      return result;
    case "policy-diagnostic-persistence-failed":
      if (state.diagnostic) state.diagnostic.cause += ". Diagnostic persistence failed";
      return result;
    case "policy-diagnostic-keys-settled":
      result.decision =
        !!state.diagnostic?.keys.length &&
        state.diagnostic.keys.every((key) => event.settledKeys.includes(key));
      return result;
    case "policy-uncertain-dispatch-keys":
      result.decision = [...state.pending.values()]
        .filter((item) => {
          const receipt = latestReceipt(state, item.key);
          return (
            receipt?.state === "dispatching" &&
            !state.unsent?.has(item.key) &&
            (!event.expiredOnly || event.now - receipt.at >= event.ackTimeoutMs)
          );
        })
        .map((item) => item.key)
        .slice(0, event.maxBatchItems);
      return result;
    case "policy-report-uncertain-dispatch": {
      const suppressed =
        !!state.diagnostic?.cause.startsWith("Uncertain guidance dispatch") &&
        JSON.stringify(state.diagnostic.keys) === JSON.stringify(event.keys);
      result.decision = suppressed;
      if (event.keys.length && !suppressed)
        result.effects.push({
          type: "report-failure",
          cause: event.cause,
          keys: event.keys,
          retry: false,
        });
      return result;
    }
    case "policy-broker-snapshot":
      state.brokerReady = false;
      if (event.available) {
        const all = event.updates ?? [];
        const updates = all.filter(
          ({ data }) => data.guidance?.ownerSessionId === event.ownerSessionId,
        );
        if (updates.length > event.maxInventory) {
          result.effects.push({
            type: "broker-failure",
            cause: "Broker snapshot exceeds bounded request inventory",
            key: "",
          });
          return result;
        }
        state.brokerReady = true;
        state.brokerPending = updates.length;
        state.brokerUpdates = new Map(updates.map(({ data, item }) => [item.key, data]));
        result.brokerSnapshot = updates;
      }
      return result;
    case "policy-order-broker-updates": {
      const groups = new Map<string, BrokerCandidate[]>();
      event.updates.forEach((candidate, index) => {
        const group = event.groups[index];
        if (!groups.has(group)) groups.set(group, []);
        groups.get(group)!.push(candidate);
      });
      const keys = [...groups.keys()];
      const index = event.after ? keys.indexOf(event.after) : -1;
      if (index >= 0) keys.push(...keys.splice(0, index + 1));
      const ordered: BrokerCandidate[] = [];
      while (ordered.length < event.updates.length)
        for (const key of keys) {
          const queue = groups.get(key)!;
          if (queue.length) ordered.push(queue.shift()!);
        }
      result.ordered = ordered;
      return result;
    }
    case "policy-broker-diagnostic-keys-settled": {
      const live = new Set(event.live);
      result.decision =
        !!state.diagnostic?.keys.length &&
        state.diagnostic.keys.every(
          (key) =>
            ["recorded", "delivered", "consumed"].includes(state.receipts.get(key)?.state ?? "") ||
            (key.startsWith("guidance:") && !live.has(key)),
        );
      return result;
    }
    case "policy-retire-stale-guidance": {
      const live = new Set(event.live);
      for (const [key, item] of state.pending) {
        if (!isBrokerGuidance(item.data) || live.has(key)) continue;
        const upgraded = legacyUpgrade(item, event.updates);
        if (upgraded) {
          const replacement = { ...upgraded.item, queuedAt: item.queuedAt };
          if (
            !handled(state, replacement.key, replacement.revision) &&
            !state.pending.has(replacement.key)
          ) {
            const receiptState =
              latestReceipt(state, key)?.state === "dispatching" ? "dispatching" : "queued";
            result.effects.push({
              type: "broker-replace",
              item: replacement,
              state: receiptState,
              retiring: item,
            });
          } else {
            result.effects.push({ type: "broker-consume", item });
          }
        } else {
          result.effects.push({ type: "broker-consume", item });
        }
      }
      return result;
    }
    case "policy-upgrade-legacy-request": {
      const upgrade = legacyUpgrade(event.item, event.updates);
      if (!upgrade) {
        result.decision = true;
        return result;
      }
      const replacement = { ...upgrade.item, queuedAt: event.item.queuedAt };
      if (
        handled(state, replacement.key, replacement.revision) ||
        state.pending.has(replacement.key)
      ) {
        result.decision = true;
        return result;
      }
      const receiptState =
        latestReceipt(state, event.item.key)?.state === "dispatching" ? "dispatching" : "queued";
      result.effects.push({ type: "broker-replace", item: replacement, state: receiptState });
      result.decision = false;
      return result;
    }
    case "policy-queue-new-broker-requests": {
      let pendingCount = state.pending.size;
      const plannedKeys = new Set(state.pending.keys());
      for (const candidate of event.updates) {
        const { data, item } = candidate;
        if (handled(state, item.key, item.revision) || plannedKeys.has(item.key)) continue;
        const legacyKey = `notification:${data.guidance!.requestId}`;
        const legacy = state.receipts.get(legacyKey);
        if (
          legacy?.update.child_id === data.child_id &&
          ["delivered", "consumed"].includes(legacy.state)
        ) {
          result.effects.push({ type: "broker-replace", item, state: legacy.state });
          plannedKeys.add(item.key);
          continue;
        }
        if (item.bytes > event.maxUpdateBytes || candidate.batchBytes > event.maxBatchBytes) {
          result.effects.push({
            type: "broker-failure",
            cause: "Broker request exceeds notification payload bound",
            key: item.key,
          });
          continue;
        }
        if (pendingCount >= event.maxPending) {
          result.effects.push({
            type: "broker-failure",
            cause: "Notification queue full. Broker waiter retained",
            key: item.key,
          });
          break;
        }
        result.effects.push({ type: "broker-queue", item });
        plannedKeys.add(item.key);
        pendingCount++;
      }
      return result;
    }
    case "policy-adopt-legacy-receipt": {
      const legacy = state.receipts.get(`notification:${event.data.guidance!.requestId}`);
      const handledLegacy =
        legacy?.update.child_id === event.data.child_id &&
        ["delivered", "consumed"].includes(legacy.state);
      if (!handledLegacy) {
        result.decision = false;
        return result;
      }
      result.effects.push({ type: "broker-replace", item: event.item, state: legacy!.state });
      result.decision = "adopted";
      return result;
    }
    case "policy-broker-queue-written":
      if (!event.success) return { ...result, rejected: "write-failed" };
      state.pending.set(event.item.key, event.item);
      return result;
    case "policy-broker-replacement-written":
      if (event.success && ["queued", "dispatching"].includes(event.state))
        state.pending.set(event.item.key, event.item);
      if (event.success && event.retiring)
        result.effects.push({ type: "broker-consume", item: event.retiring });
      return result;
  }
}
