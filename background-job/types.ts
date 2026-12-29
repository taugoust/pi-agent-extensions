export type PaneIdentity = {
  socket: string;
  sessionId: string;
  windowId: string;
  serverPid: number;
  serverToken: string;
  paneId: string;
  panePid: number;
  paneToken?: string;
  created: string;
  controlToken?: string;
  job?: { pid: number; token: string };
};

export const JOB_SCHEMA_VERSION = 1 as const;
export const JOB_ID_PATTERN = /^job-[0-9a-f]{24}$/;

export type JobStatus =
  | "starting"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "unavailable";

export type JobMetadata = {
  schemaVersion: typeof JOB_SCHEMA_VERSION;
  id: string;
  name?: string;
  command: string;
  cwd: string;
  shell: string;
  createdAt: string;
  ownerPid: number;
  ownerToken?: string;
  pane?: PaneIdentity;
  sessionId?: string;
  childId?: string;
  infrastructure?: boolean;
  /** Supervisor-only verification evidence: never expire on ordinary output retrieval. */
  verification?: true;
  /** The command runs in this AgentSH session; the job's process is only its client. */
  supervised?: { sessionId: string; requestId: string; cwd: string; signal?: true };
  observed?: {
    pid: number;
    startToken: string;
    logPath: string;
    logDevice: number;
    logInode: number;
    /** The log is read through the AgentSH supervisor's read_file, never from the host. */
    supervised?: true;
  };
};

export type JobLaunch = {
  schemaVersion: typeof JOB_SCHEMA_VERSION;
  unit: string;
  invocationId?: string;
  outputPath: string;
  launchedAt: string;
  presentation?: import("../terminal/presentation.ts").TerminalPresentation;
} & TmuxViewer;

export type TmuxViewer =
  | { viewerSocketPath: string; paneId: string }
  | { viewerSocketPath?: undefined; paneId?: undefined };

export type JobProcess = {
  schemaVersion: typeof JOB_SCHEMA_VERSION;
  pid: number;
  startToken: string;
  startedAt: string;
};

export type JobResult = {
  schemaVersion: typeof JOB_SCHEMA_VERSION;
  status: "completed" | "failed" | "cancelled" | "lost";
  exitCode: number | null;
  signal?: string;
  finishedAt: string;
  reason?: string;
  /** Total output and how much of it arrived in the last second before exit. */
  output?: { bytes: number; finalSecondBytes: number; durationMs: number };
};

export type JobRecord = {
  metadata: JobMetadata;
  launch?: JobLaunch;
  result?: JobResult;
  status: JobStatus;
  observationError?: string;
  stall?: import("./progress.ts").JobStall;
};

export type OutputSnapshot = {
  text: string;
  truncated: boolean;
  source: "log" | "pane" | "none";
  matched?: number;
  selected?: true;
};
