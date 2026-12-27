import {
  initial,
  step,
  validateCompletionInput,
  validateWorktreeCompletion,
  type Event,
  type State,
} from "./worktree-completion-machine.ts";
export { formatRemainingPaths, validateWorktreeCompletion } from "./worktree-completion-machine.ts";

import type { CompletionHost, WorktreeCompletion } from "./worktree-contract.ts";
type MergedPrIntent = NonNullable<WorktreeCompletion["mergedPr"]>;

/** Interpret effects only. Every completion decision belongs to step. */
async function run(
  host: CompletionHost,
  owner: string,
  task: string,
  state: State,
  event: Event,
  cleanup = false,
): Promise<WorktreeCompletion> {
  const advance = (event: Event) => {
    const result = step(state, event);
    if (!result.ok) throw new Error(result.error);
    state = result.state;
  };
  advance(event);
  while (state.effects.length) {
    const effect = state.effects[0];
    try {
      switch (effect.type) {
        case "save":
          await host.save(effect.marker);
          advance({ type: "saved" });
          break;
        case "inspect":
          advance({ type: "inspection", inspection: await host.inspect(owner, task) });
          break;
        case "commitMerged":
          advance({
            type: "merged",
            merged: await host.commitMerged(owner, task, effect.oid, effect.head),
          });
          break;
        case "authorize":
          await host.authorizeCleanup?.();
          advance({ type: "authorized" });
          break;
        case "remove":
          await host.removeWorktree(owner, task, effect.oid);
          advance({ type: "removed" });
          break;
        case "delete":
          await host.deleteBranch(owner, task, effect.oid);
          advance({ type: "deleted" });
          break;
      }
    } catch (error) {
      if (!cleanup) throw error;
      advance({ type: "failed", message: error instanceof Error ? error.message : String(error) });
      // Attempt the failure journal once, as in the original catch.
      await host.save(state.marker!);
      return state.marker!;
    }
  }
  return state.marker!;
}
async function withRecord(
  host: CompletionHost,
  task: string,
  action: (state: State, owner: string, actor: string) => Promise<WorktreeCompletion>,
) {
  const identity = await host.authorize(task);
  return host.exclusive(identity.ownerSessionId, task, async () => {
    const marker = await host.load(identity.ownerSessionId, task);
    if (marker) validateWorktreeCompletion(marker, identity.ownerSessionId, task);
    return action(initial(marker), identity.ownerSessionId, identity.actorSessionId);
  });
}
export async function requestMergedPrCleanup(
  host: CompletionHost,
  task: string,
  intent: MergedPrIntent,
): Promise<WorktreeCompletion> {
  const inputError = validateCompletionInput({ type: "request", intent });
  if (inputError) throw new Error(inputError);
  return withRecord(host, task, (state, owner) =>
    run(host, owner, task, state, { type: "request", intent }),
  );
}
export async function markWorktreeComplete(
  host: CompletionHost,
  task: string,
  reason: string,
): Promise<WorktreeCompletion> {
  const inputError = validateCompletionInput({ type: "mark", reason });
  if (inputError) throw new Error(inputError);
  return withRecord(host, task, (state, owner, actor) =>
    run(host, owner, task, state, {
      type: "mark",
      owner,
      actor,
      task,
      reason,
      now: new Date().toISOString(),
    }),
  );
}
export async function cleanupCompletedWorktree(
  host: CompletionHost,
  task: string,
): Promise<WorktreeCompletion> {
  return withRecord(host, task, (state, owner) =>
    run(host, owner, task, state, { type: "cleanup" }, true),
  );
}
