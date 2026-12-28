export type VerificationGate = {
  command: string;
  timeoutMs?: number;
  output?: "json";
  schema?: Record<string, unknown>;
  verdict?: { path: string[]; equals: string | number | boolean | null };
};
export type VerificationIdentity = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
  runtimeId: string;
  cwd: string;
};
export type VerificationStatus =
  | "not-configured"
  | "checking"
  | "passed"
  | "failed"
  | "unavailable"
  | "interrupted"
  | "cancelled"
  | "timed-out"
  | "stale";
export type VerificationRun = {
  gate: VerificationGate;
  status: VerificationStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  jobId?: string;
  dispatchId?: string;
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
  structuredOutput?: unknown;
  businessVerdict?: boolean;
  workspaceBefore?: string;
  workspaceAfter?: string;
  dispatchState?: "not-dispatched" | "intent" | "observed" | "cleanup-pending" | "cleaned";
  evidenceCaptured?: boolean;
};
export type VerificationRecord = {
  version: 1;
  identity: VerificationIdentity;
  contract: string;
  status: VerificationStatus;
  runs: VerificationRun[];
};
