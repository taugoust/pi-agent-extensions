// The worker adapter on the focused pass walks (passStep). Walks over every move rarely
// pass both gates, so these reach accepted delivery, a normal reap, a stop during cleanup and
// seeing a pass go stale more often. Crashes are left to the worker adapter.
export { replay } from "./worker.mjs";

export const name = "pass";
export const step = "passStep";
export const traces = 100;
export const maxSteps = 60;
