/** Pure decisions for the invocation deadline, frontend winner and Paseo cards. */
import type { PaseoQuestion, PaseoQuestionnaireOutcome } from "./paseo.js";

export interface QuestionOption {
  value: string;
  label: string;
  description?: string;
}
export interface Question {
  id: string;
  label: string;
  prompt: string;
  background?: string;
  recommendation?: string;
  attachmentIds?: string[];
  options: QuestionOption[];
  allowOther: boolean;
}
export interface Answer {
  id: string;
  value: string;
  label: string;
  wasCustom: boolean;
  index?: number;
}
export interface QuestionnaireResult {
  questions: Question[];
  answers: Answer[];
  cancelled: boolean;
  failure?: { code: "interaction_unavailable"; reason?: UnavailableReason };
  cancelledByHuman?: true;
  timedOut?: true;
}

/** Why a questionnaire ended without a human answer or cancellation. */
export type UnavailableReason =
  | "bridge-unknown"
  | "aborted"
  | "transport-error"
  | "declined"
  | "unknown-choice";

export const TERMINAL_CHOICE = "Answer in terminal";
export const OTHER_CHOICE = "Other (write an answer)";
export const CANCEL_CHOICE = "Cancel questionnaire";

export type DeadlineState = {
  kind: "deadline";
  phase: "created" | "pending" | "settled" | "closed";
  humanCancellation?: { value: unknown };
};
export type FrontendState = {
  kind: "frontend";
  phase: "pending" | "resolved" | "publishing" | "published" | "failed";
  questions: Question[];
  answers: Answer[];
  remote: "pending" | "terminal";
  result?: QuestionnaireResult;
};
export type PaseoState = {
  kind: "paseo";
  phase: "created" | "selecting" | "input" | "settled";
  questions: PaseoQuestion[];
  answers: Answer[];
  index: number;
  hasInput: boolean;
};
export type State = DeadlineState | FrontendState | PaseoState;
export type Connection = "connected" | "disconnected" | "unknown";
export type Event =
  | { type: "deadline-start"; aborted: boolean }
  | { type: "run-result"; value: unknown }
  | { type: "run-error"; error: unknown }
  | { type: "human-cancellation"; value: unknown }
  | { type: "deadline-close" }
  | { type: "caller-abort" }
  | { type: "timeout" }
  | { type: "local-answer"; answer: Answer }
  | { type: "local-submit"; cancelled: boolean }
  | { type: "local-result"; result: QuestionnaireResult }
  | { type: "external-answer"; answer: unknown }
  | { type: "remote-result"; outcome: PaseoQuestionnaireOutcome | null }
  | { type: "frontend-error"; error: unknown }
  | { type: "publish" }
  | { type: "published" }
  | {
      type: "bridge";
      availability: "absent" | "unknown" | "connected";
      hasInput: boolean;
      aborted: boolean;
    }
  | {
      type: "choice";
      choice: string | undefined;
      aborted: boolean;
      connection: Connection;
      hasInput: boolean;
    }
  | { type: "input"; value: string | undefined; aborted: boolean; connection: Connection }
  | { type: "transport-error" };
export type Effect =
  | { type: "arm-deadline" }
  | { type: "run" }
  | { type: "settle-deadline"; outcome: "returned"; value: unknown }
  | { type: "settle-deadline"; outcome: "failed"; error: unknown }
  | { type: "settle-deadline"; outcome: "aborted" | "timeout" }
  | { type: "abort-run"; reason: "caller" | "timeout" | "cleanup" }
  | { type: "cleanup-deadline" }
  | { type: "abort-remote" }
  | { type: "abort-agent"; result: QuestionnaireResult }
  | { type: "complete-local"; result: QuestionnaireResult }
  | { type: "resolve"; result: QuestionnaireResult }
  | { type: "reject"; error: unknown }
  | { type: "publish"; result: QuestionnaireResult }
  | { type: "select"; index: number }
  | { type: "input"; index: number }
  | { type: "remote-complete"; outcome: PaseoQuestionnaireOutcome | null };
export type Rejection = "wrong-phase" | "completed" | "invalid-external-answer";
export type Transition = {
  state: State;
  effects: Effect[];
  rejection?: Rejection;
};

function reject(state: State, rejection: Rejection = "wrong-phase"): Transition {
  return { state, effects: [], rejection };
}
function accept(state: State, effects: Effect[] = []): Transition {
  return { state, effects };
}

