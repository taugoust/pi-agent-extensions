import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import type { GoalBackendSettings } from "../shared/goal-backend-settings.ts";
import { localGoalDirectory } from "../shared/goal-backend-settings.ts";
import type { GoalBackend, GoalManagement } from "./goal-backend.ts";
import type {
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoals,
} from "./delegated-goals.ts";
import { delegatedGoalStore } from "./delegated-goal-store.ts";
import { validateDelegatedGoals } from "./delegated-goals.ts";
import { processOwnerIdentity } from "../shared/process-owner.ts";

/** A dedicated database shared by this host. Every operation is session-scoped. */
export class TaskwarriorGoalBackend implements GoalBackend {
  readonly kind = "taskwarrior";
  private revision = 0;
  private intents: DelegatedGoalIntent[] = [];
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
    if (result.error) throw new Error(result.error);
    return result.value;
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
  details(): ReturnType<NonNullable<GoalBackend["details"]>> {
    return this.transaction("details");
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
  ready(): Array<{ request: DelegatedGoalRequest; cwd: string; limits?: unknown }> {
    return this.transaction("ready");
  }
  cancel(id: string) {
    this.transaction("cancel", { id });
  }
  /** One-way and idempotent. Never rewrites or removes the native catalog. */
  importNative(root?: string): string[] {
    const native = delegatedGoalStore(this.sessionId, root);
    if (native.loadIntent().length)
      throw new Error("Reconcile native Goal execution before import");
    const state = native.load();
    validateDelegatedGoals(state);
    if (state.entries.some((entry) => entry.status === "active"))
      throw new Error("Pause native Goals before import");
    return this.transaction("import", { state });
  }
}
