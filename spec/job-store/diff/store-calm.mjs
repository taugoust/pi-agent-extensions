// The store adapter on traces without crashes and restarts, so they reach deeper states:
// finished jobs, reaps, receipts and races between two live processes.
import { knownRules } from "./store.mjs";

export { replay } from "./store.mjs";

export const name = "store-calm";
export const step = "calmStep";
export const traces = 24;
export const maxSteps = 40;
export const sandbox = true;
// Rare states between two live processes. A trace that reaches each one is replayed too.
export const witnesses = [
  "w_cancelled",
  "w_refused",
  "w_retrieved",
  "w_tornWindow",
  "w_expiredReap",
  "w_clockRestarted",
  "w_graceLiveRead",
  "w_launchCancelled",
];

export function setup() {
  return { known: knownRules(name) };
}
