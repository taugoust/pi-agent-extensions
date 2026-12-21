/** Read-only retrospective records. These events never carry reply authority. */
export type GoalQuestionActor = {
  kind: "agent" | "user" | "unattributed";
  sessionId?: string;
  childId?: string;
  workerEpoch?: string;
};
export type GoalQuestionHistoryEvent = {
  id: string;
  questionId?: string;
  path: "questionnaire" | "guidance" | "legacy";
  kind: "asked" | "routed" | "answered";
  at: number;
  actor: GoalQuestionActor;
  route: "parent" | "escalated" | "user" | "unattributed";
  text: string;
  relatedQuestionId?: string;
};

/** Evict whole oldest answered conversations or standalone unattributed replies.
 * Open questions are protected even when they temporarily exceed the target capacity. */
export function boundGoalQuestionHistory(events: GoalQuestionHistoryEvent[]) {
  const retained = [...events];
  while (retained.length > 300 || Buffer.byteLength(JSON.stringify(retained)) > 256 * 1024) {
    const answered = new Set(
      retained.filter((event) => event.kind === "answered").map((event) => event.questionId),
    );
    const oldest = retained.find(
      (event) =>
        (event.kind === "asked" && event.questionId && answered.has(event.questionId)) ||
        (event.kind === "answered" && !event.questionId),
    );
    if (!oldest) break;
    for (let index = retained.length - 1; index >= 0; index--)
      if (
        oldest.questionId
          ? retained[index].questionId === oldest.questionId
          : retained[index].id === oldest.id
      )
        retained.splice(index, 1);
  }
  return retained;
}

export function appendQuestionHistory(
  story: { questionHistory?: GoalQuestionHistoryEvent[]; coverage?: Record<string, boolean> },
  event: GoalQuestionHistoryEvent,
) {
  const events = story.questionHistory ?? [];
  if (events.some((previous) => previous.id === event.id)) return;
  const next = [...events, event];
  story.questionHistory = boundGoalQuestionHistory(next);
  if (story.questionHistory.length < next.length)
    (story.coverage ??= {}).questionHistoryTruncated = true;
}
