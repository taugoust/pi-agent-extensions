import type { DelegatedGoalEntry } from "../workflows/delegated-goals.ts";
import type { createDelegatedGoalExecutor, GoalChildHandle } from "../subagent/goal-executor.ts";

type ExecutorOptions = Parameters<typeof createDelegatedGoalExecutor>[0];
/** A Goal handle fixture. Its model becomes the model of the launched attempt. */
export type FixtureHandle = GoalChildHandle & { model?: string };

/** Launch commits the attempt of the handle that `make` returns. Attach returns that handle. */
export function launching(
  make: (...args: Parameters<ExecutorOptions["launch"]>) => Promise<FixtureHandle> | FixtureHandle,
): Pick<ExecutorOptions, "launch" | "attach"> {
  const handles = new Map<string, GoalChildHandle>();
  return {
    async launch(...args) {
      const handle = await make(...args);
      handles.set(handle.identity.childId, handle);
      const { taskId, childId, jobId, attempt } = handle.identity;
      return {
        taskId,
        childId,
        jobId,
        attempt,
        model: handle.model,
        backend: handle.backend ?? "native",
        piAutoWorkerBin: handle.piAutoWorkerBin,
        repos: handle.repos,
      };
    },
    attach: async (_entry, child) => handles.get(child.childId)!,
  };
}

/** Starts or resumes as the registry does. The returned attempt is activated once saved. */
export async function launched(
  executor: ReturnType<typeof createDelegatedGoalExecutor>,
  action: "start" | "resume",
  entry: DelegatedGoalEntry,
  preparation?: any,
) {
  const child = await executor[action](entry, preparation);
  executor.activate({ ...structuredClone(entry), child }, `goals.${action}`);
  return child;
}

/** Resolves once the work queued behind the last launch, such as its attach, has run. */
export const attached = (executor: ReturnType<typeof createDelegatedGoalExecutor>) =>
  executor.verifyStopped({ child: null } as DelegatedGoalEntry);
