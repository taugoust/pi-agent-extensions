/**
 * Shared authenticated control contract for native tmux workers. Process launch
 * remains a trusted-launcher responsibility, while this protocol provides the
 * child-hosted control socket and durable receipts.
 */
import type { GuidanceBinding } from "./guidance-contract.ts";
import type { DedicatedGoalPolicy } from "../subagent/goal-policy.ts";
import { readFile } from "node:fs/promises";
import type { HerdrPresentation } from "../terminal/presentation.ts";

export type ManagedGoalAssignment = {
  entryId: string;
  backend?: "native" | "pi-auto";
  piAutoWorkerBin?: string;
  repos?: string[];
  policy: DedicatedGoalPolicy;
  goalTools: string[];
  questionnaireEnabled?: boolean;
  reviewEnabled?: boolean;
};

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
  workerEpoch: "PI_HARNESS_WORKER_EPOCH",
} as const;

/** Resolve from the actual calling agent, never tmux's currently focused pane. */
export type TmuxWorkerPlacement = {
  backend?: undefined;
  socketPath: string;
  serverEpoch: string;
  sessionId: string;
  windowId: string;
  paneId: string;
  ownershipNonce: string;
};
/** paneId is the hc address and windowId the group's Herdr tab. The Herdr pane only views it. */
export type HcWorkerPlacement = {
  backend: "hc";
  socketPath: string;
  paneId: string;
  ownershipNonce: string;
  windowId: string;
  herdr: Omit<HerdrPresentation, "backend" | "tabId" | "socketInode"> & {
    /** Absent in retained manifests without a recorded presentation epoch. */
    socketInode?: string;
  };
};
export type TuiWorkerPlacement = TmuxWorkerPlacement | HcWorkerPlacement;
/** Where an hc route places new workers. */
export type HcWorkerCaller = {
  backend: "hc";
  socketPath: string;
  serverEpoch?: undefined;
  herdr: { socketPath: string; workspaceId: string };
};
export type TuiWorkerCaller = TmuxWorkerPlacement | HcWorkerCaller;

/**
 * Inside Herdr, or inside an hc worker, workers and job viewers go through hc. A worker's own
 * manifest decides, so a tmux worker stays on tmux. Returns the hc worker this process runs in.
 */
export async function hcRoute(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ worker?: HcWorkerPlacement } | undefined> {
  const path = env[TUI_WORKER_MANIFEST_ENV];
  if (!path) return env.HERDR_ENV === "1" ? {} : undefined;
  const placement = parseTuiWorkerPlacement(JSON.parse(await readFile(path, "utf8")).placement);
  return placement.backend === "hc" ? { worker: placement } : undefined;
}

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
  agentSHChildEnvironment?: Record<string, string>;
  acceptance?: string[];
  verification?: import("./verification-contract.ts").VerificationGate[];
  tools?: string[];
  /** Trusted profile policy; absent in legacy manifests and therefore false. */
  cleanupWorktreesOnReap?: boolean;
  /** Trusted policy for launches made BY this worker, independently of Goals. */
  automaticWorktrees?: boolean;
  worktreeIdentity?: import("./worktree-contract.ts").WorktreeIdentity;
  /** Physical launch-time effective checkout identity; absent only in legacy manifests. */
  activityCwd?: string;
  sessionFile: string;
  /** Private optional Goal binding on an otherwise ordinary managed worker. */
  assignedGoal?: ManagedGoalAssignment;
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
    originBindings?: import("../workflows/delegated-goal-contract.ts").GoalOriginBinding[];
    repositoryBindings: Array<{
      name: string;
      repository: string;
      assigned_branch: string;
      baseline_commit: string;
      forgeRepository?: string;
    }>;
  };
};
export type TuiWorkerManifest = TuiWorkerManifestBase & {
  execution?: "tmux" | "hc";
  placement: TuiWorkerPlacement;
  panePid?: number;
  paneProcessToken?: string;
};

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
      jobId?: string;
    }
  /** Parent-panel user input; not exposed in model tool parameters. */
  | { operation: "user_prompt"; message: string }
  | { operation: "cancel"; idleOnly?: true; cleanupGeneration?: number }
  | { operation: "compact" }
  | { operation: "verify" }
  /** Ends an idle worker's process without reaping it. Its records stay for resume and reap. */
  | { operation: "exit"; cleanupGeneration?: number }
  | { operation: "jobs"; params: TuiWorkerJobParams }
  // prepare_reap reserves input while the child controller preserves/cleans
  // owned terminal jobs, then seals the boundary before a launcher removes the
  // verified pane. It must reject a busy child; cancel is never implicit.
  | { operation: "prepare_reap"; force?: boolean; reason?: string; cleanupGeneration?: number }
  /** A restarted owner hands a live worker a fresh guidance socket and token. */
  | { operation: "rebind_guidance"; binding: GuidanceBinding }
  | {
      operation: "idle_decision";
      decisionRequestId: string;
      choice: "ignore" | "compact" | "cancel";
    };

