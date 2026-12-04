// The store adapter on traces without crashes and restarts, so they reach deeper states:
// finished jobs, reaps, receipts and races between two live processes.
export { replay } from "./store.mjs";

export const name = "store-calm";
export const step = "calmStep";
export const traces = 30;
export const maxSteps = 40;
export const sandbox = true;
