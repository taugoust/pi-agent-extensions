/** Pure policy queries for local Goal completion. Shells supply observed facts. */
export const MAX_COMPLETION_SUMMARY_LENGTH = 4_000;

export type CompletionQueryEvent =
  | { type: "admission"; stage: "goal"; hasGoal: boolean }
  | { type: "admission"; stage: "workflow"; status: string; ownsWorkflow: boolean }
  | { type: "admission"; stage: "run"; ownsRun: boolean; budgetWrapUp: boolean }
  | { type: "admission"; stage: "stale"; staleReason?: string }
  | { type: "admission"; stage: "status"; status: string; budgetWrapUp: boolean }
  | { type: "summary"; summary: string; mode?: "rejection" | "contradiction" }
  | {
      type: "same_goal_completion_state";
      expected: GoalCompletionIdentity;
      current?: GoalCompletionIdentity;
    }
  | { type: "completion_effects"; status: string }
  | { type: "worker_gate_mode"; dedicatedGoalChild: string | undefined }
  | { type: "worker_controller"; sessionId: string; controller: unknown }
  | { type: "worker_inventory"; inventory: unknown }
  | { type: "worker_inventory_error"; error: unknown }
  | { type: "pr_gate"; observations: readonly PrGateObservation[] };

export interface GoalCompletionIdentity {
  id: string;
  activationId?: string;
  revision?: number;
  status: string;
}

export interface PrGateObservation {
  title?: string;
  url: string;
  verdict: string;
  state: string;
  ci?: string;
}

export type CompletionAdmissionRejection =
  | { reason: "no_goal" }
  | { reason: "workflow_not_owned" }
  | { reason: "run_not_owned" }
  | { reason: "stale"; detail: string }
  | { reason: "inactive"; detail: string };

export type CompletionQueryResult =
  | { type: "admission_result"; rejection?: CompletionAdmissionRejection }
  | { type: "summary_result"; rejection?: string; contradictory: boolean }
  | { type: "completion_state_result"; matches: boolean }
  | { type: "completion_effects_result"; recordUsage: boolean }
  | { type: "worker_gate_mode_result"; inspectWorkers: boolean }
  | { type: "worker_controller_result"; rejection?: string }
  | { type: "worker_inventory_result"; rejection?: string; workerIds?: string[] }
  | { type: "worker_inventory_error_result"; rejection: string }
  | { type: "pr_gate_result"; rejection?: string };

export type CompletionQueryResultFor<E extends CompletionQueryEvent> = E extends {
  type: "admission";
}
  ? Extract<CompletionQueryResult, { type: "admission_result" }>
  : E extends { type: "summary" }
    ? Extract<CompletionQueryResult, { type: "summary_result" }>
    : E extends { type: "same_goal_completion_state" }
      ? Extract<CompletionQueryResult, { type: "completion_state_result" }>
      : E extends { type: "completion_effects" }
        ? Extract<CompletionQueryResult, { type: "completion_effects_result" }>
        : E extends { type: "worker_gate_mode" }
          ? Extract<CompletionQueryResult, { type: "worker_gate_mode_result" }>
          : E extends { type: "worker_controller" }
            ? Extract<CompletionQueryResult, { type: "worker_controller_result" }>
            : E extends { type: "worker_inventory" }
              ? Extract<CompletionQueryResult, { type: "worker_inventory_result" }>
              : E extends { type: "worker_inventory_error" }
                ? Extract<CompletionQueryResult, { type: "worker_inventory_error_result" }>
                : Extract<CompletionQueryResult, { type: "pr_gate_result" }>;

const CONTRADICTORY_COMPLETION_PATTERNS = [
  /(?<!could\s)\bnot\s+(?:yet\s+)?(?:complete|completed|done|finished)\b/i,
  /\bstill\s+(?:incomplete|failing|failing\s+tests?|fails?)\b/i,
  /\btests?\s+(?:still\s+)?fail(?:ing)?\b/i,
] as const;

