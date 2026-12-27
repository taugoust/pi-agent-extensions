import type { TaskOutcomeSummary } from "./outcome.ts";

export type BackgroundSubagentStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost";
export type BackgroundSubagentBackend = "native" | "agentsh";
export type BackgroundSubagentChildStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "lost";
export type BackgroundSubagentChildDescriptor = {
  childId?: string;
  taskId?: string;
  label: string;
  task?: string;
  cleanupWorktreesOnReap?: boolean;
};
export type BackgroundSubagentChildProgress = Omit<BackgroundSubagentChildDescriptor, "childId"> & {
  childId?: string;
  child: number;
  status: BackgroundSubagentChildStatus;
};
export type BackgroundSubagentChild = BackgroundSubagentChildProgress & { updatedAt: string };
export type BackgroundSubagentArtifact = {
  child: number;
  childId?: string;
  label: string;
  bytes: number;
  totalBytes: number;
  complete: boolean;
  sha256: string;
};
export type BackgroundSubagentRecord = {
  schemaVersion: 3;
  id: string;
  sessionId: string;
  backend: BackgroundSubagentBackend;
  mode: "single" | "parallel" | "chain";
  summary: string;
  children?: BackgroundSubagentChildDescriptor[];
  createdAt: string;
  updatedAt: string;
  ownerPid: number;
  ownerStartToken: string;
  status: BackgroundSubagentStatus;
  latest: string;
  result?: string;
  artifacts?: BackgroundSubagentArtifact[];
  taskOutcomes?: TaskOutcomeSummary[];
  error?: string;
};
export type BackgroundSubagentNotificationState = {
  idlePending: Set<string>;
  idleInFlight: Set<string>;
  deliveryClaims: Map<string, symbol>;
  consumed: Set<string>;
  consumptionPending: Set<string>;
};
