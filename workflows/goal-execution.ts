import type { DelegatedGoalExecutor } from "./delegated-goal-contract.ts";

// Pi's extension loader snapshots imported bindings (#1289), so readers call
// currentDelegatedGoalExecutor() to see later installs and releases.
let delegatedGoalExecutor: (DelegatedGoalExecutor & { sessionId: string }) | undefined;
export function currentDelegatedGoalExecutor() {
  return delegatedGoalExecutor;
}
export function installDelegatedGoalExecutor(
  executor: DelegatedGoalExecutor & { sessionId: string },
): () => void {
  delegatedGoalExecutor = executor;
  return () => {
    if (delegatedGoalExecutor === executor) delegatedGoalExecutor = undefined;
  };
}
