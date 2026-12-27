import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import type { ReapTarget } from "../shared/worktree-contract.ts";
import type { DelegatedGoalChild } from "../workflows/delegated-goal-contract.ts";

export interface PiAutoGoalController<
  C extends Pick<DelegatedGoalChild, "taskId" | "childId"> & { reaped?: boolean },
  G extends { children: C[] },
> {
  goalManifest(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    retained?: boolean,
  ): Promise<{ g: G; c: C; m: TuiWorkerManifest }>;
  tmux: { inspect(manifest: TuiWorkerManifest): Promise<{ dead: boolean }> };
  goalStopTimeoutMs: number;
  inventoryErrors: readonly string[];
  descendantGroups(
    owner: string,
    roots: G[],
    owners: Set<string>,
    includeReaped: boolean,
    includeRetained: boolean,
  ): G[];
  worktreeTargets(groups: G[]): ReapTarget[];
  verifyGoalStopped(owner: string, child: DelegatedGoalChild, entryId: string): Promise<void>;
  verifyGoalHostStopped(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    observed: C,
    manifest: TuiWorkerManifest,
  ): Promise<void>;
  lifecycleContext(owner: string, signal?: AbortSignal, checkReservation?: boolean): boolean;
}
