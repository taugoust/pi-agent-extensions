/** Presentation-only DTO shared by Pi renderers and native transcript adapters.
 * Never substitute this for model-facing content or canonical Goal state.
 */
export const GOAL_MANAGE_ACTIONS = [
  "status",
  "list",
  "start",
  "create",
  "update",
  "pause",
  "resume",
  "clear",
  "complete",
] as const;
export type GoalManageAction = (typeof GOAL_MANAGE_ACTIONS)[number];

/** What the user sees of one goal. */
export type GoalSummary = {
  objective: string;
  status: string;
  waiting: boolean;
  tasksDone: number;
  taskCount: number;
  subGoals?: GoalSummary[];
  piAuto?: { draftId: string | null; checkedAt: number | null; summary: string };
};

/** Summarise a current or saved goal view for display. */
export function goalSummary(view: unknown): GoalSummary | undefined {
  const goal = record(view);
  const objective = goal?.objective ?? goal?.text;
  if (typeof objective !== "string" || typeof goal?.status !== "string") return undefined;
  const tasks = Array.isArray(goal.tasks) ? goal.tasks : undefined;
  const done = tasks?.filter((task) => record(task)?.status === "completed").length;
  const piAuto = record(goal.piAuto);
  return {
    objective,
    status: goal.status,
    waiting: !!goal.waiting,
    tasksDone: done ?? (Number(goal.completedTasks) || 0),
    taskCount: tasks?.length ?? (Number(goal.taskCount) || 0),
    ...(Array.isArray(goal.subGoals)
      ? { subGoals: goal.subGoals.map(goalSummary).filter(Boolean) as GoalSummary[] }
      : {}),
    ...(piAuto &&
    (piAuto.draftId === null || typeof piAuto.draftId === "string") &&
    (piAuto.checkedAt === null ||
      (typeof piAuto.checkedAt === "number" &&
        Number.isSafeInteger(piAuto.checkedAt) &&
        piAuto.checkedAt >= 0 &&
        piAuto.checkedAt <= 8_640_000_000_000_000)) &&
    typeof piAuto.summary === "string"
      ? {
          piAuto: {
            draftId: piAuto.draftId,
            checkedAt: piAuto.checkedAt,
            summary: piAuto.summary,
          },
        }
      : {}),
  };
}

export function goalManagePresentation(
  action: GoalManageAction,
  objective?: string,
  summary?: { goal?: GoalSummary; goals?: GoalSummary[]; brief?: string },
) {
  return { version: 1 as const, tool: "goal_manage" as const, action, objective, ...summary };
}

const STATUS_WORDS: Record<string, string> = {
  active: "Running",
  queued: "Queued",
  paused: "Paused",
  blocked: "Blocked",
  usage_limited: "Stopped at the usage limit",
  budget_limited: "Stopped at the token budget",
  complete: "Complete",
  cleared: "Cleared",
};

/** One sentence with the goal's state and task progress, like "Paused. 1 of 2 tasks done." */
function progressLine(goal: GoalSummary): string {
  const state = goal.status === "active" && goal.waiting ? "Waiting" : STATUS_WORDS[goal.status];
  const tasks = goal.taskCount
    ? `${goal.tasksDone} of ${goal.taskCount} ${goal.taskCount === 1 ? "task" : "tasks"} done.`
    : "No tasks.";
  const children = goal.subGoals;
  const progress = children?.length
    ? ` ${children.filter((child) => child.status === "complete").length} of ` +
      `${children.length} subGoals done.`
    : "";
  return `${state ?? goal.status}. ${tasks}${progress}`;
}

/** The first line of an objective, cut to fit a list row. */
function shortObjective(objective: string): string {
  const line = objective.trim().split("\n")[0];
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

function piAutoLines(goal: GoalSummary): string[] {
  if (!goal.piAuto) return [];
  const { draftId, checkedAt, summary } = goal.piAuto;
  // Only what is known. A Goal that hasn't started a Draft has nothing to report yet.
  const checked =
    typeof checkedAt === "number" &&
    Number.isSafeInteger(checkedAt) &&
    checkedAt >= 0 &&
    checkedAt <= 8_640_000_000_000_000;
  return [
    ...(draftId ? [`Draft ${draftId}.`] : []),
    ...(checked ? [summary, `VM resources checked at ${new Date(checkedAt).toISOString()}.`] : []),
  ];
}

function savedGoalsText(goals: GoalSummary[]): string {
  if (!goals.length) return "No saved goals.";
  const count = `${goals.length} saved ${goals.length === 1 ? "goal" : "goals"}.`;
  const rows = goals.map((goal) =>
    [`• ${shortObjective(goal.objective)}`, progressLine(goal), ...piAutoLines(goal)].join("\n  "),
  );
  return [count, ...rows].join("\n");
}

function isSummary(value: unknown): value is GoalSummary {
  const goal = record(value);
  return typeof goal?.objective === "string" && typeof goal.status === "string";
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Unknown/partial arguments must not leak raw JSON into the call title. */
export function goalManageTitle(args: unknown): string {
  const action = record(args)?.action;
  return `Goal manage${record(args)?.scope === "saved" ? " saved" : ""}${
    GOAL_MANAGE_ACTIONS.includes(action as GoalManageAction) ? ` ${action}` : ""
  }`;
}

/** Use structured objective data, never regex-parse the machine contract.
 * Errors and missing objectives keep their original diagnostic text.
 */
export function normalizeGoalManageDisplay(
  result: {
    content?: readonly { type: string; text?: string }[];
    details?: unknown;
    isError?: boolean;
  },
  isError = false,
  expanded = false,
): { text: string; isError: boolean } {
  const details = record(result.details);
  const failed = isError || result.isError === true;
  const metadata = record(details?.presentation);
  const current = metadata?.version === 1 && metadata.tool === "goal_manage";
  const goals = current ? metadata.goals : undefined;
  if (!failed && Array.isArray(goals) && goals.every(isSummary))
    return { text: savedGoalsText(goals), isError: false };
  const objective = current ? metadata.objective : record(details?.goal)?.objective;
  if (!failed && typeof objective === "string" && objective.trim()) {
    const goal = current && isSummary(metadata.goal) ? metadata.goal : undefined;
    const brief = current ? metadata.brief : record(details?.goal)?.brief;
    const lines = [
      `Objective: ${objective}`,
      ...(goal ? [progressLine(goal), ...piAutoLines(goal)] : []),
    ];
    if (expanded && typeof brief === "string" && brief.trim()) lines.push(`Brief:\n${brief}`);
    return { text: lines.join("\n"), isError: false };
  }
  return {
    text:
      result.content
        ?.filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("\n") ?? "",
    isError: failed,
  };
}
