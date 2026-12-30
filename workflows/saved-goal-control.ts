import { MAX_GOAL_PRS, parsePrRef } from "./goal/prs.ts";
import { savedGoalModel } from "./delegated-goal-transitions.ts";
import {
  MAX_GOAL_OBJECTIVE_LENGTH,
  MAX_SAVED_GOAL_BRIEF_LENGTH,
} from "../shared/goal-text-limits.ts";

import type { GoalManagement } from "./taskwarrior-goal-backend.ts";
import type { DelegatedGoalEntry } from "./delegated-goal-contract.ts";
import type { ProgressStep } from "../shared/goal-checklist.ts";

export const SAVED_GOAL_ACTIONS = [
  "list",
  "status",
  "create",
  "update",
  "start",
  "resume",
  "pause",
  "clear",
  "complete",
  "pr",
] as const;
export type SavedGoalControl = {
  action: string;
  scope?: string;
  offset?: number;
  goal_id?: string;
  /** Supplied by the tool (its tool call ID), not the model. */
  request_id?: string;
  objective?: string;
  repos?: string[];
  brief?: string;
  model?: string;
  parent?: string | null;
  management?: GoalManagement;
  steps?: Pick<ProgressStep, "id" | "text" | "status">[];
  prs?: string[];
  token_budget?: number;
  summary?: string;
  owner_override_reason?: string;
  pr?: string;
  remove?: boolean;
  task_evidence?: { task_id: string; evidence: string }[];
  task_edits?: { id?: string; text?: string; before_task_id?: string | null }[];
  remove_task_ids?: string[];
};

const CREATE_FIELDS = [
  "objective",
  "brief",
  "model",
  "steps",
  "prs",
  "token_budget",
  "repos",
  "management",
  "parent",
];
const EXISTING_GOAL_FIELDS = [
  "goal_id",
  "summary",
  "owner_override_reason",
  "task_evidence",
  "pr",
  "remove",
  "offset",
  "task_edits",
  "remove_task_ids",
  "repos",
  "brief",
  "objective",
  "management",
  "token_budget",
  "model",
  "parent",
];
const MAX_NEW_STEPS = 50;
const MAX_STEP_LENGTH = 503;

const MAX_LIST_OFFSET = 1000;
const MAX_TOKEN_BUDGET = 1_000_000;

const isIntegerIn = (value: unknown, min: number, max: number) =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;

/** Saved-create steps preserve valid progress but get fresh IDs from the registry. */
function validNewSteps(steps: unknown) {
  if (!Array.isArray(steps) || steps.length > MAX_NEW_STEPS) return false;
  return steps.every(
    (step) =>
      step &&
      Object.keys(step).every((key) => key === "text" || key === "status") &&
      ["pending", "in_progress", "completed", "blocked"].includes(step.status) &&
      typeof step.text === "string" &&
      step.text.trim() &&
      step.text.length <= MAX_STEP_LENGTH,
  );
}

