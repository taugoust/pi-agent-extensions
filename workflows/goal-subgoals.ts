import type { DelegatedGoalEntry } from "./delegated-goal-contract.ts";

export type SubGoal = {
  id: string;
  objective: string;
  status: DelegatedGoalEntry["status"];
  taskCount: number;
  completedTasks: number;
  waiting: string | null;
  subGoals?: SubGoal[];
};

/** Nests each child Goal under its parent. Task counts stay the Goal's own. */
export function subGoalTree(
  children: Array<Pick<DelegatedGoalEntry, "id" | "text" | "status" | "tasks" | "waiting">>,
  parentOf: (id: string) => string,
): Map<string, SubGoal[]> {
  const views = new Map<string, SubGoal>(
    children.map((entry) => [
      entry.id,
      {
        id: entry.id,
        objective: entry.text,
        status: entry.status,
        taskCount: entry.tasks.length,
        completedTasks: entry.tasks.filter((task) => task.status === "completed").length,
        waiting: entry.waiting ?? null,
      },
    ]),
  );
  const tree = new Map<string, SubGoal[]>();
  for (const view of views.values()) {
    const parent = parentOf(view.id);
    if (!tree.has(parent)) tree.set(parent, []);
    tree.get(parent)!.push(view);
    const parentView = views.get(parent);
    if (parentView) parentView.subGoals = tree.get(parent);
  }
  return tree;
}

export const WAITING_FOR_SUBGOALS = "Own work is complete. Waiting for subGoals.";

const finished = (subGoals: SubGoal[] = []): boolean =>
  subGoals.every((child) => child.status === "complete" && finished(child.subGoals));

/** A paused Goal whose last status event is its own completion is waiting for its subGoals. */
export function waitingForSubGoals(entry: Pick<DelegatedGoalEntry, "status" | "story">): boolean {
  const statusEvent = entry.story?.timeline.findLast((event) =>
    ["completed", "resumed", "blocked", "paused"].includes(event.kind),
  );
  return entry.status === "paused" && statusEvent?.kind === "completed";
}

/** A Goal completed in this write with open subGoals waits for them. A waiting Goal whose own
 * tasks and subGoals are all complete completes. A Goal that was already complete stays so. */
export function masterStatus(
  entry: DelegatedGoalEntry,
  subGoals: SubGoal[] | undefined,
  completedNow: boolean,
): "paused" | "complete" | undefined {
  if (entry.status === "complete" && completedNow && !finished(subGoals)) return "paused";
  if (
    waitingForSubGoals(entry) &&
    finished(subGoals) &&
    entry.tasks.every((task) => task.status === "completed")
  )
    return "complete";
}
