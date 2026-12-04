// The brokers and guidance wakes on one branch, without rebinds, escalation aborts or reloads,
// so traces get past the known mismatches and reach deeper request histories.
import { adapter } from "./lib/driver.mjs";

const a = adapter("broker-steady", "brokerSteadyStep", { traces: 60, maxSteps: 40 });
export const { name, step, scenarios, traces, maxSteps, sandbox, replay, teardown } = a;