export function validateSavedGoalControl(params: SavedGoalControl): void {
  const { action } = params;
  const create = action === "create";
  if (create && "start" in params) {
    throw new Error(
      "Saved Goal was not created: omit start, then use a separate action:start call",
    );
  }
  const actionFields = create ? CREATE_FIELDS : EXISTING_GOAL_FIELDS;
  const allowed = ["action", "scope", "request_id", ...actionFields];
  if (Object.keys(params).some((key) => !allowed.includes(key))) {
    throw new Error(
      "Unsupported saved-Goal fields. Use task_edits for saved checklist changes, " +
        "not current-Goal activation or steps",
    );
  }
  if (params.scope !== "saved" || !SAVED_GOAL_ACTIONS.includes(action as any)) {
    throw new Error("Unsupported saved-Goal action");
  }

  const validOffset = action === "list" && isIntegerIn(params.offset, 0, MAX_LIST_OFFSET);
  if (params.offset !== undefined && !validOffset) {
    throw new Error("offset is saved-Goal list-only (0–1000)");
  }
  const hasGoalId = typeof params.goal_id === "string" && params.goal_id !== "";
  const validGoalId = action === "list" ? params.goal_id === undefined : hasGoalId;
  if (!create && !validGoalId) {
    throw new Error(
      action === "list"
        ? "list takes no goal_id."
        : `${action} needs the goal_id.\n` +
            "Call it after create returns, with the id create gave you.",
    );
  }
  if (!create && params.token_budget !== undefined) {
    if (action !== "update" || !isIntegerIn(params.token_budget, 1, MAX_TOKEN_BUDGET))
      throw new Error("token_budget is saved-Goal create/update-only (1–1000000)");
    if (
      [
        params.objective,
        params.brief,
        params.model,
        params.management,
        params.parent,
        params.repos,
        params.task_edits,
        params.remove_task_ids,
      ].some((value) => value !== undefined)
    )
      throw new Error("Update a saved Goal token budget separately from other fields");
  }
  if (params.objective !== undefined) {
    if (!create && action !== "update")
      throw new Error("Saved-Goal objective is create/update-only");
    if (
      typeof params.objective !== "string" ||
      !params.objective.trim() ||
      params.objective.length > MAX_GOAL_OBJECTIVE_LENGTH
    )
      throw new Error(
        `Saved-Goal objective must be at most ${MAX_GOAL_OBJECTIVE_LENGTH} characters`,
      );
  }
  if (params.brief !== undefined) {
    if (!create && action !== "update") throw new Error("Saved-Goal brief is create/update-only");
    if (typeof params.brief !== "string" || params.brief.length > MAX_SAVED_GOAL_BRIEF_LENGTH)
      throw new Error(`Saved-Goal brief must be at most ${MAX_SAVED_GOAL_BRIEF_LENGTH} characters`);
  }
  if (params.model !== undefined) {
    if (!create && action !== "update") throw new Error("Model is saved-Goal create/update-only");
    savedGoalModel(params.model);
  }
  if (params.parent !== undefined) {
    if (!create && action !== "update") throw new Error("Parent is saved-Goal create/update-only");
    if (
      params.parent !== null &&
      (typeof params.parent !== "string" || !params.parent.trim() || params.parent.length > 128)
    )
      throw new Error("Invalid saved Goal parent");
  }
  if (params.management !== undefined) {
    if (!create && action !== "update") throw new Error("Management fields are create/update-only");
    validateGoalManagement(params.management);
  }
  const editsTasks = params.task_edits !== undefined || params.remove_task_ids !== undefined;
  if (action !== "update" && editsTasks) {
    throw new Error("task_edits and remove_task_ids are saved-Goal update-only");
  }
  if (params.repos !== undefined) {
    const validRepos =
      (create || action === "update") &&
      Array.isArray(params.repos) &&
      params.repos.length > 0 &&
      params.repos.length <= 32 &&
      params.repos.every(
        (root) => typeof root === "string" && root.length > 0 && root.length <= 4096,
      );
    if (!validRepos)
      throw new Error("repos is saved-Goal create/update-only (1–32 absolute paths)");
  }

  if (action !== "pr" && (params.pr !== undefined || params.remove !== undefined))
    throw new Error("pr/remove are saved-Goal pr-only");
  if (params.remove !== undefined && typeof params.remove !== "boolean")
    throw new Error("Saved-Goal PR remove must be boolean");
  if (action === "pr" && (typeof params.pr !== "string" || !params.pr.trim()))
    throw new Error("Saved-Goal PR registration requires a PR reference");
  if (
    params.owner_override_reason !== undefined &&
    (action !== "complete" ||
      typeof params.owner_override_reason !== "string" ||
      !params.owner_override_reason.trim() ||
      Buffer.byteLength(params.owner_override_reason, "utf8") > 1000)
  )
    throw new Error("Owner override requires a saved complete reason of 1–1000 bytes");
  const completes = params.summary !== undefined || params.task_evidence !== undefined;
  if (action === "list" || action === "status") {
    if (completes) throw new Error("Saved-Goal reads do not accept mutation fields");
    return;
  }
  if (typeof params.request_id !== "string" || !params.request_id.trim()) {
    throw new Error("Saved-Goal mutations need the tool call ID as request_id");
  }

  if (create) {
    validateCreate(params);
    return;
  }
  if (action !== "complete" && completes) {
    throw new Error("Summary and task_evidence are saved-Goal complete-only");
  }
}

