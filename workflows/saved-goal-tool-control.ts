import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SavedGoalControl } from "./saved-goal-control.ts";
import { workflowService } from "./service-contract.ts";

/** The harness supplies the context. Parameters cannot select another owner. */
export async function manageSavedGoal(
  params: SavedGoalControl,
  ctx: ExtensionContext,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const service = workflowService;
  if (service?.sessionId !== ctx.sessionManager.getSessionId())
    throw new Error("Saved-Goal tool controls unavailable for this session");
  return service.manageSavedGoal(params, ctx, signal);
}