function externalResult(answer: unknown, questions: Question[]): QuestionnaireResult | undefined {
  if (!answer || typeof answer !== "object") return;
  const candidate = answer as { answers?: Answer[]; cancelled?: boolean };
  if (!Array.isArray(candidate.answers)) return;
  const ids = new Set(questions.map((q) => q.id));
  const answers = candidate.answers
    .filter((a) => a && ids.has(a.id))
    .map((a) => ({
      id: String(a.id),
      value: String(a.value ?? a.label ?? ""),
      label: String(a.label ?? a.value ?? ""),
      wasCustom: Boolean(a.wasCustom),
      index: typeof a.index === "number" ? a.index : undefined,
    }));
  // Compatibility with the external publisher. Partial, nonempty lists are accepted.
  if (!candidate.cancelled && answers.length === 0) return;
  return {
    questions,
    answers,
    cancelled: Boolean(candidate.cancelled),
    ...(candidate.cancelled ? { cancelledByHuman: true as const } : {}),
  };
}

function resolveFrontend(
  state: FrontendState,
  result: QuestionnaireResult,
  source: "local" | "ui" | "external" | "remote" | "timeout" | "caller",
): Transition {
  return accept({ ...state, phase: "resolved", result }, [
    ...(source !== "remote" ? [{ type: "abort-remote" } as const] : []),
    ...((source === "local" || source === "remote") && result.cancelledByHuman
      ? [{ type: "abort-agent", result } as const]
      : []),
    { type: "complete-local", result },
    { type: "resolve", result },
  ]);
}

function remoteComplete(state: PaseoState, outcome: PaseoQuestionnaireOutcome | null): Transition {
  return accept({ ...state, phase: "settled" }, [{ type: "remote-complete", outcome }]);
}
function nextCard(state: PaseoState, answer: Answer): Transition {
  const answers = [...state.answers, answer];
  const index = state.index + 1;
  if (index === state.questions.length)
    return remoteComplete({ ...state, answers, index }, { kind: "answered", answers });
  return accept({ ...state, answers, index, phase: "selecting" }, [{ type: "select", index }]);
}

