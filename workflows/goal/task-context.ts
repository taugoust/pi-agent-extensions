/**
 * Goal data shown to the model on every call.
 *
 * Providers cache the request prefix, and the Claude bridge replays Pi's history into a Claude
 * Code session. Both only stay warm while each request repeats the previous one and adds messages
 * at the end. So the Goal data is never moved or removed: a snapshot is added after the last
 * message only when the data changed, and stays after that message on later calls. Snapshots are
 * saved in the session so a reload places them the same way.
 */
export const GOAL_TASK_CONTEXT_TYPE = "goal-task-context";
/** Session entry type that saves a snapshot and the message it follows. */
export const GOAL_TASK_SNAPSHOT_ENTRY = "goal-task-context-snapshot";

export type GoalTaskSnapshot = {
  version: 1;
  goalId: string;
  /** Identity of the message the snapshot follows. */
  anchor: string;
  content: string;
};

type Message = { role?: string; customType?: string; timestamp?: number; toolCallId?: string };

export function messageAnchor(message: unknown): string {
  const m = (message ?? {}) as Message;
  return JSON.stringify([m.role ?? null, m.timestamp ?? null, m.toolCallId ?? null]);
}

function isTaskContext(message: unknown) {
  const m = (message ?? {}) as Message;
  return m.role === "custom" && m.customType === GOAL_TASK_CONTEXT_TYPE;
}

/**
 * Place the current Goal's snapshots after their messages. Returns `snapshot` when the data
 * changed since the latest placed snapshot; the caller saves it.
 */
export function placeGoalTaskContext<T>(
  messages: readonly T[],
  snapshots: readonly GoalTaskSnapshot[],
  current: { goalId: string; content: string } | undefined,
): { messages: T[]; snapshot?: GoalTaskSnapshot } {
  const history = messages.filter((message) => !isTaskContext(message));
  if (!current) return { messages: history };
  // The latest snapshot for an anchor wins, so a retried call does not stack copies.
  const byAnchor = new Map<string, GoalTaskSnapshot>();
  for (const snapshot of snapshots)
    if (snapshot.goalId === current.goalId) byAnchor.set(snapshot.anchor, snapshot);
  const placed: T[] = [];
  let latest: string | undefined;
  for (const message of history) {
    placed.push(message);
    const snapshot = byAnchor.get(messageAnchor(message));
    if (!snapshot) continue;
    placed.push(taskContextMessage(snapshot.content, message) as T);
    latest = snapshot.content;
  }
  if (latest === current.content || history.length === 0) return { messages: placed };
  const anchor = history[history.length - 1];
  const snapshot: GoalTaskSnapshot = {
    version: 1,
    goalId: current.goalId,
    anchor: messageAnchor(anchor),
    content: current.content,
  };
  // A snapshot for the same anchor replaces the one placed there.
  if (byAnchor.has(snapshot.anchor)) placed.pop();
  placed.push(taskContextMessage(snapshot.content, anchor) as T);
  return { messages: placed, snapshot };
}

export function isGoalTaskSnapshot(value: unknown): value is GoalTaskSnapshot {
  const v = value as Partial<GoalTaskSnapshot> | undefined;
  return (
    v?.version === 1 &&
    typeof v.goalId === "string" &&
    typeof v.anchor === "string" &&
    typeof v.content === "string"
  );
}

function taskContextMessage(content: string, anchor: unknown) {
  return {
    role: "custom",
    customType: GOAL_TASK_CONTEXT_TYPE,
    content,
    display: false,
    // Keep timestamps ordered: Pi's context estimate ignores an assistant message's usage when a
    // later-placed message is older.
    timestamp: (anchor as Message).timestamp ?? 0,
  };
}
