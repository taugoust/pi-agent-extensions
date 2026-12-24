import type { TaskInteractionAnswer, TaskInteractionInput } from "../shared/foreground-tasks.ts";
import {
  validateJobParams,
  type JobParams,
  type ParentJobBroker,
  type ParentJobIdentity,
} from "../shared/background-job.ts";

/** Largest job result that fits in one owner answer, below the 24 KiB interaction cap. */
export const JOB_INTERACTION_RESULT_BYTES = 20 * 1024;

/** The only background_job actions a tmux worker may request through its owner. */
export const WORKER_JOB_ACTIONS = ["start", "status", "output", "cancel"] as const;

function assertWorkerJobAction(params: Record<string, unknown>): void {
  if (!WORKER_JOB_ACTIONS.includes(params.action as (typeof WORKER_JOB_ACTIONS)[number]))
    throw new Error("Tmux workers may only start, status, output or cancel background jobs");
}

export type InteractionRequest = (
  input: TaskInteractionInput,
  signal?: AbortSignal,
) => Promise<TaskInteractionAnswer>;

/**
 * Worker side. A tmux worker under full AgentSH sends its background_job call to Main as an
 * interaction and returns Main's job result, the same shape RPC children get from job-proxy.
 */
export async function requestParentJob(
  request: InteractionRequest,
  toolCallId: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<{ content: unknown[]; details?: unknown }> {
  validateJobParams(params as JobParams);
  assertWorkerJobAction(params);
  if (signal?.aborted) throw new Error("Job request cancelled before dispatch");
  const answer = await request({ kind: "background_job", toolCallId, params }, signal);
  if (answer.kind !== "background_job") throw new Error("Invalid parent job response");
  if (answer.cancelled)
    throw new Error(
      "Parent job service unavailable or request cancelled. Do not relaunch automatically",
    );
  if (answer.error !== undefined) throw new Error(answer.error);
  const result = answer.result as { content?: unknown } | undefined;
  if (!result || !Array.isArray(result.content)) throw new Error("Invalid parent job response");
  return result as { content: unknown[]; details?: unknown };
}

/**
 * Main side. Run one background_job interaction through the owner's parent broker, tagged with
 * the worker's identity, so the job is listed under the worker in Main.
 */
export async function answerBackgroundJob(options: {
  broker: ParentJobBroker | undefined;
  identity: ParentJobIdentity;
  input: TaskInteractionInput;
  signal?: AbortSignal;
}): Promise<TaskInteractionAnswer> {
  const { broker, identity, input, signal } = options;
  if (input.kind !== "background_job") return { kind: "background_job", cancelled: true };
  if (signal?.aborted) return { kind: "background_job", cancelled: true };
  if (!broker)
    return {
      kind: "background_job",
      cancelled: false,
      error:
        "Parent job broker is unavailable during reload/session shutdown. Retry after it is active",
    };
  try {
    validateJobParams(input.params as JobParams);
    assertWorkerJobAction(input.params);
    const result = await broker.execute(
      identity,
      input.toolCallId,
      input.params as JobParams,
      signal,
    );
    if (Buffer.byteLength(JSON.stringify(result ?? null)) > JOB_INTERACTION_RESULT_BYTES)
      return {
        kind: "background_job",
        cancelled: false,
        error: "Parent job result exceeds the worker interaction limit. Request smaller output",
      };
    return { kind: "background_job", cancelled: false, result };
  } catch (error) {
    return {
      kind: "background_job",
      cancelled: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
