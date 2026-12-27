import { TaskwarriorGoalBackend } from "../workflows/taskwarrior-goal-backend.ts";
import { configureGoalBackend, goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { after } from "node:test";

const root = mkdtempSync(join(tmpdir(), "goal-store-tests-"));
configureGoalBackend({ taskData: join(root, "tasks") });
after(() => rmSync(root, { recursive: true, force: true }));

/** Each fixture uses an independent real Taskwarrior database. No user taskrc is read. */
export function goalStoreFixture(root: string) {
  const previous = goalBackendSettings();
  configureGoalBackend({ ...previous, taskData: join(root, "taskwarrior") });
  return () => configureGoalBackend(previous);
}

export async function savedGoalStore(sessionId: string) {
  const store = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  await store.load();
  await store.loadIntent();
  return store;
}

/** Native fixtures could journal absent entries. Taskwarrior journals belong to tasks. */
export async function seedGoalIntents(store: TaskwarriorGoalBackend, intents: any[]) {
  const state = await store.load();
  for (const intent of intents) {
    if (state.entries.some((entry) => entry.id === intent.entryId)) continue;
    state.entries.push({
      id: intent.entryId,
      revision: intent.expectedEntryRevision,
      text: "Other Goal",
      status: "paused",
      tasks: [],
      child: null,
      tokenBudget: null,
      tokensUsed: 0,
      automaticTurns: 0,
      noProgressTurns: 0,
      summary: null,
      waiting: null,
    });
  }
  state.revision++;
  await store.save(state);
  await store.saveIntent(intents);
}