/** Reuse the existing limits route. Never rewrite usage or child identity. */
export function savedGoalBudgetUpdate(
  params: SavedGoalControl,
  entry?: Readonly<DelegatedGoalEntry>,
) {
  if (params.action !== "update" || params.token_budget === undefined) return undefined;
  if (!entry) throw new Error("Saved Goal not found for this budget update");
  return {
    action: "goals.limits" as const,
    expectedEntryRevision: entry.revision,
    tokenBudget: params.token_budget,
    continuationLimits: structuredClone(entry.continuationLimits ?? {}),
  };
}

export function validateGoalManagement(value: GoalManagement): void {
  const fields = ["repos", "priority", "depends", "wait", "scheduled", "piAuto", "linkedIssue"];
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((field) => !fields.includes(field))
  )
    throw new Error("Invalid Goal management fields");
  for (const field of ["repos", "depends"] as const) {
    const values = value[field];
    if (
      values !== undefined &&
      (!Array.isArray(values) ||
        values.length > 50 ||
        values.some((item) => typeof item !== "string" || !item.trim() || item.length > 4096) ||
        new Set(values).size !== values.length)
    )
      throw new Error("Invalid Goal management list");
  }
  if (value.priority !== undefined && ![null, "H", "M", "L"].includes(value.priority))
    throw new Error("Invalid Goal priority");
  for (const field of ["wait", "scheduled"] as const) {
    const date = value[field];
    if (
      date !== undefined &&
      date !== null &&
      (typeof date !== "string" || !Number.isFinite(Date.parse(date)))
    )
      throw new Error("Goal dates must use ISO 8601");
  }
  if (value.piAuto !== undefined && typeof value.piAuto !== "boolean")
    throw new Error("Invalid Goal pi-auto setting");
  if (
    value.linkedIssue !== undefined &&
    value.linkedIssue !== null &&
    (typeof value.linkedIssue !== "string" ||
      !value.linkedIssue.trim() ||
      value.linkedIssue.length > 4096)
  )
    throw new Error("Invalid linked issue");
}

function validateCreate(params: SavedGoalControl): void {
  const { objective } = params;
  const validObjective =
    typeof objective === "string" &&
    objective.trim() &&
    objective.length <= MAX_GOAL_OBJECTIVE_LENGTH;
  if (!validObjective) {
    throw new Error(`Saved-Goal objective must be at most ${MAX_GOAL_OBJECTIVE_LENGTH} characters`);
  }
  const validBudget = isIntegerIn(params.token_budget, 1, MAX_TOKEN_BUDGET);
  if (params.token_budget !== undefined && !validBudget) throw new Error("Invalid token_budget");
  if (params.steps !== undefined && !validNewSteps(params.steps)) {
    throw new Error(
      "New saved-Goal steps require valid statuses and fresh server-allocated IDs (maximum 50)",
    );
  }
  if (params.prs !== undefined) {
    const validPrs =
      Array.isArray(params.prs) &&
      params.prs.length <= MAX_GOAL_PRS &&
      params.prs.every((ref) => typeof ref === "string" && ref.trim() && ref.length <= 512);
    if (!validPrs)
      throw new Error(`Saved-Goal creation accepts at most ${MAX_GOAL_PRS} PR references`);
    const refs = params.prs.map((ref) => parsePrRef(ref).ref);
    if (new Set(refs).size !== refs.length) {
      throw new Error("Saved-Goal creation requires distinct PR references");
    }
  }
}
