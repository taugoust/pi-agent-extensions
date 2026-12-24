/**
 * Shared authenticated control contract for native workers. TUI workers retain
 * tmux placement; rpc-headless foreground workers deliberately have none. RPC
 * process launch remains a trusted-launcher responsibility, while this protocol
 * provides the child-hosted control socket and durable receipts/interactions.
 */
import type { GuidanceBinding } from "../subagent/guidance.ts";

export const TUI_WORKER_PROTOCOL = 1 as const;
export const TUI_WORKER_MAX_FRAME_BYTES = 128 * 1024;
export const TUI_WORKER_MAX_MESSAGE_BYTES = 64 * 1024;
export const TUI_WORKER_MANIFEST_ENV = "PI_TUI_WORKER_MANIFEST";
/** Trusted launcher-set fields shared with topology/Paseo discovery. No secrets. */
export const TUI_WORKER_DISCOVERY_ENV = {
  ownerSessionId: "PI_HARNESS_PARENT_SESSION_ID",
  taskId: "PI_HARNESS_TASK_ID",
  groupId: "PI_HARNESS_GROUP_ID",
  childId: "PI_HARNESS_CHILD_ID",
  attempt: "PI_HARNESS_ATTEMPT",
  runtimeId: "PI_HARNESS_RUNTIME_ID",
  controlSocket: "PI_HARNESS_CONTROL_SOCKET",
} as const;

/** Resolve from the actual calling agent, never tmux's currently focused pane. */
export type TuiWorkerPlacement = {
  socketPath: string;
  serverEpoch: string;
  sessionId: string;
  windowId: string;
  paneId: string;
  ownershipNonce: string;
};

/** Private discovery data: never include controlToken in tool results or logs. */
type TuiWorkerManifestBase = {
  protocol: typeof TUI_WORKER_PROTOCOL;
  ownerSessionId: string;
  taskId: string;
  runtimeId: string;
  groupId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
  controlSocket: string;
  controlToken: string;
  /** Separate operator channel verifies this hash; generic control never does. */
  operatorCapabilityHash?: string;
  launchMode?: "guard-only" | "none" | "pi-auto-controller" | "agentsh-child";
  foregroundOwner?: { pid: number; token: string };
  acceptance?: string[];
  acceptanceRevision?: number;
  verification?: import("../subagent/acceptance.ts").VerificationGate[];
  tools?: string[];
  /** Trusted profile policy; absent in legacy manifests and therefore false. */
  cleanupWorktreesOnReap?: boolean;
  /** Trusted policy for launches made BY this worker, independently of Goals. */
  automaticWorktrees?: boolean;
  worktreeIdentity?: import("./worker-worktree-context.ts").WorktreeIdentity;
  /** Physical launch-time effective checkout identity; absent only in legacy manifests. */
  activityCwd?: string;
  /** Launch host identity qualifies pane PID/start tokens against reboot and namespace reuse. */
  processBootId?: string;
  processPidNamespace?: string;
  sessionFile: string;
  /** Private optional Goal binding on an otherwise ordinary managed worker. */
  assignedGoal?: import("../subagent/managed-goal.ts").ManagedGoalAssignment;
  /** Immutable host wrapper and repository snapshot for a retained pi-auto Goal. */
  piAutoGoal?: {
    workerExecutable: string;
    manifestPath: string;
    /** Absolute launch-time PI_AUTO_STATE_DIR, shared by launch/status/recovery. */
    stateDirectory: string;
    /** Required on new launches, absent only on legacy untracked attempts. */
    resourceRecordVersion?: 1;
    resourceRecordPath?: string;
    /** Exact authenticated journal and raw manifest selected for this resumed Draft. */
    priorResourceRecordPath?: string;
    priorManifestPath?: string;
    /** Raw continuation key copied from a trusted exact prior Draft receipt. */
    resumeDraftId?: string;
    /** Original Goal-lifetime host pins; never included in the guest-facing pi-auto manifest. */
    originBindings?: import("../workflows/delegated-goals.ts").GoalOriginBinding[];
    repositoryBindings: Array<{
      name: string;
      repository: string;
      assigned_branch: string;
      baseline_commit: string;
      forgeRepository?: string;
    }>;
  };
};
export type TuiWorkerManifest = TuiWorkerManifestBase &
  (
    | {
        execution: "rpc-headless";
        presentation: "headless-foreground";
        placement?: never;
        processPid: number;
        processToken: string;
        runtimePid?: number;
        runtimeProcessToken?: string;
        fifoPath: string;
        panePid?: never;
        paneProcessToken?: never;
      }
    | {
        execution?: "tmux";
        presentation: "foreground-staged" | "background";
        placement: TuiWorkerPlacement;
        panePid?: number;
        paneProcessToken?: string;
        processPid?: never;
        processToken?: never;
        fifoPath?: never;
      }
  );

