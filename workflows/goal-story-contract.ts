import type { GoalQuestionHistoryEvent } from "../shared/goal-question-history.ts";
import type { TaskInteractionInput, TaskInteractionAnswer } from "../shared/foreground-tasks.ts";

export const GOAL_STORY_LIMIT = 200;

export type GoalQuestion = {
  id: string;
  revision: number;
  at: number;
  workerEpoch: string;
  status: "pending" | "answered" | "cancelled";
  attachmentIds?: string[];
  request: Extract<TaskInteractionInput, { kind: "questionnaire" }>;
  answer?: Extract<TaskInteractionAnswer, { kind: "questionnaire" }>;
  answeredAt?: number;
};
export type GoalQuestionReply<
  Answer extends TaskInteractionAnswer = Extract<TaskInteractionAnswer, { kind: "questionnaire" }>,
> = {
  questionId: string;
  questionRevision: number;
  workerEpoch: string;
  answer: Answer;
};
export type GoalTimelineKind =
  | "created"
  | "started"
  | "paused"
  | "resumed"
  | "blocked"
  | "completed"
  | "cleared"
  | "edited"
  | "task";
export type GoalTaskStatus = "pending" | "in_progress" | "completed" | "blocked";
export type GoalTimelineEvent = {
  id: string;
  at: number;
  kind: GoalTimelineKind;
  text: string;
  taskId?: string;
  taskStatus?: GoalTaskStatus;
};
export type GoalActivityEvent = { id: string; at: number; text: string };
export type GoalCoverage = {
  timelineTruncated?: boolean;
  activityTruncated?: boolean;
  questionsTruncated?: boolean;
  questionHistoryTruncated?: boolean;
};
export type GoalStory = {
  version: 1;
  timeline: GoalTimelineEvent[];
  activity: GoalActivityEvent[];
  questions?: GoalQuestion[];
  questionHistory?: GoalQuestionHistoryEvent[];
  coverage?: GoalCoverage;
};
