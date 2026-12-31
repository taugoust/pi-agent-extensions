import type { JobStall, JobProgress } from "../background-job/progress.ts";
import type { GuidanceTarget } from "./guidance-contract.ts";

export type QuietUpdate = {
  kind: "job" | "subagent" | "watch" | "notification";
  id: string;
  state?: string;
  child_id?: string;
  job_id?: string;
  displayName?: string;
  message?: string;
  requires_guidance?: boolean;
  /** Steps Pi gives the parent for this update. Harness text, never the worker's. */
  owner_steps?: string;
  /** Worker report or note that wakes the parent without entering guidance. */
  wake_parent?: boolean;
  stall?: JobStall;
  stalled_jobs?: JobProgress[];
  /** Authenticated identity supplied only by the owning launch adapter. */
  guidance?: Omit<GuidanceTarget, "expectedRevision">;
  completion?: boolean;
  auto_reap?: boolean;
  /** Owning-controller idle decision, never model input. */
  admission_control?: {
    kind: "idle-decision" | "idle-decision-resolved";
    request_id: string;
    worker_epoch: string;
  };
  activity?: boolean;
  outcomes?: Array<{ child: number; task_id?: string; attempt?: number; state: string }>;
  through_sequence?: number;
  count?: number;
  overflow?: boolean;
};

export type QuietStateReceiptState = "recorded" | "queued" | "delivered" | "consumed";
export type QuietStateReceipt = {
  v: 1;
  key: string;
  revision: string;
  state: QuietStateReceiptState;
  at: number;
  update: QuietUpdate;
};