export type TuiPlacedWorkerManifest = Extract<TuiWorkerManifest, { placement: TuiWorkerPlacement }>;
export type HeadlessWorkerManifest = Extract<TuiWorkerManifest, { execution: "rpc-headless" }>;

export type TuiWorkerIdentity = Pick<
  TuiWorkerManifest,
  "ownerSessionId" | "taskId" | "runtimeId" | "groupId" | "childId" | "attempt" | "workerEpoch"
>;

export type TuiWorkerJobParams = {
  action:
    | "list"
    | "status"
    | "output"
    | "yield"
    | "cancel"
    | "reap"
    | "watches"
    | "events"
    | "ack"
    | "unwatch";
  job_id?: string;
  watch_id?: string;
  limit?: number;
  lines?: number;
  after_sequence?: number;
  through_sequence?: number;
};
/** Existing-job control only. No shell, start/adopt, foreign session, or scope override. */
export function parseTuiWorkerJobParams(value: unknown): TuiWorkerJobParams {
  const data = object(value);
  const fields: Record<string, [string[], string[]]> = {
    list: [[], ["limit"]],
    status: [["job_id"], []],
    output: [["job_id"], ["lines"]],
    yield: [[], ["job_id"]],
    cancel: [["job_id"], []],
    reap: [["job_id"], []],
    watches: [[], []],
    events: [["watch_id"], ["after_sequence"]],
    ack: [["watch_id", "through_sequence"], []],
    unwatch: [["watch_id"], []],
  };
  const action = text(data.action, 32);
  if (!Object.hasOwn(fields, action)) throw new Error("Unsupported local job control action");
  const [required, optional] = fields[action];
  exactKeys(data, ["action", ...required, ...optional.filter((key) => Object.hasOwn(data, key))]);
  if (data.job_id !== undefined) text(data.job_id, 64, /^job-[a-f0-9]{24}$/);
  if (data.watch_id !== undefined) text(data.watch_id, 64, /^watch-[a-f0-9]{24}$/);
  for (const [key, min, max] of [
    ["limit", 1, 50],
    ["lines", 1, 2000],
    ["after_sequence", 0, Number.MAX_SAFE_INTEGER],
    ["through_sequence", 0, Number.MAX_SAFE_INTEGER],
  ] as const) {
    if (data[key] !== undefined && integer(data[key], min) > max) throw new Error(`Invalid ${key}`);
  }
  return { ...data } as TuiWorkerJobParams;
}

