import type { TaskInteractionInput, TaskInteractionAnswer } from "../shared/foreground-tasks.ts";
import { validInteractionInput, validInteractionAnswer } from "../shared/task-interactions.ts";
import { validateGoalStory } from "./goal-story.ts";
import { boundQuestionHistory } from "./goal-story-updates.ts";
import type { GoalQuestion, GoalQuestionReply } from "./goal-story-contract.ts";

export type State = {
  workerEpoch: string;
  questions: GoalQuestion[];
  receipts: Array<[string, string]>;
  pending: string[];
  closed: boolean;
  truncated: boolean | undefined;
};
export type Event =
  | {
      type: "restore";
      questions: GoalQuestion[];
      truncated: boolean | undefined;
      receipts: Array<[string, string]>;
      workerEpoch?: string;
    }
  | { type: "reload"; now: number }
  | {
      type: "ask";
      id: string;
      now: number;
      input: TaskInteractionInput;
      aborted: boolean;
      attachmentsAvailable: boolean;
      attachmentIds: string[];
    }
  | {
      type: "answer";
      reply: GoalQuestionReply<TaskInteractionAnswer>;
      requestId: string;
      fingerprint: string;
      now: number;
    }
  | { type: "cancel"; id: string; now: number }
  | { type: "forget"; id: string }
  | { type: "close" };
export type Result = { state: State; persist: boolean } | { rejection: string };
export function initialState(workerEpoch: string): State {
  return { workerEpoch, questions: [], receipts: [], pending: [], closed: false, truncated: false };
}
function saved(state: State, questions: GoalQuestion[], receipts = state.receipts): Result {
  let bounded: GoalQuestion[];
  try {
    bounded = boundQuestionHistory(questions);
  } catch (error) {
    return { rejection: error instanceof Error ? error.message : "Invalid question history" };
  }
  return {
    state: {
      ...state,
      questions: bounded,
      receipts,
      truncated: bounded.length < questions.length ? true : state.truncated,
    },
    persist: true,
  };
}
/** All identities, timestamps and receipt fingerprints are supplied by the shell. */
export function step(state: State, event: Event): Result {
  const reject = (rejection: string): Result => ({ rejection });
  switch (event.type) {
    case "restore": {
      try {
        validateGoalStory({ version: 1, timeline: [], activity: [], questions: event.questions });
      } catch (error) {
        return reject(error instanceof Error ? error.message : "Invalid question history");
      }
      const receipts = event.workerEpoch === state.workerEpoch ? event.receipts : [];
      if (
        !Array.isArray(receipts) ||
        receipts.length > 256 ||
        receipts.some(
          (item) =>
            !Array.isArray(item) ||
            item.length !== 2 ||
            typeof item[0] !== "string" ||
            !item[0] ||
            item[0].length > 256 ||
            !/^[a-f0-9]{64}$/.test(item[1]),
        )
      )
        return reject("Invalid question receipts");
      return {
        state: {
          ...state,
          questions: structuredClone(event.questions),
          truncated: event.truncated,
          receipts: [...new Map(receipts)],
        },
        persist: false,
      };
    }
    case "reload":
      if (!state.questions.some((q) => q.status === "pending")) return { state, persist: false };
      return saved(
        state,
        state.questions.map((q) =>
          q.status === "pending"
            ? {
                ...q,
                status: "cancelled",
                revision: q.revision + 1,
                answeredAt: Math.max(event.now, q.at),
              }
            : q,
        ),
      );
    case "close":
      return { state: { ...state, closed: true }, persist: false };
    case "forget":
      return {
        state: { ...state, pending: state.pending.filter((id) => id !== event.id) },
        persist: false,
      };
    case "ask": {
      if (
        state.closed ||
        event.aborted ||
        event.input.kind !== "questionnaire" ||
        !validInteractionInput(event.input)
      )
        return reject("Goal questionnaire unavailable or invalid");
      if (state.pending.length >= 4) return reject("Too many pending goal questions");
      if (event.input.questions.some((q) => q.attachmentIds?.length) && !event.attachmentsAvailable)
        return reject("Goal attachment registration unavailable");
      const question: GoalQuestion = {
        id: event.id,
        revision: 1,
        at: event.now,
        workerEpoch: state.workerEpoch,
        status: "pending",
        request: structuredClone(event.input),
        ...(event.attachmentIds.length ? { attachmentIds: event.attachmentIds } : {}),
      };
      const retained =
        state.questions.length >= 100
          ? state.questions
              .filter((q) => q.status === "pending")
              .concat(state.questions.filter((q) => q.status !== "pending").slice(-95))
          : state.questions;
      return saved(
        {
          ...state,
          pending: [...state.pending, event.id],
          truncated: retained.length < state.questions.length ? true : state.truncated,
        },
        [...retained, question],
      );
    }
    case "cancel": {
      const question = state.questions.find((q) => q.id === event.id);
      if (!question || question.status !== "pending") return { state, persist: false };
      return saved(
        { ...state, pending: state.pending.filter((id) => id !== event.id) },
        state.questions.map((q) =>
          q.id === event.id
            ? {
                ...q,
                status: "cancelled",
                revision: q.revision + 1,
                answeredAt: Math.max(event.now, q.at),
              }
            : q,
        ),
      );
    }
    case "answer": {
      const { reply, requestId, fingerprint } = event;
      const answer = reply.answer;
      if (
        state.closed ||
        reply.workerEpoch !== state.workerEpoch ||
        !requestId ||
        requestId.length > 256
      )
        return reject("Stale goal question reply");
      const receipts = new Map(state.receipts);
      if (receipts.has(requestId))
        return receipts.get(requestId) !== fingerprint
          ? reject("Question request ID conflict")
          : { state, persist: false };
      const q = state.questions.find((q) => q.id === reply.questionId);
      if (
        !q ||
        q.workerEpoch !== state.workerEpoch ||
        q.revision !== reply.questionRevision ||
        q.status !== "pending" ||
        !state.pending.includes(q.id) ||
        answer?.kind !== "questionnaire" ||
        !validInteractionAnswer(q.request, answer)
      )
        return reject("Goal question changed or answer is invalid");
      if (receipts.size >= 256) return reject("Goal answer receipt limit reached");
      receipts.set(requestId, fingerprint);
      return saved(
        { ...state, pending: state.pending.filter((id) => id !== q.id) },
        state.questions.map((item) =>
          item.id === q.id
            ? {
                ...item,
                revision: item.revision + 1,
                status: answer.cancelled ? "cancelled" : "answered",
                answer: structuredClone(answer),
                answeredAt: Math.max(event.now, item.at),
              }
            : item,
        ),
        [...receipts],
      );
    }
  }
}
