import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import type {
  DelegatedGoalChild,
  DelegatedGoals,
  DelegatedGoalStopProof,
} from "./delegated-goal-contract.ts";
import type { SavedGoalControl } from "./saved-goal-control.ts";
import type { WorktreeRemovalPreview } from "./worktree/removal-preview.ts";

export type Operation = {
  worktreeRemovalPreview?: WorktreeRemovalPreview;
  confirmedLoss?: string;
  id: string;
  action: string;
  protectedPaths: string[];
  expectedGoalId: string | null;
  wasWaiting: boolean;
  controller: AbortController;
  policyCheck?: () => boolean;
  worktreeCwd?: string;
  dialog?: {
    id: string;
    operationId: string;
    kind: "input" | "select" | "confirm";
    title: string;
    message: string;
    options: string[];
  };
  reply?: (value: unknown) => void;
  reject?: (error: Error) => void;
};

export type SavedGoalPrBinding = {
  sessionId: string;
  serviceEpoch: string;
  entryId: string;
  ref: string;
  expectedRevision?: number;
};
export interface WorkflowService {
  sessionId: string;
  serviceEpoch: string;
  handle(input: unknown, negotiated?: { goalManagementV1?: boolean }): Promise<unknown>;
  manageSavedGoal(
    params: SavedGoalControl,
    caller: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<unknown>;
  savedGoalPrCleanupRevision(binding: SavedGoalPrBinding): Promise<number | undefined>;
  forgetLegacyGoalFromHumanUi(id: string, caller: ExtensionContext): Promise<void>;
  reconcileVerifiedStoppedGoal(
    identity: Pick<DelegatedGoalChild, "taskId" | "childId" | "jobId" | "attempt"> & {
      entryId: string;
    },
    proof: DelegatedGoalStopProof,
  ): Promise<DelegatedGoals>;
  piAutoCoordinatorEnabled(): boolean;
  startReadyGoals(): Promise<void>;
  hasOperation(): boolean;
  refreshContext(ctx: ExtensionContext): void;
  dispose: RuntimeLifetime["stop"];
}

export let workflowService: WorkflowService | undefined;
export function installWorkflowService(service: WorkflowService): () => void {
  workflowService = service;
  Object.assign(globalThis, { __paeWorkflowsV1: service });
  return () => {
    if (workflowService !== service) return;
    workflowService = undefined;
    if (Object.getOwnPropertyDescriptor(globalThis, "__paeWorkflowsV1")?.value === service)
      Reflect.deleteProperty(globalThis, "__paeWorkflowsV1");
  };
}
