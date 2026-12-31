import type { ReapTarget } from "./worktree-contract.ts";

export type LocalSubagentController = {
  sessionId: string;
  jobCompletion?(childId: string, jobId: string, message: string): Promise<boolean>;
  goalCompletionWorkers(): Promise<unknown>;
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
