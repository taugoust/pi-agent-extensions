import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type {
  CompletionQueryEvent,
  CompletionQueryResultFor,
} from "../../shared/goal-completion-policy.ts";

function completionQuery<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

export function unreapedWorkerIds(value: unknown): string[] | undefined {
  const result = completionQuery({ type: "worker_inventory", inventory: value });
  return result.type === "worker_inventory_result" ? result.workerIds : undefined;
}

export async function runGoalCompletionWorkerGate<T>(
  ctx: any,
  complete: () => T | Promise<T>,
  reject: (message: string) => T | Promise<T>,
): Promise<T> {
  const message = await goalCompletionWorkerRejection(ctx);
  return message ? await reject(message) : await complete();
}

export async function goalCompletionWorkerRejection(ctx: any): Promise<string | undefined> {
  // Only delegated Goal coordinators own their workers' cleanup.
  const gateMode = completionQuery({
    type: "worker_gate_mode",
    dedicatedGoalChild: process.env.PI_DEDICATED_GOAL_CHILD,
  });
  if (gateMode.type !== "worker_gate_mode_result" || !gateMode.inspectWorkers) return;
  const controller = (globalThis as any).__paeLocalSubagentControllerV1;
  const sessionId = ctx.sessionManager.getSessionId();
  const controllerResult = completionQuery({
    type: "worker_controller",
    sessionId,
    controller,
  });
  if (controllerResult.type !== "worker_controller_result")
    return "Goal completion rejected: delegated worker inventory is unavailable.";
  if (controllerResult.rejection) return controllerResult.rejection;
  try {
    const inventory = await controller.goalCompletionWorkers();
    const result = completionQuery({ type: "worker_inventory", inventory });
    return result.type === "worker_inventory_result" ? result.rejection : undefined;
  } catch (error) {
    const result = completionQuery({ type: "worker_inventory_error", error });
    return result.type === "worker_inventory_error_result" ? result.rejection : undefined;
  }
}
