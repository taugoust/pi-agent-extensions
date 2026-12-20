import { randomUUID } from "node:crypto";
import type { GoalQuestionHistoryEvent } from "../shared/goal-question-history.ts";
import { initialState, step, type Event } from "./goal-story-machine.ts";
export { emptyGoalStory, GOAL_STORY_LIMIT } from "./goal-story-machine.ts";
import { GOAL_STORY_LIMIT } from "./goal-story-machine.ts";
import type { TaskInteractionInput, TaskInteractionAnswer } from "../shared/foreground-tasks.ts";
import { validInteractionInput, validInteractionAnswer } from "../shared/task-interactions.ts";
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
export type GoalQuestionReply = {
  questionId: string;
  questionRevision: number;
  workerEpoch: string;
  answer: Extract<TaskInteractionAnswer, { kind: "questionnaire" }>;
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
/** Compatibility adapters retain the existing mutable helper API. */
function reduce(story: GoalStory | undefined, event: Event): GoalStory | undefined {
  const result = step(initialState("", story), event);
  if ("rejection" in result) throw new Error(result.rejection);
  return result.state.story;
}
export function markStoryTruncated(story: GoalStory, key: keyof GoalCoverage): void {
  Object.assign(story, reduce(story, { type: "truncate", key }));
}
export function boundStoryEvents(story: GoalStory): void {
  Object.assign(story, reduce(story, { type: "bound" }));
}
export function boundQuestionHistory(questions: GoalQuestion[]): GoalQuestion[] {
  return reduce(undefined, { type: "questions", questions })!.questions!;
}
/** Read only extension-owned records for an already authenticated goal lineage. */
export function readRecordedGoalStory(branch: unknown[], entryId: string): GoalStory | undefined {
  const result = step(initialState(entryId), { type: "restore", branch, source: "history" });
  if ("rejection" in result) throw new Error(result.rejection);
  return result.state.story;
}
export function mergeGoalStory(target: GoalStory | undefined, observed: GoalStory): GoalStory {
  return reduce(target, { type: "merge", observed })!;
}
export function recordGoalEvent(
  story: GoalStory,
  kind: GoalTimelineKind,
  text: string,
  taskId?: string,
  at = Date.now(),
  taskStatus?: GoalTaskStatus,
  id = randomUUID(),
): void {
  Object.assign(
    story,
    reduce(story, {
      type: "record",
      event: {
        id,
        at,
        kind,
        text,
        taskId,
        taskStatus,
      },
    }),
  );
}
export function validateGoalStory(value: unknown): asserts value is GoalStory | undefined {
  if (value === undefined) return; // old entries have no fabricated history
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid goal story");
  const story = value as GoalStory;
  if (
    story.coverage !== undefined &&
    (!story.coverage ||
      typeof story.coverage !== "object" ||
      Array.isArray(story.coverage) ||
      Object.entries(story.coverage).some(
        ([key, value]) =>
          ![
            "timelineTruncated",
            "activityTruncated",
            "questionsTruncated",
            "questionHistoryTruncated",
          ].includes(key) || typeof value !== "boolean",
      ))
  )
    throw new Error("Invalid goal history coverage");
  if (
    story.version !== 1 ||
    !Array.isArray(story.timeline) ||
    !Array.isArray(story.activity) ||
    story.timeline.length > GOAL_STORY_LIMIT ||
    story.activity.length > GOAL_STORY_LIMIT
  )
    throw new Error("Invalid goal story");
  if (
    Buffer.byteLength(JSON.stringify([story.timeline, story.activity])) > 128 * 1024 ||
    Buffer.byteLength(JSON.stringify(story.questions ?? [])) > 256 * 1024
  )
    throw new Error("Goal story exceeds transport budget");
  for (const events of [story.timeline, story.activity]) {
    const ids = new Set<string>();
    for (const event of events) {
      if (
        !event ||
        typeof event.id !== "string" ||
        !event.id ||
        event.id.length > 128 ||
        ids.has(event.id) ||
        !Number.isSafeInteger(event.at) ||
        event.at < 0 ||
        typeof event.text !== "string" ||
        !event.text.trim() ||
        event.text.length > 4000
      )
        throw new Error("Invalid goal story event");
      ids.add(event.id);
    }
  }
  if (story.questions !== undefined) {
    if (!Array.isArray(story.questions) || story.questions.length > 100)
      throw new Error("Invalid goal questions");
    const ids = new Set<string>();
    for (const q of story.questions) {
      if (
        !q ||
        typeof q.id !== "string" ||
        !q.id ||
        q.id.length > 128 ||
        ids.has(q.id) ||
        !Number.isSafeInteger(q.revision) ||
        q.revision < 1 ||
        !Number.isSafeInteger(q.at) ||
        q.at < 0 ||
        typeof q.workerEpoch !== "string" ||
        !q.workerEpoch ||
        q.workerEpoch.length > 128 ||
        !["pending", "answered", "cancelled"].includes(q.status) ||
        q.request?.kind !== "questionnaire" ||
        !validInteractionInput(q.request) ||
        (q.answer !== undefined && !validInteractionAnswer(q.request, q.answer)) ||
        (q.status === "pending" && (q.answer !== undefined || q.answeredAt !== undefined)) ||
        (q.status === "answered" && (!q.answer || q.answer.cancelled)) ||
        (q.status !== "pending" && (!Number.isSafeInteger(q.answeredAt) || q.answeredAt! < q.at))
      )
        throw new Error("Invalid goal question");
      if (
        q.attachmentIds !== undefined &&
        (!Array.isArray(q.attachmentIds) ||
          q.attachmentIds.length > 8 ||
          new Set(q.attachmentIds).size !== q.attachmentIds.length ||
          q.attachmentIds.some((id) => typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)))
      )
        throw new Error("Invalid goal question attachments");
      ids.add(q.id);
    }
  }
  for (const event of story.timeline) {
    if (
      (event.taskStatus !== undefined &&
        (event.kind !== "task" ||
          !["pending", "in_progress", "completed", "blocked"].includes(event.taskStatus))) ||
      ![
        "created",
        "started",
        "paused",
        "resumed",
        "blocked",
        "completed",
        "cleared",
        "edited",
        "task",
      ].includes(event.kind) ||
      (event.taskId !== undefined &&
        (typeof event.taskId !== "string" || !event.taskId || event.taskId.length > 128))
    )
      throw new Error("Invalid goal timeline event");
  }
}
