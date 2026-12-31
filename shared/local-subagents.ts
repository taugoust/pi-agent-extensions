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

// Pi's extension loader snapshots imported bindings (#1289), so readers call
// currentLocalSubagents() to see later installs and releases.
let localSubagents: LocalSubagentController | undefined;
export function currentLocalSubagents(): LocalSubagentController | undefined {
  return localSubagents;
}
export function installLocalSubagents(controller: LocalSubagentController): () => void {
  localSubagents = controller;
  return () => {
    if (localSubagents === controller) localSubagents = undefined;
  };
}