type UnionKeys<T> = T extends unknown ? keyof T : never;
type CompleteUnion<T, All = T> = T extends unknown
  ? T & { [K in Exclude<UnionKeys<All>, keyof T>]?: never }
  : never;

export type TuiWorkerRequest = TuiWorkerIdentity &
  CompleteUnion<TuiWorkerOperation> & {
    protocol: typeof TUI_WORKER_PROTOCOL;
    requestId: string;
    token: string;
  };

export type TuiWorkerResponse = {
  protocol: typeof TUI_WORKER_PROTOCOL;
  requestId: string;
  workerEpoch: string;
} & (
  | {
      ok: true;
      receipt: "queued" | "accepted" | "applied";
      sequence: number;
      code?: never;
      message?: never;
      data?: unknown;
    }
  | {
      ok: false;
      sequence?: number;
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
      data?: unknown;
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
    | "idle_decision_pending"
    | "idle_decision_resolved"
    | "idle_decision_cancelled"
    | "idle_decision_skipped"
    | "conversation_tool_start"
    | "conversation_tool_end";
  data?: unknown;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected protocol object");
  return value as Record<string, unknown>;
}
function exactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  optional: readonly string[] = [],
): void {
  if (
    Object.keys(value).some((key) => !keys.includes(key) && !optional.includes(key)) ||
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
  if (data.backend === "hc") {
    exactKeys(data, ["backend", "socketPath", "paneId", "ownershipNonce", "windowId", "herdr"]);
    const herdr = object(data.herdr);
    exactKeys(herdr, ["socketPath", "workspaceId", "paneId"], ["socketInode"]);
    const id = (value: unknown) => text(value, 128, /^[a-zA-Z0-9:._-]+$/);
    return {
      backend: "hc",
      socketPath: text(data.socketPath, 4096, /^\//),
      paneId: id(data.paneId),
      ownershipNonce: text(data.ownershipNonce, 64, /^[a-f0-9]{64}$/),
      windowId: id(data.windowId),
      herdr: {
        socketPath: text(herdr.socketPath, 4096, /^\//),
        ...(herdr.socketInode === undefined
          ? {}
          : { socketInode: text(herdr.socketInode, 64, /^[0-9]+$/) }),
        workspaceId: id(herdr.workspaceId),
        paneId: id(herdr.paneId),
      },
    };
  }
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
    exit: [],
    jobs: ["params"],
    prepare_reap: [],
    rebind_guidance: ["binding"],
    idle_decision: ["decisionRequestId", "choice"],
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
          : operation === "prompt"
            ? ["acknowledgment", "jobId"].filter((key) => Object.hasOwn(data, key))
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
        ...(data.jobId === undefined ? {} : { jobId: text(data.jobId, 64, /^job-[a-f0-9]{24}$/) }),
      };
    }
    case "rebind_guidance":
      return { ...identity, operation, binding: parseGuidanceBinding(data.binding) };
    case "idle_decision": {
      const decisionRequestId = text(data.decisionRequestId, 128, /^idle:[a-f0-9]{32}$/);
      const choice = data.choice;
      if (choice !== "ignore" && choice !== "compact" && choice !== "cancel")
        throw new Error("Invalid idle decision");
      return { ...identity, operation, decisionRequestId, choice };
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
    placement: manifest.placement,
    execution: manifest.execution,
    launchMode: manifest.launchMode,
    panePid: manifest.panePid,
    paneProcessToken: manifest.paneProcessToken,
    tools: manifest.tools,
    cleanupWorktreesOnReap: manifest.cleanupWorktreesOnReap === true,
    automaticWorktrees: manifest.automaticWorktrees === true,
    ...(manifest.worktreeIdentity ? { worktreeIdentity: manifest.worktreeIdentity } : {}),
  });
}
