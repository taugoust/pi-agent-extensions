import type { AgentSHSupervisorProtocol } from "../shared/agentsh-mode.js";

export type JsonObject = Record<string, unknown>;

export type AgentSHActor = {
  kind: "parent" | "subagent" | "tool" | "extension";
  label?: string;
  subagent_id?: string;
  subagent_depth?: number;
  tool_call_id?: string;
  task?: string;
};

export type AgentSHWorkspaceRoot = {
  name?: string;
  real?: string;
  work?: string;
};

export type AgentSHNethelperLifecycle = {
  schema_version?: number;
  helper_kind?: string;
  lease_id?: string;
  unit_name?: string;
  soft_expires_at?: string;
  hard_expires_at?: string;
  soft_remaining_seconds?: number;
  hard_remaining_seconds?: number;
  binding_generation?: number;
  renewal_generation?: number;
  socket_live?: boolean;
  credential_source_live?: boolean;
  status?: string;
  terminal_reason?: string;
  last_checked_at?: string;
  [key: string]: unknown;
};

export type AgentSHNetworkEnforcement = {
  requested?: "none" | "best-effort" | "strict" | string;
  readiness?: "none" | "degraded" | "ready" | "active" | "failed" | string;
  status?: "none" | "degraded" | "ready" | "active" | "failed" | string;
  tier?: string;
  network_policy_enforced?: boolean;
  checked_at?: string;
  detail?: string;
  warning?: string;
  helper_lifecycle?: AgentSHNethelperLifecycle;
  [key: string]: unknown;
};

export type AgentSHSupervisorMetadata = {
  session_id?: string;
  sessionId?: string;
  protocol_version?: number;
  supervisor_sock?: string;
  supervisorSock?: string;
  worktree?: string;
  real_workspace?: string;
  workspace_mode?: string;
  virtual_root?: string;
  workspace_roots?: AgentSHWorkspaceRoot[];
  runtime_home?: string;
  runtime_tmp?: string;
  policy?: string;
  supported_ops?: string[];
  network_enforcement?: AgentSHNetworkEnforcement;
  networkEnforcement?: AgentSHNetworkEnforcement;
  network_enforcement_live?: boolean;
  network_enforcement_error?: string;
  command_timeout?: unknown;
  /** Whether exec_bash can run background commands on their own lane. */
  background_exec?: {
    supported?: unknown;
    max_concurrency?: unknown;
    reason?: unknown;
    /** Whether exec_bash/{request_id}/signal delivers SIGINT/SIGTERM without cancelling. */
    signal?: unknown;
  };
  /** Kinds that tools/request_approval accepts, such as "pane" and "process". */
  approvals?: { request_kinds?: unknown };
  /** Whether read_file accepts byte_offset and returns base64 byte ranges with file identity. */
  read_file?: {
    byte_range?: unknown;
    /** Whether byte mode honours expect_device/expect_inode. */
    expect_identity?: unknown;
    /** Whether byte mode grants and accepts read leases. */
    lease?: unknown;
    lease_max_ttl_ms?: unknown;
  };
  [key: string]: unknown;
};

/** Trusted host-helper transport credentials. Never include in tool results or guest requests. */
export type AgentSHTransportAuthentication = {
  socketPath: string;
  sessionId: string;
  generation?: number;
  incarnationId?: string;
  headers: Record<string, string>;
  /** Set by the Pi process for the host of its own Pi Auto VM. Helpers compare it. */
  ownedPiAutoGoalHost?: PiAutoGoalHostBinding;
};

/** The supervisor a Pi Auto Goal host belongs to, with a digest of its control token. */
export type PiAutoGoalHostBinding = {
  sessionId: string;
  socketPath: string;
  generation: number;
  incarnationId: string;
  tokenDigest: string;
};

export type AgentSHExecutionTarget = {
  kind: "local" | "ssh";
  cwd: string;
  remote?: string;
  displayName?: string;
};

export type AgentSHSupervisorStatus =
  | "inactive"
  | "starting"
  | "connecting"
  | "connected"
  | "pending"
  | "error";

export type AgentSHSupervisorSource =
  | "agentsh-env"
  | "agentsh-started"
  | "agentsh-approval-ui"
  | "mock"
  | "";

export type AgentSHSupervisorMessage = {
  id?: string;
  ok?: boolean;
  error?: string;
  event?: string;
  data?: unknown;
  result?: unknown;
  [key: string]: unknown;
};

export type AgentSHNormalizedExecFailure = {
  commandStarted?: boolean;
  dispatchState?: string;
  failureKind?: string;
  retryable?: boolean;
  code?: string;
  message?: string;
  policyRule?: string;
  queueDurationMs?: number;
  executionDurationMs?: number;
  source: "top-level" | "nested" | "legacy" | "transport";
};

