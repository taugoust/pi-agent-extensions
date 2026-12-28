import type { ReapTarget } from "./worktree-contract.ts";
import type { TuiWorkerManifest, TuiWorkerPendingDescendant } from "./tui-worker-protocol.ts";

export type LocalSubagentController = {
  sessionId: string;
  goalCompletionWorkers(): Promise<unknown>;
  cancelPendingDescendant(
    coordinator: TuiWorkerManifest,
    target: TuiWorkerPendingDescendant,
  ): Promise<unknown>;
  worktreeReapOwners(): string[];
  worktreeReapTargets(): ReapTarget[];
  worktreeReapActivity(
    path: string,
    reservedSelf?: { ownerSessionId: string; taskId: string; childId: string; attempt: number },
  ): Promise<boolean>;
  prepareReap(
    preserve: (report: unknown) => Promise<void>,
    options?: { force?: true; reason?: string },
  ): Promise<() => void>;
};

export let localSubagents: LocalSubagentController | undefined;
export function installLocalSubagents(controller: LocalSubagentController): () => void {
  localSubagents = controller;
  return () => {
    if (localSubagents === controller) localSubagents = undefined;
  };
}
