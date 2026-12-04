// The quiet-state hub: completions, notices, Pi persistence, branches, holds, crashes and
// reloads. Requests stay out, so traces spend their length on delivery.
import { adapter } from "./lib/driver.mjs";

const a = adapter("hub", "hubStep", { traces: 60, maxSteps: 40, scenarios: true });
export const { name, step, scenarios, traces, maxSteps, sandbox, replay, teardown } = a;
