import type { DelegatedGoalExecutor } from "./delegated-goals.ts";

export let delegatedGoalExecutor: (DelegatedGoalExecutor & { sessionId: string }) | undefined;
export function installDelegatedGoalExecutor(
  executor: DelegatedGoalExecutor & { sessionId: string },
): () => void {
  delegatedGoalExecutor = executor;
  return () => {
    if (delegatedGoalExecutor === executor) delegatedGoalExecutor = undefined;
  };
}
