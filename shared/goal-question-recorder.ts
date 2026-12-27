import type {
  TaskInteractionInput,
  TaskInteractionAnswer,
  WorkerInteractionsService,
} from "./foreground-tasks.ts";

export type GoalQuestionRecorder = {
  sessionId: string;
  workerEpoch: string;
  request(
    input: Extract<TaskInteractionInput, { kind: "questionnaire" }>,
    signal: AbortSignal | undefined,
    upstream: Pick<WorkerInteractionsService, "request">,
  ): Promise<TaskInteractionAnswer>;
};

export let goalQuestionRecorder: GoalQuestionRecorder | undefined;
export function installGoalQuestionRecorder(recorder: GoalQuestionRecorder): () => void {
  goalQuestionRecorder = recorder;
  return () => {
    if (goalQuestionRecorder === recorder) goalQuestionRecorder = undefined;
  };
}
