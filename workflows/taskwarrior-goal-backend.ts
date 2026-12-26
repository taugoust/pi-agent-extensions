import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { GoalBackendSettings } from "../shared/goal-backend-settings.ts";
import { localGoalDirectory } from "../shared/goal-backend-settings.ts";
import type {
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoals,
} from "./delegated-goals.ts";
import { processOwnerIdentity } from "../shared/process-owner.ts";
import type { GoalQuestionHistoryEvent } from "../shared/goal-question-history.ts";

export type GoalManagement = {
  repos?: string[];
  priority?: "H" | "M" | "L" | null;
  depends?: string[];
  wait?: string | null;
  scheduled?: string | null;
  piAuto?: boolean;
  linkedIssue?: string | null;
};

type GoalDetails = Record<
  string,
  {
    management: GoalManagement;
    startState: { state: "idle" | "queued" | "claimed"; runId: string | null };
  }
>;

/** A dedicated database shared by this host. Every operation is session-scoped. */
export class TaskwarriorGoalBackend {
  private revision = 0;
  private intents: DelegatedGoalIntent[] = [];
  private queuedGoals = false;
  private owner = processOwnerIdentity();
  constructor(
    readonly sessionId: string,
    private settings: GoalBackendSettings,
  ) {
    this.settings = { ...settings, taskData: localGoalDirectory(settings.taskData) };
  }

  private transaction<T>(action: string, fields: Record<string, unknown> = {}): T {
    const output = execFileSync(
      this.settings.flockBinary,
      [
        "-x",
        "-w",
        "10",
        join(this.settings.taskData, "pi-goals.lock"),
        this.settings.nodeBinary ?? "node",
        fileURLToPath(new URL("./taskwarrior-transaction.mjs", import.meta.url)),
      ],
      {
        input: JSON.stringify({
          action,
          session: this.sessionId,
          taskData: this.settings.taskData,
          binary: this.settings.taskBinary,
          owner: this.owner,
          ...fields,
        }),
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    const result = JSON.parse(output);
    this.queuedGoals = result.hasQueuedGoals === true;
    if (result.error) throw new Error(result.error);
    return result.value;
  }

  questionHistory(goalId: string): GoalQuestionHistoryEvent[] {
    return this.transaction("question-history", { goalId });
  }
  appendQuestionEvent(
    goalId: string,
    event: GoalQuestionHistoryEvent,
    legacyTarget?: { childId: string; workerEpoch: string },
  ) {
    this.transaction("question-event", { goalId, event, legacyTarget });
  }
  load(): DelegatedGoals {
    const state = this.transaction<DelegatedGoals>("load");
    this.revision = state.revision;
    return state;
  }
  save(state: DelegatedGoals, management?: { id?: string; change: GoalManagement }) {
    this.transaction("save", {
      state,
      expectedRevision: this.revision,
      expectedIntents: this.intents,
      management,
    });
    this.revision = state.revision;
  }
  loadIntent(): DelegatedGoalIntent[] {
    this.intents = this.transaction("intents");
    return structuredClone(this.intents);
  }
  saveIntent(intents: DelegatedGoalIntent[] | null) {
    this.transaction("journal", { intents: intents ?? [], expected: this.intents });
    this.intents = structuredClone(intents ?? []);
  }
  details(): GoalDetails {
    return this.transaction("details");
  }
  /** One locked read. It does not update the registry's optimistic write fences. */
  inspection(): { state: DelegatedGoals; intents: DelegatedGoalIntent[]; pending: string[] } {
    return this.transaction("inspection");
  }
  management(id: string): GoalManagement {
    return this.transaction("management", { id });
  }
  edit(id: string, change: GoalManagement) {
    this.transaction("edit", { id, change });
  }
  authorize(request: DelegatedGoalRequest, cwd: string, limits?: unknown): boolean {
    return this.transaction("authorize", { request, cwd, limits });
  }
  /** Updated by existing locked reads and writes, without another Taskwarrior export. */
  hasQueuedGoals(): boolean {
    return this.queuedGoals;
  }
  ready(): Array<{ request: DelegatedGoalRequest; cwd: string; limits?: unknown }> {
    return this.transaction("ready");
  }
  cancel(id: string) {
    this.transaction("cancel", { id });
  }
  denialBudget(id: string) {
    return this.transaction<{ total: number; consecutive: number; stopped: boolean }>(
      "denial-budget",
      { id },
    );
  }
  updateDenialBudget(id: string, budget: { total: number; consecutive: number; stopped: boolean }) {
    this.transaction("denial-budget-update", { id, budget });
  }
}
