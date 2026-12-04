// The hub on one branch: completions, notices, Pi persistence, holds, crashes and reloads.
import { adapter } from "./lib/driver.mjs";

const a = adapter("hub-trunk", "hubTrunkStep", {
  traces: 60,
  maxSteps: 40,
  witnesses: [
    "w_completionLost",
    "w_noticeRequeued",
    "w_offerAfterConsume",
    "w_heldWhileQueued",
    "w_redispatched",
    "w_reloadInFlight",
    "w_completionConsumed",
  ],
});
export const { name, step, scenarios, traces, maxSteps, witnesses, sandbox, replay, teardown } = a;
