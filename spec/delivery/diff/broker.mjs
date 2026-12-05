// The guidance brokers: requests, replies, cancels, escalation, human questions, attempt
// replacement, rebinding, crashes and reloads, with the hub following the broker.
import { adapter } from "./lib/driver.mjs";

const a = adapter("broker", "brokerStep", {
  traces: 60,
  maxSteps: 40,
  witnesses: [
    "w_escalationEndedByWorker",
    "w_reloadEndsRequest",
    "w_replyRetryAfterReload",
    "w_escalationAborted",
    "w_rebound",
    "w_humanAnswered",
    "w_forwardAnswered",
    "w_unavailable",
  ],
});
export const { name, step, scenarios, traces, maxSteps, witnesses, sandbox, replay, teardown } = a;