export type TuiWorkerOperation =
  /** Internal authenticated handshake; not exposed through the model tool schema. */
  | { operation: "capabilities" }
  | { operation: "status" }
  | { operation: "receipt"; targetRequestId: string }
  | { operation: "events"; afterSequence: number }
  | {
      operation: "prompt";
      mode: "steer" | "follow_up" | "interrupt";
      message: string;
      acknowledgment?: "enqueue";
    }
  /** Parent-panel user input; not exposed in model tool parameters. */
  | { operation: "user_prompt"; message: string }
  | { operation: "cancel"; idleOnly?: true; cleanupGeneration?: number }
  | { operation: "compact" }
  | { operation: "verify" }
  | {
      operation: "amend_acceptance";
      expectedRevision: number;
      revision: number;
      criteria: string[];
      reason: string;
    }
  /** Ends an idle worker's process without reaping it. Its records stay for resume and reap. */
  | { operation: "exit"; cleanupGeneration?: number }
  | { operation: "jobs"; params: TuiWorkerJobParams }
  // prepare_reap reserves input while the child controller preserves/cleans
  // owned terminal jobs, then seals the boundary before a launcher removes the
  // verified pane. It must reject a busy child; cancel is never implicit.
  | { operation: "prepare_reap"; force?: boolean; reason?: string; cleanupGeneration?: number }
  | { operation: "promote"; placement: TuiWorkerPlacement }
  /** A restarted owner hands a live worker a fresh guidance socket and token. */
  | { operation: "rebind_guidance"; binding: GuidanceBinding }
  | {
      operation: "respond_interaction";
      interactionId: string;
      answer: import("./foreground-tasks.ts").TaskInteractionAnswer;
    }
  | {
      operation: "idle_decision";
      decisionRequestId: string;
      choice: "ignore" | "compact" | "cancel";
    }
  /** Main's completion for a job it runs for this worker. Delivered like a local completion. */
  | { operation: "job_completion"; jobId: string; state: string; message: string };

export type TuiWorkerRequest = TuiWorkerIdentity &
  TuiWorkerOperation & {
    protocol: typeof TUI_WORKER_PROTOCOL;
    requestId: string;
    token: string;
  };

export type TuiWorkerResponse = {
  protocol: typeof TUI_WORKER_PROTOCOL;
  requestId: string;
  workerEpoch: string;
} & (
  | { ok: true; receipt: "queued" | "accepted" | "applied"; sequence: number; data?: unknown }
  | {
      ok: false;
      code:
        | "unauthorized"
        | "stale"
        | "invalid"
        | "busy"
        | "sealed"
        | "ambiguous"
        | "unavailable"
        | "compact_failed"
        | "interrupt_incomplete"
        | "cleanup_failed"
        | "verification_cleanup_incomplete";
      message: string;
      receipt?: "failed";
      data?:
        | { abortRequested: true; replacementDispatched: false }
        | { worktreeCleanupFailure: string };
    }
);

export type TuiWorkerEvent = {
  protocol: typeof TUI_WORKER_PROTOCOL;
  workerEpoch: string;
  sequence: number;
  timestamp: string;
  kind:
    | "ready"
    | "running"
    | "prompt_queued"
    | "settled"
    | "verification_settled"
    | "notification"
    | "outcome"
    | "cancelled"
    | "closing"
    | "interaction_pending"
    | "interaction_resolved"
    | "interaction_cancelled"
    | "idle_decision_pending"
    | "idle_decision_resolved"
    | "idle_decision_cancelled"
    | "idle_decision_skipped"
    | "conversation_tool_start"
    | "conversation_tool_end"
    | "publication_ready";
  data?: unknown;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected protocol object");
  return value as Record<string, unknown>;
}
function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  if (
    Object.keys(value).some((key) => !keys.includes(key)) ||
    keys.some((key) => !Object.hasOwn(value, key))
  ) {
    throw new Error("Unexpected or missing protocol field");
  }
}
function text(value: unknown, maximum: number, pattern?: RegExp): string {
  if (
    typeof value !== "string" ||
    !value ||
    Buffer.byteLength(value, "utf8") > maximum ||
    value.includes("\0") ||
    (pattern && !pattern.test(value))
  )
    throw new Error("Invalid protocol string");
  return value;
}
function integer(value: unknown, minimum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum)
    throw new Error("Invalid protocol integer");
  return value as number;
}

