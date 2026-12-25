import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import progress from "./progress-widget.js";
import { goalSessionBranch } from "../shared/goal-session-state.ts";
import { reconstructProgress } from "./progress-state.js";
import { registerObservation, displayText } from "../shared/observability.ts";
import { readExtensionDefaults } from "../shared/extension-defaults.ts";
import { configureGoalBackend, type GoalBackendSettings } from "../shared/goal-backend-settings.ts";
export default function (pi: ExtensionAPI, options: { assignedGoalBootstrap?: boolean } = {}) {
  if (process.env.PI_DEDICATED_GOAL_CHILD === "1" && !options.assignedGoalBootstrap) return;
  // Each extension has its own module graph. Workflows cannot configure our reader (#881).
  configureGoalBackend(readExtensionDefaults("workflows").goals as GoalBackendSettings | undefined);
  progress(pi);
  registerObservation(pi, "progress", (ctx) => ({
    steps: reconstructProgress(goalSessionBranch(ctx.sessionManager)).map((step) => ({
      text: displayText(step.text, 512),
      status: step.status,
    })),
  }));
}
