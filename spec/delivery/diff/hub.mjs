// The quiet-state hub: completions, notices, Pi persistence, branches, holds, crashes and
// reloads. Requests stay out, so traces spend their length on delivery.
import { adapter } from "./lib/driver.mjs";

const a = adapter("hub", "hubStep", {
  traces: 60,
  maxSteps: 40,
  scenarios: true,
  witnesses: [
    "w_queuedOnOtherBranch",
    "w_completionLost",
    "w_noticeRequeued",
    "w_offerAfterConsume",
  ],
});
export const { name, step, scenarios, traces, maxSteps, witnesses, sandbox, replay, teardown } = a;
