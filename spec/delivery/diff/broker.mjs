// The guidance brokers: requests, replies, cancels, escalation, human questions, attempt
// replacement, rebinding, crashes and reloads, with the hub following the broker.
import { adapter } from "./lib/driver.mjs";

const a = adapter("broker", "brokerStep", { traces: 60, maxSteps: 40 });
export const { name, step, scenarios, traces, maxSteps, sandbox, replay, teardown } = a;