/** Independent, pure completion-gate queries dispatched by the main lifecycle machine. */
export function completionQuery(event: CompletionQueryEvent): CompletionQueryResult {
  switch (event.type) {
    case "admission":
      switch (event.stage) {
        case "goal":
          return {
            type: "admission_result",
            rejection: event.hasGoal ? undefined : { reason: "no_goal" },
          };
        case "workflow":
          return {
            type: "admission_result",
            rejection:
              event.status === "active" && !event.ownsWorkflow
                ? { reason: "workflow_not_owned" }
                : undefined,
          };
        case "run":
          return {
            type: "admission_result",
            rejection:
              !event.ownsRun && !event.budgetWrapUp ? { reason: "run_not_owned" } : undefined,
          };
        case "stale":
          return {
            type: "admission_result",
            rejection: event.staleReason
              ? { reason: "stale", detail: event.staleReason }
              : undefined,
          };
        case "status":
          return {
            type: "admission_result",
            rejection:
              event.status !== "active" && !event.budgetWrapUp
                ? { reason: "inactive", detail: event.status }
                : undefined,
          };
      }
    case "same_goal_completion_state":
      return {
        type: "completion_state_result",
        matches:
          !!event.current &&
          event.current.id === event.expected.id &&
          event.current.activationId === event.expected.activationId &&
          event.current.revision === event.expected.revision &&
          event.current.status === event.expected.status,
      };
    case "completion_effects":
      return {
        type: "completion_effects_result",
        recordUsage: event.status !== "paused",
      };
    case "worker_gate_mode":
      return {
        type: "worker_gate_mode_result",
        inspectWorkers: event.dedicatedGoalChild === "1",
      };
    case "summary": {
      const contradictory = CONTRADICTORY_COMPLETION_PATTERNS.some((pattern) =>
        pattern.test(event.summary),
      );
      const rejection =
        event.mode === "contradiction"
          ? undefined
          : !event.summary
            ? "summary is empty"
            : event.summary.length > MAX_COMPLETION_SUMMARY_LENGTH
              ? "summary is too long"
              : contradictory
                ? "summary says the goal is not complete"
                : undefined;
      return { type: "summary_result", rejection, contradictory };
    }
    case "worker_controller": {
      const controller = event.controller as
        | { protocol?: unknown; sessionId?: unknown; goalCompletionWorkers?: unknown }
        | undefined;
      const available =
        !!controller &&
        controller.protocol === 1 &&
        controller.sessionId === event.sessionId &&
        typeof controller.goalCompletionWorkers === "function";
      return {
        type: "worker_controller_result",
        rejection: available
          ? undefined
          : "Goal completion rejected: delegated worker inventory is unavailable.",
      };
    }
    case "worker_inventory": {
      const workerIds = inventoryWorkerIds(event.inventory);
      if (!workerIds)
        return {
          type: "worker_inventory_result",
          rejection: "Goal completion rejected: delegated worker inventory is invalid.",
        };
      return {
        type: "worker_inventory_result",
        workerIds,
        rejection: workerIds.length
          ? `Goal completion rejected: reap delegated workers first: ${workerIds.join(", ")}.`
          : undefined,
      };
    }
    case "worker_inventory_error":
      return {
        type: "worker_inventory_error_result",
        rejection:
          `Goal completion rejected: delegated workers could not be inspected ` +
          `(${String(event.error)}).`,
      };
    case "pr_gate": {
      const closed = event.observations.filter((pr) => pr.verdict === "closed");
      if (closed.length)
        return {
          type: "pr_gate_result",
          rejection:
            `${closed.map(describePr).join(", ")} closed without merging. ` +
            "Report the goal blocked with goal_blocked",
        };
      const waiting = event.observations.filter((pr) => pr.verdict !== "ok");
      if (!waiting.length) return { type: "pr_gate_result" };
      const lines = waiting.map((pr) => `${describePr(pr)}: ${pr.state}, CI ${pr.ci ?? "unknown"}`);
      return {
        type: "pr_gate_result",
        rejection:
          `these PRs are not merged with green CI yet: ${lines.join(". ")}. Wait for them with ` +
          "goal_wait",
      };
    }
  }
}

function describePr(pr: PrGateObservation): string {
  return `${pr.title ? `"${pr.title}" ` : ""}${pr.url}`;
}

function inventoryWorkerIds(value: unknown): string[] | undefined {
  if (!value || typeof value !== "object" || (value as any).isError) return;
  const details = (value as any).details ?? (value as any).structuredContent ?? value;
  const keys = ["groups", "descendants"];
  if (keys.some((key) => !Array.isArray(details?.[key]))) return;
  const groups = keys.flatMap((key) => details[key]);
  if (groups.some((group: any) => !Array.isArray(group.children))) return;
  const workers = groups.flatMap((group: any) =>
    group.children
      .filter((child: any) => child.reaped !== true)
      .map((child: any) => `${group.job_id}/${child.child_id}`),
  );
  if (!Array.isArray(details.foregroundTasks) || !Array.isArray(details.background)) return;
  return workers.concat(
    details.foregroundTasks
      .filter((task: any) => task.status !== "reaped")
      .map((task: any) => `${task.groupId}/${task.childId}`),
    details.background.map((record: any) => record.id),
  );
}
