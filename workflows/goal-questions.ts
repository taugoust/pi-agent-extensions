import { randomUUID, createHash } from "node:crypto";
import type { RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import type { TaskInteractionInput, TaskInteractionAnswer } from "../shared/foreground-tasks.ts";
import { validInteractionInput } from "../shared/task-interactions.ts";
import type { GoalQuestion, GoalQuestionReply } from "./goal-story.ts";
import { initialState, step, type Event } from "./goal-questions-machine.ts";
export { GOAL_QUESTION_RECORDER_KEY } from "../shared/goal-question-recorder.ts";
export const GOAL_QUESTIONS_ENTRY = "delegated-goal-questions-v1";

/** Persistence and promise ownership for the pure question machine. */
export function createGoalQuestions(
  entryId: string,
  workerEpoch: string,
  branch: unknown[],
  persist: (data: unknown) => void,
  options: {
    lifetime: RuntimeLifetime;
    observe?(question: GoalQuestion, kind: "asked" | "answered"): void | Promise<void>;
    bindAttachments?(
      questionId: string,
      input: Extract<TaskInteractionInput, { kind: "questionnaire" }>,
    ): string[];
  },
) {
  const lifetime = options.lifetime;
  let state = initialState(workerEpoch);
  const waiters = new Map<
    string,
    {
      resolve(value: TaskInteractionAnswer): void;
      reject(error: Error): void;
      controller: AbortController;
    }
  >();
  function dispatch(event: Event) {
    const result = step(state, event);
    if ("rejection" in result) throw new Error(result.rejection);
    if (result.persist)
      persist({
        entryId,
        workerEpoch,
        questions: structuredClone(result.state.questions),
        ...(result.state.truncated === undefined ? {} : { truncated: result.state.truncated }),
        receipts: structuredClone(result.state.receipts),
      });
    state = result.state;
    return result.persist;
  }
  async function observe(id: string, kind: "asked" | "answered") {
    try {
      await options.observe?.(structuredClone(state.questions.find((q) => q.id === id)!), kind);
    } catch (error) {
      console.error("Goal questionnaire history could not be saved", error);
    }
  }
  for (const raw of branch) {
    const entry = raw as {
      type?: string;
      customType?: string;
      data?: {
        entryId?: string;
        workerEpoch?: string;
        questions?: GoalQuestion[];
        truncated?: boolean;
        receipts?: Array<[string, string]>;
      };
    };
    if (
      entry.type !== "custom" ||
      entry.customType !== GOAL_QUESTIONS_ENTRY ||
      entry.data?.entryId !== entryId
    )
      continue;
    dispatch({
      type: "restore",
      questions: entry.data.questions ?? [],
      truncated: typeof entry.data.truncated === "boolean" ? entry.data.truncated : undefined,
      receipts: entry.data.receipts ?? [],
      workerEpoch: entry.data.workerEpoch,
    });
  }
  dispatch({ type: "reload", now: Date.now() });
  function forget(id: string) {
    waiters.get(id)?.controller.abort();
    waiters.delete(id);
    dispatch({ type: "forget", id });
  }
  function cancel(id: string, reason = "Goal questionnaire cancelled") {
    if (!dispatch({ type: "cancel", id, now: Date.now() })) return;
    const waiter = waiters.get(id);
    forget(id);
    waiter?.reject(new Error(reason));
  }
  const dispose = lifetime.defer("goal-questions", () => {
    dispatch({ type: "close" });
    service.cancelPending();
  });
  const service = {
    snapshot: () => structuredClone(state.questions),
    coverage: () => state.truncated,
    request(
      input: TaskInteractionInput,
      signal?: AbortSignal,
      forward?: (
        input: Extract<TaskInteractionInput, { kind: "questionnaire" }>,
        signal: AbortSignal,
      ) => Promise<TaskInteractionAnswer>,
    ): Promise<TaskInteractionAnswer> {
      return lifetime.run("request", async () => {
        signal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
        // Check availability before invoking the attachment binding effect.
        if (
          state.closed ||
          signal?.aborted ||
          input.kind !== "questionnaire" ||
          !validInteractionInput(input)
        )
          throw new Error("Goal questionnaire unavailable or invalid");
        if (state.pending.length >= 4) throw new Error("Too many pending goal questions");
        const id = randomUUID();
        const attachmentIds = options.bindAttachments?.(id, input) ?? [];
        dispatch({
          type: "ask",
          id,
          now: Date.now(),
          input,
          aborted: false,
          attachmentsAvailable: !!options.bindAttachments,
          attachmentIds,
        });
        const observed = observe(id, "asked");
        const question = state.questions.find((q) => q.id === id)!;
        const controller = new AbortController();
        const promise = new Promise<TaskInteractionAnswer>((resolve, reject) =>
          waiters.set(id, { resolve, reject, controller }),
        );
        const abort = () => {
          try {
            cancel(id);
          } catch (error) {
            waiters
              .get(id)
              ?.reject(error instanceof Error ? error : new Error("Question cancellation failed"));
            forget(id);
          }
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
        // Goal-local attachment authority must not escape to the forwarded DTO.
        const forwarded = structuredClone(question.request);
        for (const item of forwarded.questions) delete item.attachmentIds;
        if (forward && !signal?.aborted)
          void lifetime
            .run("goal-question-forward", async () => {
              await observed;
              const answer = await forward(
                forwarded,
                AbortSignal.any([signal!, controller.signal]),
              );
              lifetime.signal.throwIfAborted();
              await service.answer(
                { questionId: id, questionRevision: 1, workerEpoch, answer },
                `forward:${id}`,
              );
            })
            .catch(() => {
              if (lifetime.closed) return;
              try {
                cancel(id, "Goal questionnaire forwarding unavailable");
              } catch {
                const waiter = waiters.get(id);
                forget(id);
                waiter?.reject(new Error("Goal questionnaire receipt could not be persisted"));
              }
            });
        try {
          const [answer] = await Promise.all([promise, observed]);
          return answer;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      });
    },
    async answer(reply: GoalQuestionReply, requestId: string) {
      const fingerprint = createHash("sha256").update(JSON.stringify(reply)).digest("hex");
      if (!dispatch({ type: "answer", reply, requestId, fingerprint, now: Date.now() })) return;
      const waiter = waiters.get(reply.questionId)!;
      await observe(reply.questionId, "answered");
      forget(reply.questionId);
      waiter.resolve(structuredClone(reply.answer));
    },
    cancelPending() {
      for (const id of [...waiters.keys()]) cancel(id);
    },
    dispose,
  };
  return service;
}
