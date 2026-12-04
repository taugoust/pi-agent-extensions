// Guidance wakes end to end: broker requests wake the coordinator through the hub, across
// branches, reloads and crashes.
import { adapter } from "./lib/driver.mjs";

const a = adapter("guidance", "guidanceStep", { traces: 60, maxSteps: 40 });
export const { name, step, scenarios, traces, maxSteps, sandbox, replay, teardown } = a;
