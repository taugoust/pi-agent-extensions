import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { GoalBackendSettings } from "../shared/goal-backend-settings.ts";
import { localGoalDirectory } from "../shared/goal-backend-settings.ts";
import type {
  DelegatedGoalEntry,
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoals,
} from "./delegated-goal-contract.ts";
import { processOwnerIdentity } from "../shared/process-owner.ts";
import type { GoalQuestionHistoryEvent } from "../shared/goal-question-history.ts";
import type { SubGoal } from "./goal-subgoals.ts";

export type GoalManagement = {
  repos?: string[];
  priority?: "H" | "M" | "L" | null;
  depends?: string[];
  wait?: string | null;
  scheduled?: string | null;
  piAuto?: boolean;
  linkedIssue?: string | null;
  parent?: string | null;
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
  private lane: Promise<void> = Promise.resolve();
  loadedDetails: GoalDetails = {};
  private owner = processOwnerIdentity();
  constructor(
    readonly sessionId: string,
    private settings: GoalBackendSettings,
  ) {
    this.settings = { ...settings, taskData: localGoalDirectory(settings.taskData) };
  }

  private async transaction<T>(action: string, fields: Record<string, unknown> = {}): Promise<T> {
    fields = structuredClone(fields);
    const previous = this.lane;
    let release!: () => void;
    this.lane = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      if (action === "save") {
        fields.expectedRevision = this.revision;
        fields.expectedIntents = this.intents;
      }
      if (action === "journal") fields.expected = this.intents;
      const output = await new Promise<string>((resolve, reject) => {
        const child = execFile(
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
            encoding: "utf8",
            timeout: 30000,
            maxBuffer: 16 * 1024 * 1024,
          },
          (error, stdout) => (error ? reject(error) : resolve(stdout)),
        );
        child.stdin!.on("error", reject);
        child.stdin!.end(
          JSON.stringify({
            action,
            session: this.sessionId,
            taskData: this.settings.taskData,
            binary: this.settings.taskBinary,
            owner: this.owner,
            ...fields,
          }),
        );
      });
      const result = JSON.parse(output);
      if (result.hasQueuedGoals !== undefined) this.queuedGoals = result.hasQueuedGoals;
      if (result.error) throw new Error(result.error);
      this.loadedDetails = result.ownerRead
        ? result.details
        : { ...this.loadedDetails, ...result.details };
      if (action === "load") this.revision = result.value.revision;
      if (action === "initialize") {
        this.revision = result.value.state.revision;
        this.intents = structuredClone(result.value.intents);
      }
      if (action === "save") this.revision = (fields.state as DelegatedGoals).revision;
      if (action === "intents") this.intents = structuredClone(result.value);
      if (action === "journal")
        this.intents = structuredClone(fields.intents as DelegatedGoalIntent[]);
      return result.value as T;
    } finally {
      release();
    }
  }

  questionHistory(goalId: string): Promise<GoalQuestionHistoryEvent[]> {
    return this.transaction("question-history", { goalId });
  }
  appendQuestionEvent(
    goalId: string,
    event: GoalQuestionHistoryEvent,
    legacyTarget?: { childId: string; workerEpoch: string },
  ) {
    return this.transaction<void>("question-event", { goalId, event, legacyTarget });
  }
  initialize() {
    return this.transaction<{ state: DelegatedGoals; intents: DelegatedGoalIntent[] }>(
      "initialize",
    );
  }
  load(): Promise<DelegatedGoals> {
    return this.transaction("load");
  }
  save(state: DelegatedGoals, management?: { id?: string; change: GoalManagement }) {
    return this.transaction<DelegatedGoals | undefined>("save", { state, management });
  }
  loadIntent(): Promise<DelegatedGoalIntent[]> {
    return this.transaction("intents");
  }
  saveIntent(intents: DelegatedGoalIntent[] | null) {
    return this.transaction<void>("journal", { intents: intents ?? [] });
  }
  /** One locked read. It does not update the registry's optimistic write fences. */
  inspection(
    id?: string,
  ): Promise<{ state: DelegatedGoals; intents: DelegatedGoalIntent[]; pending: string[] }> {
    return this.transaction("inspection", { id });
  }
  /** Reads one saved Goal by ID from any owner session, for its own coordinator. */
  savedGoal(
    goalId: string,
  ): Promise<(DelegatedGoalEntry & { parent?: string; subGoals: SubGoal[] }) | undefined> {
    return this.transaction("saved-goal", { goalId });
  }
  edit(id: string, change: GoalManagement) {
    return this.transaction<void>("edit", { id, change });
  }
  authorize(request: DelegatedGoalRequest, cwd: string, limits?: unknown): Promise<boolean> {
    return this.transaction("authorize", { request, cwd, limits });
  }
  /** Updated by existing locked reads and writes, without another Taskwarrior export. */
  hasQueuedGoals(): boolean {
    return this.queuedGoals;
  }
  ready(): Promise<
    Array<{ request: DelegatedGoalRequest; cwd: string; limits?: unknown; repos?: string[] }>
  > {
    return this.transaction("ready");
  }
  cancel(id: string) {
    return this.transaction<void>("cancel", { id });
  }
  denialBudget(id: string) {
    return this.transaction<{ total: number; consecutive: number; stopped: boolean }>(
      "denial-budget",
      { id },
    );
  }
  updateDenialBudget(id: string, budget: { total: number; consecutive: number; stopped: boolean }) {
    return this.transaction<void>("denial-budget-update", { id, budget });
  }
}