export function parseTuiWorkerPlacement(value: unknown): TuiWorkerPlacement {
  const data = object(value);
  exactKeys(data, [
    "socketPath",
    "serverEpoch",
    "sessionId",
    "windowId",
    "paneId",
    "ownershipNonce",
  ]);
  return {
    socketPath: text(data.socketPath, 4096, /^\//),
    serverEpoch: text(data.serverEpoch, 128, /^[a-zA-Z0-9:._-]+$/),
    sessionId: text(data.sessionId, 64, /^\$[0-9]+$/),
    windowId: text(data.windowId, 64, /^@[0-9]+$/),
    paneId: text(data.paneId, 64, /^%[0-9]+$/),
    ownershipNonce: text(data.ownershipNonce, 64, /^[a-f0-9]{64}$/),
  };
}

/** Validate only shape; caller must authenticate BEFORE disclosing worker state. */
export function parseTuiWorkerRequest(value: unknown): TuiWorkerRequest {
  const data = object(value);
  const base = [
    "protocol",
    "requestId",
    "token",
    "ownerSessionId",
    "taskId",
    "runtimeId",
    "groupId",
    "childId",
    "attempt",
    "workerEpoch",
    "operation",
  ];
  const fields: Record<string, string[]> = {
    capabilities: [],
    status: [],
    receipt: ["targetRequestId"],
    events: ["afterSequence"],
    prompt: ["mode", "message"],
    user_prompt: ["message"],
    cancel: [],
    compact: [],
    verify: [],
    amend_acceptance: ["expectedRevision", "revision", "criteria", "reason"],
    exit: [],
    jobs: ["params"],
    prepare_reap: [],
    promote: ["placement"],
    rebind_guidance: ["binding"],
    respond_interaction: ["interactionId", "answer"],
    idle_decision: ["decisionRequestId", "choice"],
    job_completion: ["jobId", "state", "message"],
  };
  const operation = text(data.operation, 32);
  if (!Object.hasOwn(fields, operation)) throw new Error("Unknown worker operation");
  const optionalFields =
    operation === "prepare_reap"
      ? ["force", "reason", "cleanupGeneration"].filter((key) => Object.hasOwn(data, key))
      : operation === "cancel"
        ? ["idleOnly", "cleanupGeneration"].filter((key) => Object.hasOwn(data, key))
        : operation === "exit" && Object.hasOwn(data, "cleanupGeneration")
          ? ["cleanupGeneration"]
          : operation === "prompt" && Object.hasOwn(data, "acknowledgment")
            ? ["acknowledgment"]
            : [];
  exactKeys(data, [
    ...base,
    ...fields[operation].filter((key) => !optionalFields.includes(key)),
    ...optionalFields,
  ]);
  if (data.protocol !== TUI_WORKER_PROTOCOL) throw new Error("Unsupported worker protocol");
  const identity = {
    protocol: TUI_WORKER_PROTOCOL,
    requestId: text(data.requestId, 128, /^[a-zA-Z0-9._:-]+$/),
    token: text(data.token, 64, /^[a-f0-9]{64}$/),
    ownerSessionId: text(data.ownerSessionId, 512),
    taskId: text(data.taskId, 128, /^[a-zA-Z0-9._:-]+$/),
    runtimeId: text(data.runtimeId, 128, /^[a-zA-Z0-9._:-]+$/),
    groupId: text(data.groupId, 64, /^subagent-job-[a-f0-9]{24}$/),
    childId: text(data.childId, 64, /^subagent-child-[a-f0-9]{24}$/),
    attempt: integer(data.attempt, 1),
    workerEpoch: text(data.workerEpoch, 64, /^[a-f0-9]{32}$/),
  };
  if (
    data.cleanupGeneration !== undefined &&
    ["cancel", "exit", "prepare_reap"].includes(operation) &&
    !new RegExp(`^cleanup-${operation}-[1-9][0-9]*:[a-f0-9]{24}$`).test(identity.requestId)
  )
    throw new Error("Cleanup generation must be bound to its request identity");
  switch (operation) {
    case "capabilities":
    case "status":
      return { ...identity, operation };
    case "jobs":
      return { ...identity, operation, params: parseTuiWorkerJobParams(data.params) };
    case "receipt":
      return {
        ...identity,
        operation,
        targetRequestId: text(data.targetRequestId, 128, /^[a-zA-Z0-9._:-]+$/),
      };
    case "events":
      return { ...identity, operation, afterSequence: integer(data.afterSequence, 0) };
    case "user_prompt": {
      const message = text(data.message, TUI_WORKER_MAX_MESSAGE_BYTES);
      if (!message.trim()) throw new Error("Empty prompt");
      return { ...identity, operation, message };
    }
    case "prompt": {
      const mode = data.mode;
      if (mode !== "steer" && mode !== "follow_up" && mode !== "interrupt")
        throw new Error("Invalid prompt mode");
      const message = text(data.message, TUI_WORKER_MAX_MESSAGE_BYTES);
      if (!message.trim()) throw new Error("Empty prompt");
      if (data.acknowledgment !== undefined && data.acknowledgment !== "enqueue")
        throw new Error("Invalid prompt acknowledgment mode");
      return {
        ...identity,
        operation,
        mode,
        message,
        ...(data.acknowledgment === undefined ? {} : { acknowledgment: "enqueue" as const }),
      };
    }
    case "promote":
      return { ...identity, operation, placement: parseTuiWorkerPlacement(data.placement) };
    case "rebind_guidance":
      return { ...identity, operation, binding: parseGuidanceBinding(data.binding) };
    case "job_completion": {
      const jobId = text(data.jobId, 64, /^job-[0-9a-f]{24}$/);
      const state = text(data.state, 32);
      const message = text(data.message, 8192);
      return { ...identity, operation, jobId, state, message };
    }
    case "idle_decision": {
      const decisionRequestId = text(data.decisionRequestId, 128, /^idle:[a-f0-9]{32}$/);
      const choice = data.choice;
      if (choice !== "ignore" && choice !== "compact" && choice !== "cancel")
        throw new Error("Invalid idle decision");
      return { ...identity, operation, decisionRequestId, choice };
    }
    case "respond_interaction": {
      const interactionId = text(data.interactionId, 128, /^[a-zA-Z0-9._:-]+$/);
      const answer = data.answer as any;
      if (
        !answer ||
        !["permission", "questionnaire", "background_job"].includes(answer.kind) ||
        typeof answer.cancelled !== "boolean" ||
        Buffer.byteLength(JSON.stringify(answer)) > 24 * 1024
      )
        throw new Error("Invalid interaction answer");
      return { ...identity, operation, interactionId, answer };
    }
    case "prepare_reap": {
      if (data.cleanupGeneration !== undefined) integer(data.cleanupGeneration, 1);
      if (data.force !== undefined && typeof data.force !== "boolean")
        throw new Error("force must be boolean");
      if (data.reason !== undefined) text(data.reason, 1000);
      if (data.force === true && !String(data.reason ?? "").trim())
        throw new Error("Forced reap requires a reason");
      if (data.force !== true && data.reason !== undefined)
        throw new Error("reason requires force: true");
      return {
        ...identity,
        operation,
        ...(data.force !== undefined ? { force: data.force } : {}),
        ...(data.force === true ? { reason: String(data.reason) } : {}),
        ...(data.cleanupGeneration === undefined
          ? {}
          : { cleanupGeneration: integer(data.cleanupGeneration, 1) }),
      };
    }
    case "amend_acceptance": {
      const criteria = data.criteria;
      if (
        !Number.isSafeInteger(data.expectedRevision) ||
        (data.expectedRevision as number) < 1 ||
        !Number.isSafeInteger(data.revision) ||
        data.revision !== (data.expectedRevision as number) + 1 ||
        !Array.isArray(criteria) ||
        criteria.length < 1 ||
        criteria.length > 16 ||
        criteria.some(
          (criterion) =>
            typeof criterion !== "string" ||
            !criterion.trim() ||
            Buffer.byteLength(criterion) > 500,
        ) ||
        new Set(criteria).size !== criteria.length
      )
        throw new Error("Invalid acceptance amendment revision or criteria");
      const reason = text(data.reason, 1000);
      if (!reason.trim()) throw new Error("Acceptance amendment requires a reason");
      return {
        ...identity,
        operation,
        expectedRevision: data.expectedRevision as number,
        revision: data.revision as number,
        criteria: [...criteria] as string[],
        reason,
      };
    }
    case "exit":
      return {
        ...identity,
        operation,
        ...(data.cleanupGeneration === undefined
          ? {}
          : { cleanupGeneration: integer(data.cleanupGeneration, 1) }),
      };
    case "compact":
    case "verify":
      return { ...identity, operation };
    case "cancel":
      if (data.idleOnly !== undefined && data.idleOnly !== true)
        throw new Error("idleOnly must be true when provided");
      return {
        ...identity,
        operation,
        ...(data.idleOnly ? { idleOnly: true } : {}),
        ...(data.cleanupGeneration === undefined
          ? {}
          : { cleanupGeneration: integer(data.cleanupGeneration, 1) }),
      };
    default:
      throw new Error("Unknown worker operation");
  }
}

/** Shape check only. The worker checks that the scope names itself. */
function parseGuidanceBinding(value: any): GuidanceBinding {
  if (!value || typeof value !== "object") throw new Error("Invalid guidance binding");
  exactKeys(value, ["socket", "token", "scope"]);
  const socket = text(value.socket, 1024);
  const token = text(value.token, 64, /^[a-f0-9]{64}$/);
  if (!value.scope || typeof value.scope !== "object") throw new Error("Invalid guidance scope");
  const scope = structuredClone(value.scope);
  for (const key of ["ownerSessionId", "ownerRuntimeEpoch", "taskId", "childId", "workerEpoch"])
    text(scope[key], 512);
  integer(scope.attempt, 1);
  if (scope.goalId !== undefined) text(scope.goalId, 512);
  return { socket, token, scope };
}

/** One bounded JSONL frame. Framing/backpressure is a transport responsibility. */
export function decodeTuiWorkerRequest(frame: Buffer): TuiWorkerRequest {
  if (frame.length > TUI_WORKER_MAX_FRAME_BYTES) throw new Error("Worker frame exceeds limit");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(frame);
  return parseTuiWorkerRequest(JSON.parse(source));
}

/** Public discovery view cannot accidentally serialize the bearer capability. */
export function publicTuiWorkerManifest(
  manifest: TuiWorkerManifest,
): Omit<TuiWorkerManifest, "controlToken" | "operatorCapabilityHash"> {
  // Explicit allow-list: a future private capability field must not leak merely
  // because it was added to the manifest schema.
  return structuredClone({
    protocol: manifest.protocol,
    ownerSessionId: manifest.ownerSessionId,
    taskId: manifest.taskId,
    runtimeId: manifest.runtimeId,
    groupId: manifest.groupId,
    childId: manifest.childId,
    attempt: manifest.attempt,
    workerEpoch: manifest.workerEpoch,
    controlSocket: manifest.controlSocket,
    sessionFile: manifest.sessionFile,
    ...(manifest.placement ? { placement: manifest.placement } : {}),
    presentation: manifest.presentation,
    execution: manifest.execution,
    launchMode: manifest.launchMode,
    ...(manifest.execution === "rpc-headless"
      ? {
          processPid: manifest.processPid,
          processToken: manifest.processToken,
          ...(manifest.runtimePid !== undefined
            ? { runtimePid: manifest.runtimePid, runtimeProcessToken: manifest.runtimeProcessToken }
            : {}),
        }
      : { panePid: manifest.panePid, paneProcessToken: manifest.paneProcessToken }),
    tools: manifest.tools,
    acceptanceRevision: manifest.acceptanceRevision ?? 1,
    cleanupWorktreesOnReap: manifest.cleanupWorktreesOnReap === true,
    automaticWorktrees: manifest.automaticWorktrees === true,
    ...(manifest.worktreeIdentity ? { worktreeIdentity: manifest.worktreeIdentity } : {}),
  });
}
