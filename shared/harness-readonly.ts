import type { ToolPresentation, ToolPresentationArguments } from "./tool-presentation.ts";
import type { ReadUnchanged } from "./read-revision.ts";
/**
 * Cross-extension contract for the Paseo read-only harness dashboard.
 * This surface is observation only: no control, reconciliation, adoption,
 * acknowledgement, or cleanup operations are represented here.
 */
export const HARNESS_READONLY_KEY = "__paeHarnessReadOnlyV1";
export const HARNESS_READONLY_PROTOCOL = 1 as const;

export type ReadonlyState = "available" | "unavailable" | "unsupported";
export type ReadonlyPage<T> = {
  protocol: typeof HARNESS_READONLY_PROTOCOL;
  revision: string;
  state: ReadonlyState;
  /** Exact Pi session that owns this snapshot. */
  sessionId: string;
  items: T[];
  /** Timestamp for the underlying snapshot, not the time this response was sent. */
  lastUpdated: string | null;
  /** True when data is a retained snapshot rather than a live observation. */
  stale: boolean;
  /** Opaque pagination token; callers must pass it back unchanged. */
  nextCursor?: string;
  message?: string;
};

export type ReadonlyDetail<T> = {
  protocol: typeof HARNESS_READONLY_PROTOCOL;
  state: ReadonlyState;
  sessionId: string;
  item?: T;
  lastUpdated: string | null;
  stale: boolean;
  message?: string;
};

export type ReadonlyJob = {
  jobId: string;
  status:
    | "starting"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "lost"
    | "unavailable"
    | "unknown";
  name?: string;
  createdAt: string;
  updatedAt: string | null;
  /** Observation-only adopted PID/log jobs remain explicitly labeled. */
  observationOnly: boolean;
  /** Verified retained native-worker ancestry; observation only. */
  fromSubagent?: boolean;
};

export type ReadonlyJobOutput = {
  jobId: string;
  text: string;
  truncated: boolean;
  source: "log" | "pane" | "none";
  lastUpdated: string | null;
  stale: boolean;
};

export type ReadonlySubagentTask = {
  /** Stable task identifier; use for task-specific report lookup. */
  taskId: string;
  /** Public native-worker navigation identity; never a capability. */
  childId: string;
  groupId: string;
  runtimeId: string | null;
  attempt: number;
  status:
    | "pending"
    // Launch in progress: the launch record is held and the worker is not yet confirmed running.
    | "launching"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "skipped"
    | "lost"
    | "unknown";
  /** Pane cleanup lifecycle, independent of task execution status. */
  reaped?: boolean;
  title: string;
  summary?: string;
  kind?: "subagent";
  needsAttention?: boolean;
  /** Commands the harness runs to verify this worker's delivery, with their last result. */
  checks?: ReadonlyTaskCheck[];
  lastUpdated: string | null;
  stale: boolean;
};

export type ReadonlyTaskCheck = {
  command: string;
  /** Last result, or "not-run" before verification first runs. */
  status:
    | "not-run"
    | "checking"
    | "passed"
    | "failed"
    | "unavailable"
    | "interrupted"
    | "cancelled"
    | "timed-out"
    | "stale";
  exitCode: number | null;
  finishedAt: string | null;
};

export type ReadonlyTaskReport = {
  taskId: string;
  childId: string;
  groupId: string;
  runtimeId: string | null;
  attempt: number;
  /** Bounded answer-only text, never diagnostics or raw session/state data. */
  text: string;
  truncated: boolean;
  lastUpdated: string | null;
  stale: boolean;
};

type ReadonlyListInput = {
  sessionId: string;
  limit?: number;
  cursor?: string;
  previousRevision?: string;
};
type ReadonlyList<T> = {
  (input: ReadonlyListInput & { previousRevision?: never }): Promise<ReadonlyPage<T>>;
  (input: ReadonlyListInput): Promise<ReadonlyPage<T> | ReadUnchanged>;
};

/** Explicit owner-session scoped read methods. Limits: 1..50; output/report <= 48 KiB. */
export type HarnessReadOnlyJobs = {
  protocol: typeof HARNESS_READONLY_PROTOCOL;
  sessionId: string;
  list: ReadonlyList<ReadonlyJob>;
  /** Own active log watches. Read independently of job-list revisions. */
  watches?(input: {
    sessionId: string;
  }): Promise<Array<{ watchId: string; name: string; logPath?: string }>>;
  output(input: {
    sessionId: string;
    jobId: string;
    maxBytes?: number;
  }): Promise<ReadonlyDetail<ReadonlyJobOutput>>;
};

