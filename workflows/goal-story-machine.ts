import {
  GOAL_STORY_LIMIT,
  type GoalStory,
  type GoalQuestion,
  type GoalCoverage,
  type GoalTimelineEvent,
  type GoalActivityEvent,
  type GoalTaskStatus,
  type GoalTimelineKind,
} from "./goal-story-contract.ts";
import { validateGoalStory } from "./goal-story.ts";
export const GOAL_STORY_ENTRY = "delegated-goal-story-v1";
import type { ProgressStep } from "../shared/goal-checklist.ts";
export type Observation = {
  status: string;
  tasks: ProgressStep[];
};
export type State = {
  entryId: string;
  story: GoalStory | undefined;
  previous?: Observation;
  notifications: string[];
};
export type Event =
  | { type: "restore"; branch: unknown[]; source: "recorder" | "history" }
  | { type: "baseline"; observation: Observation }
  | { type: "observe"; observation: Observation; at: number; ids: string[] }
  | { type: "activity"; id: string; eventId: string; text: string; at: number }
  | { type: "record"; event: GoalTimelineEvent }
  | { type: "bound" }
  | { type: "truncate"; key: keyof GoalCoverage }
  | { type: "questions"; questions: GoalQuestion[] }
  | { type: "merge"; observed: GoalStory };
export type Result =
  | { state: State; persist: false | ReturnType<typeof snapshot> }
  | { rejection: string };

