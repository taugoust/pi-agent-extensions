import { randomUUID } from "node:crypto";
import { initialState, step, type Event } from "./goal-story-machine.ts";
import type {
  GoalStory,
  GoalQuestion,
  GoalCoverage,
  GoalTimelineKind,
  GoalTaskStatus,
} from "./goal-story-contract.ts";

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
  id: string = randomUUID(),
): void {
  Object.assign(
    story,
    reduce(story, {
      type: "record",
      event: { id, at, kind, text, taskId, taskStatus },
    }),
  );
}
