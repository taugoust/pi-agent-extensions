import type { TaskInteractionAnswer, TaskInteractionInput } from "../shared/foreground-tasks.ts";
import {
  jobCompletionUpdate,
  validateJobParams,
  type JobParams,
  type JobPlacement,
  type ParentJobBroker,
  type ParentJobIdentity,
} from "../shared/background-job.ts";

/** Largest job result that fits in one owner answer, below the 24 KiB interaction cap. */
export const JOB_INTERACTION_RESULT_BYTES = 20 * 1024;

/**
 * Every background_job action a tmux worker may request through its owner. Adopt is refused: it
 * attaches to panes or processes the worker does not own.
 */
function assertWorkerJobAction(params: Record<string, unknown>): void {
  if (params.action === "adopt")
    throw new Error(
      "Adopt attaches to panes or processes outside this worker. Ask Main to adopt it.",
    );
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
  assertWorkerJobAction(params);
  validateJobParams(params as JobParams);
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
  /** The requesting worker's pane; a started job opens next to it. */
  placement?: () => Promise<JobPlacement>;
}): Promise<TaskInteractionAnswer> {
  const { broker, input, signal } = options;
  let identity = options.identity;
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
    assertWorkerJobAction(input.params);
    validateJobParams(input.params as JobParams);
    if ((input.params as JobParams).action === "start" && options.placement)
      identity = { ...identity, placement: await options.placement() };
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

/** Unanswered background_job requests in a worker status snapshot (`interactions` is a list). */
export function pendingJobInteractions(status: unknown): any[] {
  const items = (status as { interactions?: unknown } | undefined)?.interactions;
  return (Array.isArray(items) ? items : []).filter(
    (item: any) => !item?.answer && item?.request?.kind === "background_job",
  );
}

/**
 * Answers already produced for pending interactions, by interaction ID. A retried
 * respond_interaction reuses the stored answer, so the broker runs each request only once.
 */
export class InteractionAnswers {
  readonly #answers = new Map<string, Promise<TaskInteractionAnswer>>();

  answer(
    id: string,
    produce: () => Promise<TaskInteractionAnswer>,
  ): Promise<TaskInteractionAnswer> {
    let answer = this.#answers.get(id);
    if (!answer) {
      answer = produce();
      this.#answers.set(id, answer);
    }
    return answer;
  }

  /** Forget an answer once the worker has received it. */
  forget(id: string): void {
    this.#answers.delete(id);
  }

  has(id: string): boolean {
    return this.#answers.has(id);
  }
}

/**
 * Main side. Send each finished job of this worker to it once. A job is marked delivered only
 * after the worker accepts it, so a failed push is retried on the next observation.
 */
export async function sweepBrokeredCompletions(options: {
  broker: ParentJobBroker | undefined;
  identity: ParentJobIdentity;
  send: (update: { jobId: string; state: string; message: string }) => Promise<unknown>;
}): Promise<number> {
  const { broker, identity, send } = options;
  if (!broker?.undeliveredCompletions || !broker.markCompletionDelivered) return 0;
  let delivered = 0;
  for (const completion of await broker.undeliveredCompletions(identity)) {
    await send(completion);
    await broker.markCompletionDelivered(identity, completion.jobId);
    delivered += 1;
  }
  return delivered;
}

/**
 * Main side, on worker reap. Cancel the worker's still-active brokered jobs. Like a local job,
 * they cannot outlive their worker. Without a broker the reap is refused rather than leaking them.
 */
export async function cancelBrokeredJobs(options: {
  broker: ParentJobBroker | undefined;
  identity: ParentJobIdentity;
}): Promise<number> {
  const { broker, identity } = options;
  if (!broker?.cancelChildJobs)
    throw new Error("Parent job broker is unavailable. Brokered jobs were not cancelled");
  return await broker.cancelChildJobs(identity);
}
