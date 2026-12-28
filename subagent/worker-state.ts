import type { TuiWorkerEvent, TuiWorkerResponse } from "../shared/tui-worker-protocol.ts";
import type { VerificationRecord } from "../shared/verification-contract.ts";
import type { ContinuationBudget } from "./continuation-budget-machine.ts";

export type WorkerReceipt = { digest: string; response?: TuiWorkerResponse };
export type WorkerState = {
  version: 1;
  sequence: number;
  active: boolean;
  sealed: boolean;
  phase: "ready" | "running" | "settled" | "closing";
  receipts: Record<string, WorkerReceipt>;
  receiptFence?: string;
  cleanupSequences?: Partial<Record<"cancel" | "exit" | "prepare_reap", number>>;
  cleanupReceipts?: Partial<
    Record<
      "cancel" | "exit" | "prepare_reap",
      { key: string; digest: string; generation: number; response?: TuiWorkerResponse }
    >
  >;
  events: TuiWorkerEvent[];
  notificationStates?: Record<string, string>;
  lastReport?: string;
  lastOutcome?: string;
  reportOutcome?: string;
  reportWake?: true;
  waitingReport?: true;
  waitingJobIds?: string[];
  parentCancelledIdle?: true;
  turnsCancelled?: true;
  reapReservation?: string;
  verification?: VerificationRecord;
  verificationReport?: string;
  verificationQuarantine?: string;
  verificationBypasses?: Array<{
    workerEpoch: string;
    attempt: number;
    reason: string;
    at: string;
    requestId: string;
  }>;
  autoContinuation?: ContinuationBudget;
  jobCleanup?: { workerEpoch: string; artifact: string };
};