export type HarnessReadOnlySubagents = {
  protocol: typeof HARNESS_READONLY_PROTOCOL;
  sessionId: string;
  list: ReadonlyList<ReadonlySubagentTask>;
  report(input: {
    sessionId: string;
    taskId: string;
    maxBytes?: number;
  }): Promise<ReadonlyDetail<ReadonlyTaskReport>>;
  /**
   * Internal bridge linkage only; the returned file reference is owner-validated and is not a
   * public RPC route.
   */
  sessionSource?(input: {
    sessionId: string;
    taskId: string;
    childId: string;
    attempt: number;
    runtimeId?: string | null;
  }): Promise<{
    taskId: string;
    childId: string;
    groupId: string;
    attempt: number;
    runtimeId: string | null;
    sessionFile: string;
    status: "running" | "completed" | "failed" | "cancelled" | "lost";
    reaped?: boolean;
    title?: string;
    cwd?: string;
  }>;
  independentSource?(input: {
    sessionId: string;
    taskId: string;
    childId: string;
    attempt: number;
    runtimeId: string | null;
  }): Promise<unknown>;
  conversation?(input: {
    sessionId: string;
    taskId: string;
    childId: string;
    attempt: number;
    runtimeId: string | null;
    cursor?: number;
  }): Promise<
    ReadonlyDetail<{
      taskId: string;
      childId: string;
      groupId: string;
      attempt: number;
      runtimeId: string | null;
      messages: Array<{
        id: string;
        role: "user" | "assistant" | "tool" | "parent";
        text: string;
        truncated?: boolean;
        parts?: Array<
          | { type: "text"; text: string }
          | {
              type: "toolCall";
              id: string;
              name: string;
              arguments: unknown;
              toolArguments?: ToolPresentationArguments;
              status?: "completed" | "failed" | "unknown";
              result?: string;
              toolPresentation?: ToolPresentation;
              resultFormat?: "text";
            }
        >;
        toolPresentation?: ToolPresentation;
        resultFormat?: "text";
        toolCallId?: string;
        toolName?: string;
        status?: "completed" | "failed" | "unknown";
      }>;
      truncated: boolean;
      lastUpdated: string;
      nextCursor?: number;
      execution?: "running" | "completed" | "failed" | "cancelled" | "lost";
      liveText?: string;
      liveSequence?: number;
      liveEvents?: Array<{
        sequence: number;
        kind: "tool_start" | "tool_end";
        toolCallId: string;
        name: string;
        status?: "running" | "completed" | "failed";
        arguments?: unknown;
        toolArguments?: ToolPresentationArguments;
        result?: string;
        toolPresentation?: ToolPresentation;
        resultFormat?: "text";
      }>;
    }>
  >;
};

/** Lifetime-owned registry published by the supplying extensions. */
export type HarnessReadOnlyRegistry = {
  protocol: typeof HARNESS_READONLY_PROTOCOL;
  jobs?: HarnessReadOnlyJobs;
  subagents?: HarnessReadOnlySubagents;
};

export const harnessReadOnly: HarnessReadOnlyRegistry = {
  protocol: HARNESS_READONLY_PROTOCOL,
};
export function harnessReadOnlyRegistry(): HarnessReadOnlyRegistry | undefined {
  return harnessReadOnly.jobs || harnessReadOnly.subagents ? harnessReadOnly : undefined;
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
  fromEnd = false,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  let selected = fromEnd ? bytes.subarray(-maxBytes) : bytes.subarray(0, maxBytes);
  let decoded = "";
  while (selected.length) {
    try {
      decoded = new TextDecoder("utf-8", { fatal: true }).decode(selected);
      break;
    } catch {
      selected = fromEnd ? selected.subarray(1) : selected.subarray(0, -1);
    }
  }
  return { text: decoded, truncated: true };
}

export function assertReadonlySession(service: { sessionId: string }, sessionId: string): void {
  if (!sessionId || service.sessionId !== sessionId) {
    throw new Error("Read-only harness service is unavailable for this Pi session");
  }
}
