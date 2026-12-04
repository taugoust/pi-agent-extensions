// The hub on one branch: completions, notices, Pi persistence, holds, crashes and reloads.
import { adapter } from "./lib/driver.mjs";

const a = adapter("hub-trunk", "hubTrunkStep", { traces: 60, maxSteps: 40 });
export const { name, step, scenarios, traces, maxSteps, sandbox, replay, teardown } = a;
