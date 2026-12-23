import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { registerGoalCommand } from "./command-registration.js";
import { GoalCommandController } from "./commands.js";
import { registerGoalLifecycle } from "./lifecycle.js";
import { GoalRunController } from "./run-protocol.js";
import { GoalRuntime } from "./runtime.js";
import { registerGoalTools } from "./tools.js";

interface GoalOptions {
  settingsPath?: string;
  /** Dedicated workers restore metadata only; activation requires structured Resume. */
  restorePaused?: boolean;
  /** Human-only legacy recovery; never installed in managed coordinators. */
  forgetLegacy?: (id: string, ctx: ExtensionCommandContext) => Promise<void>;
  /** Pi Auto workers: the host applies, publishes and completes the Goal. */
  hostOwnedPublication?: boolean;
}

function registerGoalRuntime(pi: ExtensionAPI, options: GoalOptions = {}) {
  const runtime = new GoalRuntime(pi, { hostOwnedPublication: options.hostOwnedPublication });
  const commands = new GoalCommandController(runtime);
  const runController = new GoalRunController(runtime, commands);

  // Keep registration order explicit: managed-run bus listeners exist before tools,
  // command routing, and session lifecycle bind the per-factory runtime.
  runController.register(pi);
  registerGoalTools(pi, runtime);
  registerGoalCommand(pi, runtime, commands, options);
  registerGoalLifecycle(pi, runtime, runController, options);
  return { runtime, commands };
}

export default function goal(pi: ExtensionAPI, options: GoalOptions = {}) {
  return registerGoalRuntime(pi, options);
}

export {
  assistantUsageTokens,
  cumulativeAssistantTokens,
  formatDuration,
  formatTokenCount,
} from "./accounting.js";

export {
  completeGoalArguments,
  parseCommand,
  parseTokenBudget,
  validateObjective,
} from "./command.js";

export { buildGoalSystemPrompt } from "./prompts.js";

export {
  findFinalAssistantMessage,
  formatStatus,
  isContradictoryCompletionSummary,
  isRetryableGoalInterruption,
  isUsageLimitedGoalInterruption,
} from "./runtime.js";
