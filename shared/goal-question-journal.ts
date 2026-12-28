import { delegatedChildGoal } from "../workflows/delegated-child.ts";
import { TaskwarriorGoalBackend } from "../workflows/taskwarrior-goal-backend.ts";
import { goalBackendSettings } from "./goal-backend-settings.ts";
import type { GoalQuestionHistoryEvent, GoalQuestionActor } from "./goal-question-history.ts";
import type { GuidanceRecord, GuidanceScope } from "./guidance-contract.ts";
import type { GoalQuestion } from "../workflows/goal-story-contract.ts";

export async function currentGoalQuestionHistory(sessionId: string) {
  const service = delegatedChildGoal;
  if (service?.sessionId !== sessionId) return undefined;
  const { entryId } = service.snapshot();
  return entryId
    ? await new TaskwarriorGoalBackend("", goalBackendSettings()).questionHistory(entryId)
    : undefined;
}

export async function recordQuestionnaireQuestion(
  goalId: string,
  actor: GoalQuestionActor,
  question: GoalQuestion,
  kind: "asked" | "answered",
) {
  await recordGoalQuestionEvent(goalId, {
    id: `${question.id}:${kind}`,
    questionId: question.id,
    path: "questionnaire",
    kind,
    at: kind === "asked" ? question.at : question.answeredAt!,
    actor: kind === "asked" ? actor : { kind: "user" },
    route: "user",
    text:
      kind === "asked"
        ? question.request.questions.map((item) => item.prompt).join("\n")
        : JSON.stringify(question.answer),
  });
}

/** Observational writes must not turn a successfully routed question into a failed tool call. */
export async function recordGoalQuestionEvent(
  goalId: string | undefined,
  event: GoalQuestionHistoryEvent,
  legacyTarget?: { childId: string; workerEpoch: string },
) {
  if (!goalId) return;
  try {
    await new TaskwarriorGoalBackend("", goalBackendSettings()).appendQuestionEvent(
      goalId,
      event,
      legacyTarget,
    );
  } catch (error) {
    console.error("Goal question history could not be saved", error);
  }
}

export async function recordGuidanceQuestion(record: GuidanceRecord) {
  const { goalId, requestId } = record;
  const actor: GoalQuestionActor = {
    kind: "agent",
    childId: record.childId,
    workerEpoch: record.workerEpoch,
  };
  const input = record.input;
  const human = input.kind === "human";
  const base = { path: "guidance" as const, questionId: requestId };
  await recordGoalQuestionEvent(goalId, {
    ...base,
    id: `${requestId}:asked`,
    kind: "asked",
    at: Date.parse(record.createdAt),
    actor,
    route: human ? "user" : "parent",
    text: human
      ? input.questionnaire.questions.map((question) => question.prompt).join("\n")
      : [input.prompt, input.context].filter(Boolean).join("\n\n"),
  });
  if (record.forwarded)
    await recordGoalQuestionEvent(goalId, {
      ...base,
      id: `${record.forwarded.requestId}:routed`,
      kind: "routed",
      at: Date.now(),
      actor: { kind: "agent", sessionId: record.ownerSessionId },
      route: "escalated",
      relatedQuestionId: record.forwarded.requestId,
      text: "Forwarded to the owning ancestor",
    });
  if (record.receipt) {
    const answeredBy =
      record.receipt.answeredBy ??
      (record.receipt.answer.kind === "human"
        ? { kind: "user" as const }
        : { kind: "unattributed" as const });
    await recordGoalQuestionEvent(goalId, {
      ...base,
      id: `${requestId}:answered`,
      kind: "answered",
      at: Date.parse(record.receipt.at),
      actor: answeredBy,
      route: human ? "user" : record.forwarded ? "escalated" : "parent",
      text:
        record.receipt.answer.kind === "guidance"
          ? record.receipt.answer.guidance
          : JSON.stringify(record.receipt.answer.answer),
    });
  }
}

export async function recordLegacyQuestion(
  scope: GuidanceScope | undefined,
  id: string,
  text: string,
  sessionId?: string,
) {
  await recordGoalQuestionEvent(scope?.goalId, {
    id: `${id}:asked`,
    questionId: id,
    path: "legacy",
    kind: "asked",
    at: Date.now(),
    actor: { kind: "agent", sessionId, childId: scope?.childId, workerEpoch: scope?.workerEpoch },
    route: "parent",
    text,
  });
}

export async function recordLegacyAnswer(
  scope: GuidanceScope | undefined,
  id: string,
  text: string,
  sessionId: string,
) {
  await recordGoalQuestionEvent(
    scope?.goalId,
    {
      id: `${scope?.workerEpoch}:${id}:answered`,
      path: "legacy",
      kind: "answered",
      at: Date.now(),
      actor: { kind: "agent", sessionId },
      route: "parent",
      text,
    },
    scope && { childId: scope.childId, workerEpoch: scope.workerEpoch },
  );
}
