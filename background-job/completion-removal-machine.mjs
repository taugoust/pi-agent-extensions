import { managerStep } from "./completion-manager-machine.mjs";
import { storeStep } from "./completion-store-machine.mjs";
import { deliveryStep } from "./completion-delivery-machine.mjs";

/**
 * Durable completion and removal decisions. All observations, including time and
 * owner identity fields, are supplied by the shell while holding its locks.
 * Unknown saved-message and owner liveness evidence never authorizes takeover.
 *
 * @typedef {import('./completion-manager-machine.mjs').State |
 * import('./completion-store-machine.mjs').State |
 * import('./completion-delivery-machine.mjs').State |
 * {kind: 'completion', phase: 'unclaimed'|'claimed'|'notified'} |
 * {kind: 'retention', phase: 'unread'|'retrieved'|'eligible'} |
 * {kind: 'removal', phase: 'decided'|'renamed'|'deleted'|'receipt'|'expired'}} State
 * @typedef {{type: 'claim', exists: boolean|'unknown', notified: boolean,
 * sameSession: boolean, valid: boolean, prior: boolean, ours: boolean,
 * saved: boolean|undefined, dead: boolean} |
 * {type: 'acknowledge'} | {type: 'release'} |
 * {type: 'output-read', terminal: boolean, launch: boolean, pane: boolean,
 * infrastructure: boolean, verification: boolean} |
 * {type: 'retention-due', retrieved: number|undefined, now: number, retentionMs: number} |
 * {type: 'reap', retrieved: number|undefined, now: number, retentionMs: number,
 * terminal: boolean, launch: boolean, infrastructure: boolean, verification: boolean,
 * observed: boolean, pane: boolean} |
 * {type: 'renamed'} | {type: 'deleted', complete: boolean} |
 * {type: 'recovery', complete: boolean, sourceRemains: boolean,
 * tombstoneRemains: boolean, cleanedAt: number|undefined, now: number,
 * receiptTtl: number, reapVerified: boolean} |
 * import('./completion-manager-machine.mjs').Event |
 * import('./completion-store-machine.mjs').Event |
 * import('./completion-delivery-machine.mjs').Event} Event
 */

/** @param {State} state @param {Event} event */
export function step(state, event) {
  if (state.kind === "manager") return managerStep(state, event);
  if (state.kind === "store") return storeStep(state, event);
  if (state.kind === "delivery") return deliveryStep(state, event);
  const accept = (phase, effect) => ({
    accepted: true,
    state: { ...state, phase },
    effects: effect ? [effect] : [],
  });
  const reject = (reason) => ({ accepted: false, state, effects: [], reason });
  if (state.kind === "completion") {
    if (event.type === "claim") {
      if (event.exists === false || event.notified || !event.sameSession)
        return accept("notified", "already delivered");
      if (event.exists === "unknown" || !event.valid) return reject("retry later");
      if (event.prior) {
        if (event.saved === true) return accept("notified", "mark-notified");
        if (!event.ours && (!event.dead || event.saved !== false)) return reject("retry later");
      }
      return accept("claimed", "write-claim");
    }
    if (event.type === "acknowledge") return accept("notified", "mark-notified");
    if (event.type === "release" && state.phase === "claimed") return accept("unclaimed");
    return reject("invalid completion event");
  }
  if (state.kind === "retention") {
    if (event.type === "output-read") {
      if (!event.terminal) return reject("not terminal");
      if (!event.launch || event.pane || event.infrastructure || event.verification)
        return reject("retrieval excluded");
      return accept("retrieved", "mark-retrieved");
    }
    if (event.type === "reap" || event.type === "retention-due") {
      const { retrieved, now, retentionMs } = event;
      if (retrieved === undefined || now - retrieved < retentionMs)
        return reject("retention pending");
      if (event.type === "retention-due") return accept("eligible", "lock-recheck");
      if (
        !event.terminal ||
        !event.launch ||
        event.infrastructure ||
        event.verification ||
        event.observed ||
        event.pane
      )
        return reject("retention excluded");
      return accept("eligible", "reap");
    }
    return reject("invalid retention event");
  }
  if (state.kind === "removal") {
    if (event.type === "renamed" && state.phase === "decided")
      return accept("renamed", "delete-tombstones");
    if (event.type === "deleted" && state.phase === "renamed")
      return event.complete ? accept("deleted", "remove-intent") : reject("deletion incomplete");
    if (event.type === "recovery") {
      const { complete, sourceRemains, tombstoneRemains, cleanedAt, now, receiptTtl } = event;
      if (!(complete && !sourceRemains && !tombstoneRemains)) return reject("removal incomplete");
      if (cleanedAt !== undefined)
        return now - cleanedAt >= receiptTtl
          ? accept("expired", "remove-intent")
          : accept("receipt");
      if (event.reapVerified) return accept("receipt", "write-receipt");
      return accept("deleted", "remove-intent");
    }
    return reject("invalid removal event");
  }
  return reject("invalid state");
}