export type AgentSHExecResult = {
  exitCode?: number | null;
  exit_code?: number | null;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
  stdout_truncated?: boolean;
  stdoutTruncated?: boolean;
  stdout_total_bytes?: number;
  stdoutTotalBytes?: number;
  normalizedFailure?: AgentSHNormalizedExecFailure;
  [key: string]: unknown;
};

export type AgentSHExecOptions = {
  cwd?: string;
  timeout?: number;
  timeout_ms?: number;
  persist_output_over_bytes?: number;
  persist_output_over_lines?: number;
  actor?: AgentSHActor;
  tool_call_id?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  onOutput?: (chunk: string, stream: "stdout" | "stderr") => void;
  signal?: AbortSignal;
};

export type AgentSHReadFileOptions = {
  offset?: number;
  limit?: number;
  /** Selects byte mode: read maxBytes from this byte offset, base64-encoded. */
  byteOffset?: number;
  /** Byte mode: AgentSH returns file_identity_changed instead of content for another file. */
  expectDevice?: number;
  expectInode?: number;
  /** Byte mode: request a read lease ({ttl_ms}) or present one ({token, fallback, ttl_ms}). */
  lease?: { ttl_ms?: number; token?: string; fallback?: "fail" | "approval" };
  maxBytes?: number;
  cwd?: string;
  actor?: AgentSHActor;
  signal?: AbortSignal;
};

export type AgentSHReadFileResult = {
  path?: string;
  real_path?: string;
  size?: number;
  truncated?: boolean;
  byte_truncated?: boolean;
  start_line?: number;
  end_line?: number;
  next_offset?: number;
  max_bytes?: number;
  encoding?: "utf-8" | "base64" | string;
  content?: string;
  /** Byte mode: the range read, whether it reached the end, and the file's identity. */
  byte_offset?: number;
  next_byte_offset?: number;
  eof?: boolean;
  device?: number;
  inode?: number;
  base64?: string;
  text?: string;
  details?: unknown;
  [key: string]: unknown;
};

export type AgentSHWriteFileOptions = {
  cwd?: string;
  actor?: AgentSHActor;
  signal?: AbortSignal;
};

export type AgentSHEdit = {
  oldText: string;
  newText: string;
};

export type AgentSHEditFileOptions = {
  cwd?: string;
  actor?: AgentSHActor;
  signal?: AbortSignal;
};

export type AgentSHSpawnSubagentOptions = {
  actor?: AgentSHActor;
  signal?: AbortSignal;
  onUpdate?: (message: AgentSHSupervisorMessage) => void;
};

export type AgentSHApprovalResolution = {
  decision: "approve" | "deny";
  scope?: "once" | "session";
  reason?: string;
  scope_kind?: string;
  scope_key?: string;
  scope_label?: string;
  scope_operation?: string;
  scope_path?: string;
  scope_rule?: string;
  scope_prefix?: boolean;
};

/**
 * A pane or process approval that AgentSH hosts (POST tools/request_approval). It reaches the
 * parent's approval relay from the parent and from AgentSH children alike, and is once-only.
 */
export type AgentSHApprovalRequest = {
  kind: "pane" | "process";
  /** At most 500 bytes. */
  summary: string;
  /** Everything the approval is bound to, including the pane or process start token. */
  subject: {
    tmux_socket?: string;
    pane_id?: string;
    pane_start?: string;
    command?: string;
    cwd?: string;
    title?: string;
    pid?: string;
    start_token?: string;
    cmdline?: string;
    log_path?: string;
  };
  actor?: AgentSHActor | Record<string, unknown>;
};

export type AgentSHApprovalRequestResult = {
  approved: boolean;
  /** The kind AgentSH approved, which must match the request. */
  kind?: string;
  approval_id?: string;
  reason?: string;
  /** The subject AgentSH approved; callers adopt only if it equals the one they sent. */
  subject?: Record<string, unknown>;
};

/** A watch's first read, which the user allowed, extended to the watch's later polls. */
export type AgentSHWatchReadGrant = {
  watchId: string;
  /** The tool call whose first read the user may have allowed. */
  toolCallId: string;
  path: string;
  realPath?: string;
  /** When the grant ends at the latest (epoch ms). Pi caps it at a day. */
  expiresAt?: number;
  /** The first read's file identity, as "device:inode". */
  identity: string;
  /** Whether the watch still runs; the grant ends when it doesn't. */
  active: () => boolean;
  /** The identity the watch expects now; undefined right after a rotation. */
  current: () => string | undefined;
};

export type DirenvRefreshState =
  | "no_envrc"
  | "not_allowed"
  | "loaded"
  | "unchanged"
  | "policy_denied"
  | "timed_out"
  | "invalid_output"
  | "unavailable";

export type DirenvRefreshResult = {
  state: DirenvRefreshState;
  set_count: number;
  unset_count: number;
  rejected_count: number;
  generation: number;
  duration_ms: number;
};

export type DirenvRefreshOptions = {
  cwd: string;
  actor?: { kind: "extension"; label?: string };
  signal?: AbortSignal;
};

