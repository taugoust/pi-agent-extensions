// The worker adapter on the focused edit walks (editStep). The worker keeps editing while a
// verification runs and its turn ends during the flight, so these reach a tree that changes
// between two gates and a settle that waits for the flight.
export { replay } from "./worker.mjs";

export const name = "edit";
export const step = "editStep";
export const traces = 40;
export const maxSteps = 30;
