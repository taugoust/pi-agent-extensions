import { randomUUID } from "node:crypto";
import { step } from "./goal-lifecycle-machine.ts";
import { validateProgressArguments, type ProgressStep } from "./goal-checklist.ts";

import type { GoalAccountingRecord, GoalRecord, GoalStatus } from "./goal-state.ts";

/** Construct a fresh canonical Goal. IDs and timestamps may be injected by adapters/tests. */
export function createGoalRecord(input: {
  id?: string;
  activationId?: string;
  text: string;
  now: number;
  baselineTokens: number;
  tokenBudget?: number;
  status?: GoalStatus;
}): GoalRecord {
  return step(undefined, {
    type: "create",
    input: {
      ...input,
      id: input.id ?? randomUUID(),
      activationId: input.activationId ?? randomUUID(),
    },
  });
}

/** The one lifecycle policy used by both execution and catalog adapters. */
export function resolveGoalTransitionStatus<
  T extends Pick<GoalRecord, "status" | "tokensUsed" | "tokenBudget">,
>(goal: T, requestedStatus: GoalStatus): GoalStatus {
  const result = step(goal, { type: "transition", status: requestedStatus });
  if (!result.accepted) throw new Error("Goal is terminal");
  return result.status;
}

/** Execution adapters additionally checkpoint their own session clock. */
export function transitionGoalRecord<T extends GoalRecord>(
  goal: T,
  requestedStatus: GoalStatus,
  now: number,
): T {
  const result = step(goal, { type: "transition_record", status: requestedStatus, now });
  if (!result.accepted) throw new Error("Goal is terminal");
  return result.goal;
}

/** Stable-ID checklist patch semantics shared by tool/UI and saved Goal mutation adapters. */
export function mergeGoalChecklist(
  previous: readonly ProgressStep[],
  updates: readonly ProgressStep[],
  removals: readonly string[] = [],
  createId: () => string = randomUUID,
): ProgressStep[] {
  const supplied = updates.filter((step) => step.id).map((step) => step.id!);
  if (new Set(supplied).size !== supplied.length || new Set(removals).size !== removals.length)
    throw new Error("Duplicate task ID");
  const known = new Set(previous.map((step) => step.id));
  if ([...supplied, ...removals].some((id) => !known.has(id)))
    throw new Error("Unknown or foreign task ID. Use this goal's current checklist");
  if (supplied.some((id) => removals.includes(id)))
    throw new Error("Cannot update and remove the same task");
  const byId = new Map(updates.filter((step) => step.id).map((step) => [step.id, step]));
  const next = [
    ...previous
      .filter((step) => !removals.includes(step.id!))
      .map((step) => byId.get(step.id) ?? step),
    ...updates.filter((step) => !step.id).map((step) => ({ ...step, id: createId() })),
  ];
  if (new Set(next.map((step) => step.text.trim())).size !== next.length)
    throw new Error("Goal tasks need distinct descriptions");
  return validateProgressArguments({ steps: next }).steps;
}

/**
 * Shared accounting update; token total is cumulative session usage minus the original
 * baseline.
 */
export function updateGoalRecordAccounting<T extends GoalAccountingRecord>(
  goal: T,
  totalTokens: number,
  now: number,
  continueClock?: boolean,
): T {
  return step(goal, { type: "accounting", totalTokens, now, continueClock });
}

export function checkpointGoalRecordTime<T extends GoalAccountingRecord>(
  goal: T,
  now: number,
  continueClock: boolean,
): T {
  return step(goal, { type: "checkpoint", now, continueClock });
}

/** Goal lifetime and execution lifetime are different: a paused Goal is retained. */
export function isFinalGoalStatus(status: GoalStatus | "cleared"): boolean {
  return status === "complete" || status === "cleared";
}

export function isGoalExecutionStopped(status: GoalStatus | "cleared"): boolean {
  return status !== "active";
}