export type AgentSHDirenvAPI = {
  refreshDirenv(options: DirenvRefreshOptions): Promise<DirenvRefreshResult>;
};

/** One native worker launched by this parent Pi under full AgentSH. */
export type AgentSHNativeChildRequest = {
  subagentId: string;
  requestId: string;
  depth: number;
  cwd: string;
};

/** Child env carries only the capability and supervisor identity, never the control token. */
export type AgentSHNativeChild = {
  cwd: string;
  env: Record<string, string>;
  revoke(): Promise<void>;
};

/** A Pi Auto VM Goal's route for its host egress approvals to this session. */
export type AgentSHGoalEgressApproval = {
  goalId: string;
  /** The routing token. Pass it in a private file, never in argv or a guest environment. */
  token: string;
  sessionId: string;
  supervisor: string;
};

export type AgentSHSubagentAdapter = {
  execute(
    toolCallId: string,
    params: JsonObject,
    signal: AbortSignal | undefined,
    onUpdate: ((partial: any) => void) | undefined,
    ctx: any,
  ): Promise<any>;
  detailsFailed(details: unknown): boolean;
  renderCall(args: any, theme: any): any;
  renderResult(result: any, options: any, theme: any): any;
};

export type AgentSHPiAPI = AgentSHDirenvAPI & {
  /** Publish the execution target selected by the SSH/target-routing extension. */
  setExecutionTarget(target: AgentSHExecutionTarget): void;
  getExecutionTarget(): AgentSHExecutionTarget | undefined;
  exec(
    command:
      | string
      | {
          command: string;
          cwd?: string;
          timeout_ms?: number;
          persist_output_over_bytes?: number;
          persist_output_over_lines?: number;
          actor?: AgentSHActor;
        },
    options?: AgentSHExecOptions,
  ): Promise<AgentSHExecResult>;
  readFile(path: string, options?: AgentSHReadFileOptions): Promise<AgentSHReadFileResult>;
  writeFile(path: string, content: string, options?: AgentSHWriteFileOptions): Promise<unknown>;
  editFile(path: string, edits: AgentSHEdit[], options?: AgentSHEditFileOptions): Promise<unknown>;
  spawnSubagent(params: JsonObject, options?: AgentSHSpawnSubagentOptions): Promise<unknown>;
  /** Full AgentSH only. Prepare and activate a fresh child capability for a native worker. */
  mintNativeChild(request: AgentSHNativeChildRequest): Promise<AgentSHNativeChild>;
  subagentAdapter?: AgentSHSubagentAdapter;
  /**
   * Full AgentSH top-level frontend only. Route a Pi Auto VM Goal's egress approvals to this
   * session. Undefined when this AgentSH has no such endpoint.
   */
  createGoalEgressApproval?(goalId: string): Promise<AgentSHGoalEgressApproval | undefined>;
  /** End a Goal's egress approval route. A missing route is already revoked. */
  revokeGoalEgressApproval?(goalId: string): Promise<void>;
  resolveApproval(approvalId: string, resolution: AgentSHApprovalResolution): Promise<unknown>;
  /** Ask AgentSH for a pane or process approval and wait for the answer. */
  requestApproval(
    request: AgentSHApprovalRequest,
    options?: { signal?: AbortSignal },
  ): Promise<AgentSHApprovalRequestResult>;
  /**
   * Let later polls of a watch read the file whose first read the user allowed in the watch's
   * tool call. Polls carry the watch ID as their tool call ID. Returns false without such a read.
   */
  grantWatchReads(grant: AgentSHWatchReadGrant): boolean;
  endWatchReads(watchId: string): void;
  /**
   * Resolve a control-plane, real-workspace, shadow-worktree, or relative path to the
   * supervisor-visible path. Execution cwd resolution first selects the fixed remote or active
   * target cwd, falling back to the supplied caller path and then the session default.
   */
  toSupervisorPath(path: string, cwd?: string, purpose?: "file" | "execution-cwd"): string;
  getSupervisorMetadata(): AgentSHSupervisorMetadata | undefined;
  /** Internal trusted host helpers only; never expose this value to a model or guest command. */
  getSupervisorTransportAuthentication?(): AgentSHTransportAuthentication;
  /** The Pi Auto VM this Pi process hosts, if the token is its parent control token. */
  piAutoGoalHostBinding?(token: string): PiAutoGoalHostBinding | undefined;
  getSupervisorState(): {
    configured: boolean;
    active: boolean;
    protocol: AgentSHSupervisorProtocol;
    status: AgentSHSupervisorStatus;
    source: AgentSHSupervisorSource;
    socketPath: string;
    sessionId: string;
    metadata?: AgentSHSupervisorMetadata;
    lastError?: string;
  };
};

declare global {
  // Shared, discipline-based API installed by the trusted sandbox extension.
  // eslint-disable-next-line no-var
  var __AGENTSH_PI__: AgentSHPiAPI | undefined;
}
