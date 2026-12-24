/**
 * Separate interactive control surface shared by the root Paseo bridge and
 * native foreground-worker runtime. Keep keys and DTO shapes stable for the
 * cross-repository consumer. Never add mutations to the read-only harness API.
 *
 * Authentication/lifecycle contract:
 * - `__paeForegroundTasksV1` is published only by the owning interactive Pi
 *   extension. The bridge must validate its own parent capability before every
 *   execute() call; this service additionally requires the exact sessionId and
 *   extension epoch so stale bridge calls cannot cross reloads.
 * - Task commands target the exact taskId + childId + workerEpoch. The runtime
 *   checks worker epoch and its private authenticated child socket; requestId
 *   makes prompt/respond/stop retries idempotent.
 * - `__paeWorkerInteractionsV1` exists only in an RPC/headless helper. Pending
 *   typed interactions are committed by the worker before parent UI display.
 *   Closing the UI does not cancel them; worker cancellation records cancellation
 *   and must never become permission approval. Human permission decisions come
 *   only through the authenticated parent bridge, not model tool parameters.
 * - DTO history, interaction payloads, liveText and cursors are bounded. Cursors
 *   are opaque history positions and never filesystem paths or capabilities.
 */
import type { ToolPresentation, ToolPresentationArguments } from "./tool-presentation.ts";

export const FOREGROUND_TASKS_KEY = "__paeForegroundTasksV1";
export const WORKER_INTERACTIONS_KEY = "__paeWorkerInteractionsV1";
export const FOREGROUND_TASKS_PROTOCOL = 1 as const;

export type TaskTarget = { taskId: string; childId: string; workerEpoch: string };
export type TaskStatus =
  | "pending"
  | "running"
  | "waiting-input"
  | "waiting-permission"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost"
  | "reaped";
export type ForegroundTask = TaskTarget & {
  groupId: string;
  attempt: number;
  title: string;
  status: TaskStatus;
  /** The worker's reported outcome state, such as delivered. Absent until it reports. */
  outcome?: string;
  createdAt: string;
  updatedAt: string;
  pendingInteractions: number;
  canPrompt: boolean;
  canStop: boolean;
};
export type TaskQuestion = {
  id: string;
  label?: string;
  prompt: string;
  /** Authored context only: never an instruction to select or submit an option. */
  background?: string;
  recommendation?: string;
  /** Explicit goal_reference IDs only; no paths or read authority. */
  attachmentIds?: string[];
  options: Array<{ value: string; label: string; description?: string }>;
  allowOther: boolean;
};
export type TaskInteractionInput =
  | { kind: "permission"; title: string; options: string[]; detail?: string }
  | { kind: "questionnaire"; questions: TaskQuestion[] }
  // A tmux worker's background job, run on the owner's lane through its parent job broker.
  | { kind: "background_job"; toolCallId: string; params: Record<string, unknown> };
export type TaskInteractionAnswer =
  | { kind: "permission"; cancelled: boolean; value?: string }
  | {
      kind: "questionnaire";
      cancelled: boolean;
      answers: Array<{ id: string; value: string; wasCustom: boolean }>;
    }
  // Exactly one of result or error, unless cancelled.
  | { kind: "background_job"; cancelled: boolean; result?: unknown; error?: string };
export type TaskInteraction = {
  id: string;
  workerEpoch: string;
  createdAt: string;
  request: TaskInteractionInput;
};
export type TaskMessage = {
  id: string;
  role: "parent" | "user" | "assistant" | "tool" | "system";
  text: string;
  timestamp: string;
  toolName?: string;
  /** Display only; routing remains bound to the owning task/session/worker identity. */
  toolCallId?: string;
  arguments?: ToolPresentationArguments;
  status?: "running" | "completed" | "failed" | "unknown" | "canceled" | "cancelled";
  toolPhase?: "call" | "result";
  resultFormat?: "text";
  toolPresentation?: ToolPresentation;
  truncated?: boolean;
};
export type TaskView = {
  task: ForegroundTask;
  messages: TaskMessage[];
  interactions: TaskInteraction[];
  /** Stable opaque history cursor, not a filesystem path. */
  nextCursor?: string;
  liveText?: string;
  truncated: boolean;
};
export type ForegroundTaskCommand =
  | { operation: "list" }
  | { operation: "view"; target: TaskTarget; cursor?: string }
  | { operation: "prompt"; target: TaskTarget; requestId: string; message: string }
  | {
      operation: "respond";
      target: TaskTarget;
      requestId: string;
      interactionId: string;
      answer: TaskInteractionAnswer;
    }
  | { operation: "stop"; target: TaskTarget; requestId: string };
export type ForegroundTaskRequest = ForegroundTaskCommand & { sessionId: string; epoch: string };
export type ForegroundTaskResponse = {
  protocol: 1;
  sessionId: string;
  epoch: string;
  state: "available" | "unavailable" | "unsupported";
  tasks?: ForegroundTask[];
  view?: TaskView;
  accepted?: boolean;
  message?: string;
};
/** Published by the owning subagent extension; the bridge authenticates access separately. */
export type ForegroundTasksService = {
  protocol: 1;
  sessionId: string;
  epoch: string;
  execute(request: ForegroundTaskRequest): Promise<ForegroundTaskResponse>;
};
/** Present only inside a headless worker. Closing a client view does not cancel a request. */
export type WorkerInteractionsService = {
  protocol: 1;
  mode: "headless";
  workerEpoch: string;
  supportedKinds?: Array<TaskInteractionInput["kind"]>;
  request(input: TaskInteractionInput, signal?: AbortSignal): Promise<TaskInteractionAnswer>;
};
export function foregroundTasksService(): ForegroundTasksService | undefined {
  const value = (globalThis as any)[FOREGROUND_TASKS_KEY];
  return value?.protocol === 1 &&
    typeof value.sessionId === "string" &&
    typeof value.epoch === "string" &&
    typeof value.execute === "function"
    ? value
    : undefined;
}
export function workerInteractionsService(
  kind?: TaskInteractionInput["kind"],
): WorkerInteractionsService | undefined {
  // Separate coordinator-owned human escalation. Never intercept permissions or
  // root/nonworker questionnaires; the capability checks its exact live session.
  const guidance = (globalThis as any).__paeGuidanceHumanV1;
  if (
    kind === "questionnaire" &&
    process.env.PI_SUBAGENT_GUIDANCE_V1 &&
    guidance?.protocol === 1 &&
    guidance.mode === "headless" &&
    typeof guidance.workerEpoch === "string" &&
    typeof guidance.request === "function" &&
    typeof guidance.isCurrentWorker === "function" &&
    guidance.isCurrentWorker() === true
  )
    return guidance;
  if (kind === "questionnaire" && process.env.PI_SUBAGENT_GUIDANCE_V1)
    throw new Error("Owning guidance worker unavailable. Refusing direct child-to-human fallback");
  const value = (globalThis as any)[WORKER_INTERACTIONS_KEY];
  if (kind && Array.isArray(value?.supportedKinds) && !value.supportedKinds.includes(kind))
    return undefined;
  return value?.protocol === 1 &&
    value.mode === "headless" &&
    typeof value.workerEpoch === "string" &&
    typeof value.request === "function"
    ? value
    : undefined;
}