export function emptyGoalStory(): GoalStory {
  return {
    version: 1,
    timeline: [],
    activity: [],
    questions: [],
    coverage: { timelineTruncated: false, activityTruncated: false, questionsTruncated: false },
  };
}
export function initialState(entryId: string, story?: GoalStory): State {
  return { entryId, story: structuredClone(story), notifications: [] };
}
function truncate(story: GoalStory, key: keyof GoalCoverage): void {
  (story.coverage ??= {})[key] = true;
}
function bound(story: GoalStory): void {
  for (const key of ["timeline", "activity"] as const)
    if (story[key].length > GOAL_STORY_LIMIT) {
      story[key].splice(0, story[key].length - GOAL_STORY_LIMIT);
      truncate(story, key === "timeline" ? "timelineTruncated" : "activityTruncated");
    }
  while (Buffer.byteLength(JSON.stringify([story.timeline, story.activity])) > 128 * 1024) {
    if (!story.timeline.length && !story.activity.length) break;
    if (
      !story.activity.length ||
      (story.timeline.length && story.timeline[0].at <= story.activity[0].at)
    ) {
      story.timeline.shift();
      truncate(story, "timelineTruncated");
    } else {
      story.activity.shift();
      truncate(story, "activityTruncated");
    }
  }
}
function boundQuestions(questions: GoalQuestion[]): GoalQuestion[] {
  const result = [...questions];
  while (result.length > 100 || Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) {
    const index = result.findIndex((question) => question.status !== "pending");
    if (index < 0) throw new Error("Pending goal questions exceed history capacity");
    result.splice(index, 1);
  }
  return result;
}
function record(story: GoalStory, event: GoalTimelineEvent): void {
  story.timeline.push({
    id: event.id,
    at: event.at,
    kind: event.kind,
    text: event.text.slice(0, 4000),
    ...(event.taskId ? { taskId: event.taskId } : {}),
    ...(event.taskStatus ? { taskStatus: event.taskStatus } : {}),
  });
  bound(story);
}
function merge(target: GoalStory | undefined, observed: GoalStory): GoalStory {
  validateGoalStory(observed);
  const merged = structuredClone(target ?? emptyGoalStory());
  function events<T extends GoalActivityEvent>(before: T[], incoming: T[]): T[] {
    const result = new Map(before.map((event) => [event.id, event]));
    for (const event of incoming) {
      const prior = result.get(event.id);
      if (prior && JSON.stringify(prior) !== JSON.stringify(event))
        throw new Error("Goal story event identity changed");
      result.set(event.id, event);
    }
    return [...result.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  }
  merged.coverage = {};
  for (const key of ["timelineTruncated", "activityTruncated", "questionsTruncated"] as const) {
    const before = target?.coverage?.[key],
      incoming = observed.coverage?.[key];
    // Legacy absence is unknown, never evidence of complete history.
    if (before === true || incoming === true) merged.coverage[key] = true;
    else if ((!target || before === false) && incoming === false) merged.coverage[key] = false;
  }
  // This journal has one canonical writer in Taskwarrior. Child observations must not
  // resurrect evicted events or erase its retention coverage.
  const history = target?.questionHistory !== undefined ? target : observed;
  if (history.questionHistory !== undefined)
    merged.questionHistory = structuredClone(history.questionHistory);
  if (history.coverage?.questionHistoryTruncated !== undefined)
    merged.coverage.questionHistoryTruncated = history.coverage.questionHistoryTruncated;
  merged.timeline = events(merged.timeline, observed.timeline);
  merged.activity = events(merged.activity, observed.activity);
  const questions = new Map((merged.questions ?? []).map((question) => [question.id, question]));
  for (const question of observed.questions ?? []) {
    const prior = questions.get(question.id);
    if (
      prior &&
      (prior.workerEpoch !== question.workerEpoch ||
        JSON.stringify(prior.request) !== JSON.stringify(question.request) ||
        JSON.stringify(prior.attachmentIds ?? []) !== JSON.stringify(question.attachmentIds ?? []))
    )
      throw new Error("Goal question identity changed");
    if (!prior || question.revision > prior.revision)
      questions.set(question.id, structuredClone(question));
    else if (
      question.revision === prior.revision &&
      JSON.stringify(prior) !== JSON.stringify(question)
    )
      throw new Error("Goal question revision conflict");
  }
  merged.questions = boundQuestions(
    [...questions.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
  );
  if (merged.questions.length < questions.size) truncate(merged, "questionsTruncated");
  bound(merged);
  return merged;
}
function restore(state: State, event: Extract<Event, { type: "restore" }>): void {
  let questions: GoalQuestion[] | undefined, questionsTruncated: boolean | undefined;
  for (const raw of event.branch) {
    const entry = raw as {
      type?: string;
      customType?: string;
      data?: {
        entryId?: string;
        story?: GoalStory;
        previous?: Observation;
        notifications?: string[];
        questions?: GoalQuestion[];
        truncated?: boolean;
      };
    };
    if (entry.type !== "custom" || entry.data?.entryId !== state.entryId) continue;
    if (entry.customType === GOAL_STORY_ENTRY) {
      if (event.source === "recorder" || entry.data.story) {
        validateGoalStory(entry.data.story);
        if (entry.data.story) state.story = structuredClone(entry.data.story);
      }
      if (event.source === "recorder") {
        state.previous = structuredClone(entry.data.previous);
        state.notifications = [...new Set(entry.data.notifications ?? [])];
      }
    }
    if (event.source === "history" && entry.customType === "delegated-goal-questions-v1") {
      validateGoalStory({
        version: 1,
        timeline: [],
        activity: [],
        questions: entry.data.questions,
      });
      questions = structuredClone(entry.data.questions ?? []);
      questionsTruncated =
        typeof entry.data.truncated === "boolean" ? entry.data.truncated : undefined;
    }
  }
  if (questions) {
    const { questionsTruncated: _previous, ...coverage } = state.story?.coverage ?? {};
    state.story = {
      ...(state.story ?? emptyGoalStory()),
      questions,
      coverage: {
        ...coverage,
        ...(questionsTruncated === undefined ? {} : { questionsTruncated }),
      },
    };
  }
}

/** All transition decisions are pure. Time, IDs and notification hashes come from the shell. */
export function step(current: State, event: Event): Result {
  const state = structuredClone(current);
  try {
    if (event.type === "restore") {
      restore(state, event);
      return { state, persist: false };
    }
    if (event.type === "baseline") {
      state.previous = structuredClone(event.observation);
      return { state, persist: snapshot(state) };
    }
    if (event.type === "merge") {
      state.story = merge(state.story, event.observed);
      return { state, persist: false };
    }
    const story = (state.story ??= emptyGoalStory());
    switch (event.type) {
      case "observe": {
        const { ids, at } = event;
        const before = JSON.stringify(story);
        let nextId = 0;
        function append(kind: GoalTimelineKind, text: string, taskId?: string, status?: string) {
          const id = ids[nextId++];
          if (!id) throw new Error("Missing goal story event ID");
          record(story, {
            id,
            at,
            kind,
            text,
            ...(taskId ? { taskId } : {}),
            ...(["pending", "in_progress", "completed", "blocked"].includes(status ?? "")
              ? { taskStatus: status as GoalTaskStatus }
              : {}),
          });
        }
        if (state.previous) {
          if (state.previous.status !== event.observation.status) {
            const status = event.observation.status;
            const kind =
              status === "complete"
                ? "completed"
                : status === "active"
                  ? "resumed"
                  : status === "blocked"
                    ? "blocked"
                    : "paused";
            append(kind, `Goal ${status.replaceAll("_", " ")}`);
          }
          const tasks = new Map(state.previous.tasks.map((task) => [task.id, task]));
          for (const task of event.observation.tasks) {
            const prior = tasks.get(task.id);
            if (!prior || prior.status !== task.status || prior.text !== task.text)
              append(
                "task",
                `${task.text}: ${task.status.replaceAll("_", " ")}`,
                task.id,
                task.status,
              );
          }
          const present = new Set(event.observation.tasks.map((task) => task.id));
          for (const task of state.previous.tasks)
            if (!present.has(task.id)) append("task", `Task removed: ${task.text}`, task.id);
        }
        state.previous = structuredClone(event.observation);
        return { state, persist: before !== JSON.stringify(story) ? snapshot(state) : false };
      }
      case "activity":
        if (!event.id || state.notifications.includes(event.id) || !event.text.trim())
          return { state, persist: false };
        state.notifications.push(event.id);
        story.activity.push({
          id: event.eventId,
          at: event.at,
          text: event.text.trim().slice(0, 4000),
        });
        bound(story);
        return { state, persist: snapshot(state) };
      case "record":
        record(story, event.event);
        break;
      case "bound":
        bound(story);
        break;
      case "truncate":
        truncate(story, event.key);
        break;
      case "questions":
        story.questions = boundQuestions(event.questions);
        break;
    }
    return { state, persist: false };
  } catch (error) {
    return { rejection: error instanceof Error ? error.message : String(error) };
  }
}

/** Snapshot transport bounds the durable dedupe list, not the live notification set. */
function snapshot(state: State) {
  return {
    entryId: state.entryId,
    story: structuredClone(state.story),
    previous: structuredClone(state.previous),
    notifications: state.notifications.slice(-GOAL_STORY_LIMIT),
  };
}