export function step(state: State, event: Event): Transition {
  if (state.kind === "deadline") {
    if (event.type === "deadline-close") {
      if (state.phase !== "settled") return reject(state);
      return accept({ ...state, phase: "closed" }, [
        { type: "cleanup-deadline" },
        { type: "abort-run", reason: "cleanup" },
      ]);
    }
    if (event.type === "deadline-start") {
      if (state.phase !== "created") return reject(state);
      return event.aborted
        ? accept({ ...state, phase: "settled" }, [{ type: "settle-deadline", outcome: "aborted" }])
        : accept({ ...state, phase: "pending" }, [{ type: "arm-deadline" }, { type: "run" }]);
    }
    if (state.phase !== "pending") return reject(state, "completed");
    switch (event.type) {
      case "human-cancellation":
        return accept({ ...state, humanCancellation: { value: event.value } });
      case "caller-abort":
        return accept({ ...state, phase: "settled" }, [
          state.humanCancellation
            ? { type: "settle-deadline", outcome: "returned", value: state.humanCancellation.value }
            : { type: "settle-deadline", outcome: "aborted" },
          { type: "abort-run", reason: "caller" },
        ]);
      case "timeout":
        return accept({ ...state, phase: "settled" }, [
          { type: "settle-deadline", outcome: "timeout" },
          { type: "abort-run", reason: "timeout" },
        ]);
      case "run-result":
        return accept({ ...state, phase: "settled" }, [
          { type: "settle-deadline", outcome: "returned", value: event.value },
        ]);
      case "run-error":
        return accept({ ...state, phase: "settled" }, [
          { type: "settle-deadline", outcome: "failed", error: event.error },
        ]);
      default:
        return reject(state);
    }
  }
  if (state.kind === "frontend") {
    if (event.type === "publish") {
      if (state.phase !== "resolved") return reject(state);
      return accept(
        { ...state, phase: state.result!.failure ? "published" : "publishing" },
        state.result!.failure ? [] : [{ type: "publish", result: state.result! }],
      );
    }
    if (event.type === "published") {
      if (state.phase !== "publishing") return reject(state);
      return accept({ ...state, phase: "published" });
    }
    if (state.phase !== "pending") return reject(state, "completed");
    switch (event.type) {
      case "frontend-error":
        return accept({ ...state, phase: "failed" }, [
          { type: "abort-remote" },
          { type: "reject", error: event.error },
        ]);
      case "local-answer": {
        // Map replacement preserves the order in which questions were first answered.
        const answers = new Map(state.answers.map((a) => [a.id, a]));
        answers.set(event.answer.id, event.answer);
        return accept({ ...state, answers: [...answers.values()] });
      }
      case "local-submit":
        return resolveFrontend(
          state,
          {
            questions: state.questions,
            answers: state.answers,
            cancelled: event.cancelled,
            ...(event.cancelled ? { cancelledByHuman: true as const } : {}),
          },
          "local",
        );
      case "local-result":
        return resolveFrontend(state, event.result, "ui");
      case "external-answer": {
        const result = externalResult(event.answer, state.questions);
        return result
          ? resolveFrontend(state, result, "external")
          : reject(state, "invalid-external-answer");
      }
      case "remote-result": {
        if (state.remote !== "pending") return reject(state);
        if (event.outcome === null || event.outcome.kind === "terminal")
          return accept({ ...state, remote: "terminal" });
        const outcome = event.outcome;
        return resolveFrontend(
          state,
          {
            questions: state.questions,
            answers: outcome.kind === "answered" ? outcome.answers : [],
            cancelled: outcome.kind === "cancelled",
            ...(outcome.kind === "cancelled"
              ? outcome.byUser
                ? { cancelledByHuman: true as const }
                : {
                    failure: {
                      code: "interaction_unavailable" as const,
                      ...(outcome.reason ? { reason: outcome.reason } : {}),
                    },
                  }
              : {}),
          },
          "remote",
        );
      }
      case "timeout":
        return resolveFrontend(
          state,
          { questions: state.questions, answers: [], cancelled: false, timedOut: true },
          "timeout",
        );
      case "caller-abort":
        return resolveFrontend(
          state,
          {
            questions: state.questions,
            answers: [],
            cancelled: true,
            failure: { code: "interaction_unavailable", reason: "aborted" },
          },
          "caller",
        );
      default:
        return reject(state);
    }
  }
  if (state.phase === "settled") return reject(state, "completed");
  if (event.type === "bridge") {
    if (state.phase !== "created") return reject(state);
    if (event.availability === "absent") return remoteComplete(state, null);
    if (event.availability === "unknown")
      return remoteComplete(state, { kind: "cancelled", reason: "bridge-unknown" });
    if (state.questions.length === 0)
      return remoteComplete(state, { kind: "answered", answers: [] });
    if (event.aborted) return remoteComplete(state, { kind: "cancelled", reason: "aborted" });
    return accept({ ...state, phase: "selecting", hasInput: event.hasInput }, [
      { type: "select", index: 0 },
    ]);
  }
  if (event.type === "transport-error") {
    if (state.phase === "created") return reject(state);
    return remoteComplete(state, { kind: "cancelled", reason: "transport-error" });
  }
  if (event.type !== "choice" && event.type !== "input") return reject(state);
  if (state.phase !== (event.type === "choice" ? "selecting" : "input")) return reject(state);
  if (event.aborted) return remoteComplete(state, { kind: "cancelled", reason: "aborted" });
  const question = state.questions[state.index];
  if (event.type === "input") {
    if (event.value === undefined)
      return remoteComplete(
        state,
        event.connection === "disconnected"
          ? { kind: "terminal" }
          : { kind: "cancelled", reason: "declined" },
      );
    // An empty answer is the user giving up on the question.
    if (!event.value.trim()) return remoteComplete(state, { kind: "cancelled", byUser: true });
    return nextCard(state, {
      id: question.id,
      value: event.value,
      label: event.value,
      wasCustom: true,
    });
  }
  if (event.choice === TERMINAL_CHOICE) return remoteComplete(state, { kind: "terminal" });
  if (event.choice === undefined)
    return remoteComplete(
      state,
      event.connection === "disconnected"
        ? { kind: "terminal" }
        : { kind: "cancelled", reason: "declined" },
    );
  if (event.choice === CANCEL_CHOICE)
    return remoteComplete(state, { kind: "cancelled", byUser: true });
  if (event.choice === OTHER_CHOICE && question.allowOther !== false && event.hasInput)
    return accept({ ...state, phase: "input", hasInput: event.hasInput }, [
      { type: "input", index: state.index },
    ]);
  const index = question.options.findIndex((o, i) => `${i + 1}. ${o.label}` === event.choice);
  if (index < 0) return remoteComplete(state, { kind: "cancelled", reason: "unknown-choice" });
  const option = question.options[index];
  return nextCard(state, {
    id: question.id,
    value: option.value,
    label: option.label,
    wasCustom: false,
    index: index + 1,
  });
}
