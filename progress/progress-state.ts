import { StringEnum } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  type ContextEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "../shared/goal-text-limits.ts";
import {
  MAX_PROGRESS_STEPS,
  MAX_PROGRESS_TEXT_LENGTH,
  PROGRESS_STATUSES,
  hasMaxGraphemeLength,
  validateProgressArguments as validateGoalChecklistArguments,
  type ProgressStep,
} from "../shared/goal-checklist.ts";
export { MAX_PROGRESS_STEPS, MAX_PROGRESS_TEXT_LENGTH } from "../shared/goal-checklist.ts";
export type { ProgressStep } from "../shared/goal-checklist.ts";

export const TOOL_NAME = "update_progress";
export const GOAL_PROGRESS_ENTRY_TYPE = "progress-scoped-state";
export const PROGRESS_CONTEXT_MESSAGE_TYPE = "progress-status";
export const PROGRESS_CONTEXT_VERSION = 5;
export const PROGRESS_DETAILS_VERSION = 5;
export const PROGRESS_RESTORED_BOUNDARY_ENTRY_TYPE = "progress-restored-context-boundary";
const LEGACY_TEXT_LENGTH = 300;
const LEGACY_REASON_LENGTH = 200;

export const LEGACY_TODO_CONTEXT_MESSAGE_TYPE = "todo-list-status";
export const LEGACY_TODO_RESTORED_BOUNDARY_ENTRY_TYPE = "todo-restored-context-boundary";
export const UPDATE_TODO_TOOL_NAME = "update_todo_list";
export const TODO_WIDGET_TOOL_NAME = "todo_widget";

export const PROGRESS_RESTORED_BOUNDARY_VERSION = 1;
const TODO_DETAILS_VERSION = 3;
const PREVIOUS_TODO_DETAILS_VERSION = 2;
const LEGACY_TODO_DETAILS_VERSION = 1;
const NON_BLOCKED_STATUSES = ["pending", "in_progress", "completed"] as const;
const RESUBMIT_GUIDANCE = "Fix the input and retry with the current goal identity and revision.";
const MAX_TOKEN_BUDGET = 1_000_000;
const MAX_ID_LENGTH = 128;

type ProgressStatus = (typeof PROGRESS_STATUSES)[number];
type PreviousTodoStatus = (typeof NON_BLOCKED_STATUSES)[number];
type SupportedStateVersion = 1 | 2 | 3 | 4 | 5;

type ProgressV4 =
  | { text: string; status: "pending" | "in_progress" | "completed" }
  | { text: string; status: "blocked"; reason: string };

export interface ProgressDetails {
  version: typeof PROGRESS_DETAILS_VERSION;
  steps: ProgressStep[];
  goalId?: string;
  revision?: number;
  activationId?: string;
}

type TodoV3 =
  | { step: string; status: "pending" | "in_progress" | "completed" }
  | { step: string; status: "blocked"; reason: string };

interface PreviousTodo {
  step: string;
  status: PreviousTodoStatus;
}

interface LegacyTodoItem {
  text: string;
  status: PreviousTodoStatus;
}

// JSON Schema maxLength counts code points, not the historical grapheme clusters.
// Enforce the grapheme limit in prepareArguments so migrated Unicode can be resubmitted.
const progressTextSchema = Type.String({
  minLength: 1,
  description: "A concise, action-oriented step (at most 503 grapheme clusters)",
});

export const ProgressParameters = Type.Object(
  {
    action: StringEnum(["create", "update"] as const),
    objective: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: MAX_GOAL_OBJECTIVE_LENGTH,
        description:
          "Create only: one plain sentence describing the outcome at a glance. Put instructions " +
          "in a goal_reference brief or tasks.",
      }),
    ),
    start: Type.Optional(
      Type.Boolean({
        description:
          "Create only. Defaults to true: creation authorizes autonomous continuation " +
          "with configured limits. False creates a paused draft.",
      }),
    ),
    token_budget: Type.Optional(
      Type.Integer({
        minimum: 1,
        maximum: MAX_TOKEN_BUDGET,
        description: "Create only: optional token cap for the goal. Omit for none.",
      }),
    ),
    remove_task_ids: Type.Optional(
      Type.Array(Type.String({ minLength: 1, maxLength: MAX_ID_LENGTH }), {
        maxItems: MAX_PROGRESS_STEPS,
        description:
          "Update only: explicit task IDs to remove after a user scope change. " +
          "Omitted tasks are otherwise preserved.",
      }),
    ),
    steps: Type.Array(
      Type.Object(
        {
          id: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: MAX_ID_LENGTH,
              description:
                "Existing task ID belonging to this goal. " +
                "Retain when refining wording. Omit to create a new task.",
            }),
          ),
          text: progressTextSchema,
          status: StringEnum(PROGRESS_STATUSES, { description: "The step's current status" }),
        },
        { additionalProperties: false },
      ),
      {
        maxItems: MAX_PROGRESS_STEPS,
        description:
          "Tasks to create or update. Omitted existing tasks remain unchanged. " +
          "An empty array does not clear the checklist.",
      },
    ),
  },
  { additionalProperties: false },
);

export type ProgressMutation =
  | {
      action: "create";
      request_id: string;
      objective: string;
      steps: ProgressStep[];
      start?: boolean;
      token_budget?: number;
    }
  | { action: "update"; request_id: string; steps: ProgressStep[]; remove_task_ids?: string[] };
type ProgressArguments = { steps: ProgressStep[]; goal_id?: string | null };

const CREATE_KEYS = ["action", "request_id", "objective", "steps", "start", "token_budget"];
const UPDATE_KEYS = ["action", "request_id", "steps", "remove_task_ids"];

/** Normalizes model input; the tool adds request_id when it executes. */
export function prepareProgressInput(value: unknown) {
  const withRequestId = isRecord(value) ? { ...value, request_id: "prepare" } : value;
  const { request_id: _requestId, ...input } = validateProgressMutation(withRequestId);
  return input;
}

/** `request_id` is not a model field: the tool supplies its tool call ID. */
export function validateProgressMutation(value: unknown): ProgressMutation {
  if (!isRecord(value)) rejectProgress("input must be an object.");
  const requestId = value.request_id;
  if (typeof requestId !== "string" || !requestId.trim() || requestId.length > MAX_ID_LENGTH) {
    rejectProgress("request_id (the tool call ID) is required.");
  }
  const steps = prepareProgressArguments({ steps: value.steps }).steps;
  if (value.action === "create") return validateCreate(value, requestId, steps);
  return validateUpdate(value, requestId, steps);
}

function validateCreate(
  value: Record<string, unknown>,
  requestId: string,
  steps: ProgressStep[],
): ProgressMutation {
  if (!hasOnlyKeys(value, CREATE_KEYS)) {
    rejectProgress(
      "create accepts only objective, steps, request_id and optional start and token_budget.",
    );
  }
  const budget = value.token_budget;
  const validBudget =
    Number.isSafeInteger(budget) &&
    (budget as number) >= 1 &&
    (budget as number) <= MAX_TOKEN_BUDGET;
  if (budget !== undefined && !validBudget) {
    rejectProgress("token_budget must be an integer from 1 to 1000000.");
  }
  const objective = value.objective;
  const validObjective =
    typeof objective === "string" &&
    objective.trim() &&
    objective.length <= MAX_GOAL_OBJECTIVE_LENGTH;
  if (!validObjective) {
    rejectProgress(`create requires an objective of 1–${MAX_GOAL_OBJECTIVE_LENGTH} characters.`);
  }
  if (value.start !== undefined && typeof value.start !== "boolean") {
    rejectProgress("start must be boolean.");
  }
  if (steps.some((step) => step.id !== undefined)) {
    rejectProgress("create allocates task IDs. Omit supplied IDs.");
  }
  return {
    action: "create",
    request_id: requestId,
    objective: objective.trim(),
    steps,
    start: value.start !== false,
    ...(budget !== undefined ? { token_budget: budget as number } : {}),
  };
}

function validateUpdate(
  value: Record<string, unknown>,
  requestId: string,
  steps: ProgressStep[],
): ProgressMutation {
  if (value.action !== "update" || !hasOnlyKeys(value, UPDATE_KEYS)) {
    rejectProgress("action must be create or update with its documented fields.");
  }
  const removals = value.remove_task_ids;
  const isTaskId = (id: unknown) =>
    typeof id === "string" && id.trim() && id.length <= MAX_ID_LENGTH;
  const validRemovals =
    Array.isArray(removals) && removals.length <= MAX_PROGRESS_STEPS && removals.every(isTaskId);
  if (removals !== undefined && !validRemovals) {
    rejectProgress("remove_task_ids must contain explicit task IDs.");
  }
  return {
    action: "update",
    request_id: requestId,
    steps,
    ...(removals !== undefined ? { remove_task_ids: removals as string[] } : {}),
  };
}

/** Legacy step decoder, also used by migration. Not the mutation API validator. */
export function prepareProgressArguments(value: unknown): ProgressArguments {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return validateProgressArguments(value);
  }
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.steps)) return validateProgressArguments(value);

  const normalized = {
    ...input,
    steps: input.steps.map((entry) => {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
      const step = entry as Record<string, unknown>;
      const status = step.status;
      const isNonBlockedStatus =
        status === "pending" || status === "in_progress" || status === "completed";
      const knownStatus = isNonBlockedStatus || status === "blocked";
      if (!knownStatus || !Object.hasOwn(step, "reason")) return entry;
      if (status === "blocked" && !isProgressV4Steps([step])) {
        rejectProgress(
          "legacy blocked input must have valid text (up to 300 characters) " +
            "and a non-whitespace reason (up to 200 characters), with no unsupported fields.",
        );
      }
      const blockedText =
        status === "blocked"
          ? { text: mergeBlockedText(step.text as string, step.reason as string) }
          : {};
      const withoutReason: Record<string, unknown> = { ...step, ...blockedText };
      delete withoutReason.reason;
      return withoutReason;
    }),
  };
  return validateProgressArguments(normalized);
}

export function validateProgressArguments(value: unknown): ProgressArguments {
  return validateGoalChecklistArguments(value);
}

export function currentProgressGoal(
  entries: readonly SessionEntry[],
): { id: string; key: string; status: string } | undefined {
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry.type !== "custom" || entry.customType !== "goal-state") continue;
    const goal = (entry.data as any)?.goal;
    if (!goal || goal.status === "complete" || typeof goal.id !== "string") return;
    const key = typeof goal.progressId === "string" ? goal.progressId : goal.id;
    return { id: goal.id, key, status: goal.status };
  }
}

export function readScopedProgress(
  entries: readonly SessionEntry[],
  goalKey: string | null,
): ProgressStep[] {
  let restored: ProgressStep[] = [];
  let authoritative = false;
  for (const entry of entries) {
    if (goalKey !== null && entry.type === "custom" && entry.customType === "goal-state") {
      const goal = (entry.data as any)?.goal;
      const ofThisGoal = goal && (goal.id === goalKey || goal.progressId === goalKey);
      if (ofThisGoal && Array.isArray(goal.tasks)) {
        restored = validateProgressArguments({ steps: goal.tasks }).steps;
        authoritative = true;
      }
      continue;
    }
    if (entry.type === "custom" && entry.customType === GOAL_PROGRESS_ENTRY_TYPE) {
      const data = entry.data as any;
      if (!authoritative && data?.version === 1 && data.goalKey === goalKey) {
        restored = validateProgressArguments({ steps: data.steps }).steps;
      }
      continue;
    }
    if (goalKey !== null || entry.type !== "message") continue;
    const message = entry.message;
    if (message.role !== "toolResult" || message.isError) continue;
    const ownedByGoal = (message.details as any)?.goalId;
    if (ownedByGoal) continue;
    const result = decodePersistedResult(message.toolName, message.details);
    if (result !== undefined) restored = result.steps;
  }
  return cloneProgressSteps(restored);
}

export function cloneProgressSteps(steps: readonly ProgressStep[]): ProgressStep[] {
  return steps.map((step) => ({
    text: step.text,
    status: step.status,
    ...(step.id ? { id: step.id } : {}),
  }));
}

export function allProgressCompleted(steps: readonly ProgressStep[]): boolean {
  return steps.length > 0 && steps.every((step) => step.status === "completed");
}

export function reconstructProgress(entries: readonly SessionEntry[]): ProgressStep[] {
  const goal = currentProgressGoal(entries);
  // Standalone legacy checklists remain readable in transcript/history, never
  // as the current progress widget or model context without an owning goal.
  return goal ? readScopedProgress(entries, goal.key) : [];
}

export function reconcileProgressContext(
  messages: ContextEvent["messages"],
  steps: readonly ProgressStep[],
  restoredBoundaryContent?: string,
): ContextEvent["messages"] {
  const existing = messages.filter(isOwnedContextMessage);
  const originalBoundary = leadingSummaryBoundary(messages);
  const established = messages[originalBoundary];
  const establishedContent =
    isOwnedContextMessage(established) && contextDescriptor(established.content) !== undefined
      ? established.content
      : undefined;
  const withoutExisting = messages.filter((message) => !isOwnedContextMessage(message));
  const summaryBoundary = leadingSummaryBoundary(withoutExisting);
  const currentContent =
    steps.length > 0 && !hasModelVisibleProgressState(withoutExisting, steps)
      ? progressContextContent(steps)
      : undefined;
  const content = hasLeadingSummary(withoutExisting, summaryBoundary)
    ? (restoredBoundaryContent ?? establishedContent ?? currentContent)
    : undefined;
  const descriptor = content === undefined ? undefined : contextDescriptor(content);
  if (
    descriptor !== undefined &&
    existing.length === 1 &&
    messages[originalBoundary] === existing[0] &&
    existing[0]?.content === content &&
    existing[0].customType === descriptor.customType &&
    hasContextVersion(existing[0], descriptor.version)
  ) {
    return messages;
  }
  if (existing.length === 0 && descriptor === undefined) return messages;
  if (descriptor === undefined || content === undefined) return withoutExisting;

  return [
    ...withoutExisting.slice(0, summaryBoundary),
    {
      role: "custom",
      customType: descriptor.customType,
      content,
      display: false,
      details: { version: descriptor.version },
      timestamp: 0,
    },
    ...withoutExisting.slice(summaryBoundary),
  ];
}

export function reconstructRestoredProgressBoundary(
  entries: readonly SessionEntry[],
): { summaryEpoch: string; content: string } | undefined {
  const summaryEpoch = leadingSummaryEpoch(buildSessionContext([...entries]).messages);
  if (!summaryEpoch) return undefined;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      entry?.type !== "custom" ||
      (entry.customType !== PROGRESS_RESTORED_BOUNDARY_ENTRY_TYPE &&
        entry.customType !== LEGACY_TODO_RESTORED_BOUNDARY_ENTRY_TYPE)
    ) {
      continue;
    }
    if (!isRestoredBoundaryData(entry.data, summaryEpoch)) continue;
    return { summaryEpoch, content: entry.data.content };
  }
  return undefined;
}

export function progressBoundaryContent(messages: ContextEvent["messages"]): string | undefined {
  const message = messages[leadingSummaryBoundary(messages)];
  if (!isOwnedContextMessage(message)) return undefined;
  return contextDescriptor(message.content) === undefined ? undefined : message.content;
}

export function leadingSummaryEpoch(messages: ContextEvent["messages"]): string | undefined {
  const summaryStart = messages[0]?.role === "system" ? 1 : 0;
  const boundary = leadingSummaryBoundary(messages);
  if (boundary === summaryStart) return undefined;
  return JSON.stringify(messages.slice(summaryStart, boundary));
}

function rejectProgress(message: string): never {
  throw new Error(`Progress update rejected: ${message} ${RESUBMIT_GUIDANCE}`);
}

function progressContextContent(steps: readonly ProgressStep[]): string {
  return `${progressContextPrefix()}${JSON.stringify({ steps: cloneProgressSteps(steps) })}`;
}

function progressContextPrefix(): string {
  return (
    `[PI PROGRESS STATUS v${PROGRESS_CONTEXT_VERSION}]\n` + "Current progress steps as JSON data:\n"
  );
}

function todoContextPrefix(version: 1 | 2 | 3): string {
  return `[PI TODO STATUS v${version}]\nCurrent todo list as JSON data:\n`;
}

function todoV3ContextContent(todos: readonly TodoV3[]): string {
  return `${todoContextPrefix(3)}${JSON.stringify({ todos: cloneTodoV3(todos) })}`;
}

function previousTodoContextContent(todos: readonly PreviousTodo[]): string {
  const canonical = todos.map((todo) => ({ step: todo.step, status: todo.status }));
  return `${todoContextPrefix(2)}${JSON.stringify({ todos: canonical })}`;
}

function legacyTodoContextContent(items: readonly LegacyTodoItem[]): string {
  const canonical = items.map((item) => ({ text: item.text, status: item.status }));
  return `${todoContextPrefix(1)}${JSON.stringify(canonical)}`;
}

function contextDescriptor(content: string):
  | {
      customType: typeof PROGRESS_CONTEXT_MESSAGE_TYPE | typeof LEGACY_TODO_CONTEXT_MESSAGE_TYPE;
      version: number;
    }
  | undefined {
  const progressPrefix = progressContextPrefix();
  if (content.startsWith(progressPrefix)) {
    try {
      const value: unknown = JSON.parse(content.slice(progressPrefix.length));
      if (!isRecord(value) || !hasOnlyKeys(value, ["steps"]) || !isProgressSteps(value.steps)) {
        return undefined;
      }
      if (value.steps.length === 0 || progressContextContent(value.steps) !== content) {
        return undefined;
      }
      return { customType: PROGRESS_CONTEXT_MESSAGE_TYPE, version: PROGRESS_CONTEXT_VERSION };
    } catch {
      return undefined;
    }
  }

  const oldProgressPrefix = "[PI PROGRESS STATUS v4]\nCurrent progress steps as JSON data:\n";
  if (content.startsWith(oldProgressPrefix)) {
    try {
      const value: unknown = JSON.parse(content.slice(oldProgressPrefix.length));
      if (!isRecord(value) || !hasOnlyKeys(value, ["steps"]) || !isProgressV4Steps(value.steps)) {
        return undefined;
      }
      const canonical = value.steps.map((step) =>
        step.status === "blocked"
          ? { text: step.text, status: step.status, reason: step.reason }
          : { text: step.text, status: step.status },
      );
      const expected = `${oldProgressPrefix}${JSON.stringify({ steps: canonical })}`;
      if (canonical.length === 0 || expected !== content) return undefined;
      return { customType: PROGRESS_CONTEXT_MESSAGE_TYPE, version: 4 };
    } catch {
      return undefined;
    }
  }

  for (const version of [3, 2, 1] as const) {
    const prefix = todoContextPrefix(version);
    if (!content.startsWith(prefix)) continue;
    try {
      const value: unknown = JSON.parse(content.slice(prefix.length));
      if (version === 3) {
        if (!isRecord(value) || !hasOnlyKeys(value, ["todos"]) || !isTodoV3Array(value.todos)) {
          return undefined;
        }
        if (value.todos.length === 0 || todoV3ContextContent(value.todos) !== content) {
          return undefined;
        }
      } else if (version === 2) {
        if (!isRecord(value) || !hasOnlyKeys(value, ["todos"]) || !isPreviousTodos(value.todos)) {
          return undefined;
        }
        if (value.todos.length === 0 || previousTodoContextContent(value.todos) !== content) {
          return undefined;
        }
      } else {
        if (!isLegacyTodoItems(value) || value.length === 0) return undefined;
        if (legacyTodoContextContent(value) !== content) return undefined;
      }
      return { customType: LEGACY_TODO_CONTEXT_MESSAGE_TYPE, version };
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function hasModelVisibleProgressState(
  messages: ContextEvent["messages"],
  steps: readonly ProgressStep[],
): boolean {
  type CurrentResult = { toolName: string; version: SupportedStateVersion; steps: ProgressStep[] };
  const currentResults = new Map<string, CurrentResult>();
  for (const message of messages) {
    if (message.role !== "toolResult" || message.isError) continue;
    const result = decodePersistedResult(message.toolName, message.details);
    if (result !== undefined && progressStepsEqual(result.steps, steps)) {
      currentResults.set(message.toolCallId, { toolName: message.toolName, ...result });
    }
  }
  if (currentResults.size === 0) return false;

  return messages.some(
    (message) =>
      message.role === "assistant" &&
      message.content.some((content) => {
        if (content.type !== "toolCall") return false;
        const result = currentResults.get(content.id);
        if (result === undefined || content.name !== result.toolName) return false;
        const argumentSteps = decodeToolArguments(
          result.toolName,
          result.version,
          content.arguments,
        );
        return argumentSteps !== undefined && progressStepsEqual(argumentSteps, steps);
      }),
  );
}

function decodePersistedResult(
  toolName: string,
  value: unknown,
): { version: SupportedStateVersion; steps: ProgressStep[] } | undefined {
  if (!isRecord(value) || typeof value.version !== "number") return undefined;
  if (toolName === TOOL_NAME && value.version === PROGRESS_DETAILS_VERSION) {
    const keys = ["version", "steps", "goalId", "revision", "activationId"];
    if (!hasOnlyKeys(value, keys) || !isProgressSteps(value.steps)) return undefined;
    return { version: 5, steps: cloneProgressSteps(value.steps) };
  }
  if (toolName === TOOL_NAME && value.version === 4) {
    if (!hasOnlyKeys(value, ["version", "steps"]) || !isProgressV4Steps(value.steps)) {
      return undefined;
    }
    return { version: 4, steps: migrateProgressV4(value.steps) };
  }
  if (toolName === UPDATE_TODO_TOOL_NAME && value.version === TODO_DETAILS_VERSION) {
    if (!hasOnlyKeys(value, ["version", "todos"]) || !isTodoV3Array(value.todos)) return undefined;
    return { version: 3, steps: migrateTodoV3(value.todos) };
  }
  if (
    (toolName === UPDATE_TODO_TOOL_NAME || toolName === TODO_WIDGET_TOOL_NAME) &&
    value.version === PREVIOUS_TODO_DETAILS_VERSION
  ) {
    if (!hasOnlyKeys(value, ["version", "todos"]) || !isPreviousTodos(value.todos)) {
      return undefined;
    }
    return { version: 2, steps: migratePreviousTodos(value.todos) };
  }
  if (
    (toolName === UPDATE_TODO_TOOL_NAME || toolName === TODO_WIDGET_TOOL_NAME) &&
    value.version === LEGACY_TODO_DETAILS_VERSION
  ) {
    if (!hasOnlyKeys(value, ["version", "items"]) || !isLegacyTodoItems(value.items)) {
      return undefined;
    }
    return { version: 1, steps: migrateLegacyItems(value.items) };
  }
  return undefined;
}

function decodeToolArguments(
  toolName: string,
  version: SupportedStateVersion,
  value: unknown,
): ProgressStep[] | undefined {
  if (!isRecord(value)) return undefined;
  if (toolName === TOOL_NAME && version === 5) {
    // Pi retains raw calls but stores prepared results. Match the same narrow input
    // normalization as execution without loosening persisted-result validation.
    try {
      // Only the steps matter here, so calls from older tool versions decode too.
      const input = Object.hasOwn(value, "action") ? { steps: value.steps } : value;
      return prepareProgressArguments(input).steps;
    } catch {
      return undefined;
    }
  }
  if (toolName === TOOL_NAME && version === 4) {
    if (!hasOnlyKeys(value, ["steps"]) || !Array.isArray(value.steps)) return undefined;
    const normalized = value.steps.map((step: unknown) => {
      const nonBlocked =
        isRecord(step) && NON_BLOCKED_STATUSES.includes(step.status as PreviousTodoStatus);
      if (!nonBlocked) return step;
      const withoutReason = { ...step };
      delete withoutReason.reason;
      return withoutReason;
    });
    return isProgressV4Steps(normalized) ? migrateProgressV4(normalized) : undefined;
  }
  if (toolName === UPDATE_TODO_TOOL_NAME && version === 3) {
    return hasOnlyKeys(value, ["todos"]) && isTodoV3Array(value.todos)
      ? migrateTodoV3(value.todos)
      : undefined;
  }
  if ((toolName === UPDATE_TODO_TOOL_NAME || toolName === TODO_WIDGET_TOOL_NAME) && version === 2) {
    return hasOnlyKeys(value, ["todos"]) && isPreviousTodos(value.todos)
      ? migratePreviousTodos(value.todos)
      : undefined;
  }
  if ((toolName === UPDATE_TODO_TOOL_NAME || toolName === TODO_WIDGET_TOOL_NAME) && version === 1) {
    return hasOnlyKeys(value, ["items"]) && isLegacyTodoItems(value.items)
      ? migrateLegacyItems(value.items)
      : undefined;
  }
  return undefined;
}

function isProgressSteps(value: unknown): value is ProgressStep[] {
  try {
    validateProgressArguments({ steps: value });
    return true;
  } catch {
    return false;
  }
}

function isProgressV4Steps(value: unknown): value is ProgressV4[] {
  if (!Array.isArray(value) || value.length > MAX_PROGRESS_STEPS) return false;
  let inProgressCount = 0;
  for (const entry of value) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ["text", "status", "reason"])) return false;
    if (
      typeof entry.text !== "string" ||
      entry.text.trim().length === 0 ||
      !hasMaxGraphemeLength(entry.text, LEGACY_TEXT_LENGTH) ||
      !PROGRESS_STATUSES.includes(entry.status as ProgressStatus)
    ) {
      return false;
    }
    if (entry.status === "in_progress") inProgressCount += 1;
    if (entry.status === "blocked") {
      if (
        typeof entry.reason !== "string" ||
        entry.reason.trim().length === 0 ||
        !hasMaxGraphemeLength(entry.reason, LEGACY_REASON_LENGTH)
      ) {
        return false;
      }
    } else if (Object.hasOwn(entry, "reason")) {
      return false;
    }
  }
  return inProgressCount <= 1;
}

function isTodoV3Array(value: unknown): value is TodoV3[] {
  if (!Array.isArray(value) || value.length > MAX_PROGRESS_STEPS) return false;
  let inProgressCount = 0;
  for (const entry of value) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, ["step", "status", "reason"])) return false;
    if (
      typeof entry.step !== "string" ||
      entry.step.trim().length === 0 ||
      !hasMaxGraphemeLength(entry.step, LEGACY_TEXT_LENGTH) ||
      !PROGRESS_STATUSES.includes(entry.status as ProgressStatus)
    ) {
      return false;
    }
    if (entry.status === "in_progress") inProgressCount += 1;
    if (entry.status === "blocked") {
      if (
        typeof entry.reason !== "string" ||
        entry.reason.trim().length === 0 ||
        !hasMaxGraphemeLength(entry.reason, LEGACY_REASON_LENGTH)
      ) {
        return false;
      }
    } else if (Object.hasOwn(entry, "reason")) {
      return false;
    }
  }
  return inProgressCount <= 1;
}

function isPreviousTodos(value: unknown): value is PreviousTodo[] {
  return hasPreviousTodoShape(value, "step");
}

function isLegacyTodoItems(value: unknown): value is LegacyTodoItem[] {
  return hasPreviousTodoShape(value, "text");
}

function hasPreviousTodoShape(value: unknown, textProperty: "step" | "text"): boolean {
  if (!Array.isArray(value) || value.length > MAX_PROGRESS_STEPS) return false;
  let inProgressCount = 0;
  for (const entry of value) {
    if (!isRecord(entry) || !hasOnlyKeys(entry, [textProperty, "status"])) return false;
    const text = entry[textProperty];
    if (
      typeof text !== "string" ||
      text.trim().length === 0 ||
      !hasMaxGraphemeLength(text, LEGACY_TEXT_LENGTH) ||
      !NON_BLOCKED_STATUSES.includes(entry.status as PreviousTodoStatus)
    ) {
      return false;
    }
    if (entry.status === "in_progress") inProgressCount += 1;
  }
  return inProgressCount <= 1;
}

function mergeBlockedText(text: string, reason: string): string {
  return `${text} — ${reason}`;
}

function migrateProgressV4(steps: readonly ProgressV4[]): ProgressStep[] {
  return steps.map((step) => ({
    text: step.status === "blocked" ? mergeBlockedText(step.text, step.reason) : step.text,
    status: step.status,
  }));
}

function migrateTodoV3(todos: readonly TodoV3[]): ProgressStep[] {
  return todos.map((todo) => ({
    text: todo.status === "blocked" ? mergeBlockedText(todo.step, todo.reason) : todo.step,
    status: todo.status,
  }));
}

function migratePreviousTodos(todos: readonly PreviousTodo[]): ProgressStep[] {
  return todos.map((todo) => ({ text: todo.step, status: todo.status }));
}

function migrateLegacyItems(items: readonly LegacyTodoItem[]): ProgressStep[] {
  return items.map((item) => ({ text: item.text, status: item.status }));
}

function cloneTodoV3(todos: readonly TodoV3[]): TodoV3[] {
  return todos.map((todo) =>
    todo.status === "blocked"
      ? { step: todo.step, status: todo.status, reason: todo.reason }
      : { step: todo.step, status: todo.status },
  );
}

function progressStepsEqual(
  left: readonly ProgressStep[],
  right: readonly ProgressStep[],
): boolean {
  const sameStep = (step: ProgressStep, index: number) =>
    step.text === right[index]?.text && step.status === right[index]?.status;
  return left.length === right.length && left.every(sameStep);
}

type OwnedContextMessage = Extract<ContextEvent["messages"][number], { role: "custom" }> & {
  content: string;
  customType: typeof PROGRESS_CONTEXT_MESSAGE_TYPE | typeof LEGACY_TODO_CONTEXT_MESSAGE_TYPE;
};

function isOwnedContextMessage(
  message: ContextEvent["messages"][number] | undefined,
): message is OwnedContextMessage {
  return (
    message?.role === "custom" &&
    (message.customType === PROGRESS_CONTEXT_MESSAGE_TYPE ||
      message.customType === LEGACY_TODO_CONTEXT_MESSAGE_TYPE) &&
    typeof message.content === "string"
  );
}

function hasContextVersion(message: OwnedContextMessage, version: number): boolean {
  return isRecord(message.details) && message.details.version === version;
}

function isRestoredBoundaryData(
  value: unknown,
  summaryEpoch: string,
): value is { version: number; summaryEpoch: string; content: string } {
  return (
    isRecord(value) &&
    value.version === PROGRESS_RESTORED_BOUNDARY_VERSION &&
    value.summaryEpoch === summaryEpoch &&
    typeof value.content === "string" &&
    contextDescriptor(value.content) !== undefined
  );
}

function leadingSummaryBoundary(messages: ContextEvent["messages"]): number {
  let index = messages[0]?.role === "system" ? 1 : 0;
  while (index < messages.length) {
    const role = messages[index]?.role;
    if (role !== "compactionSummary" && role !== "branchSummary") break;
    index += 1;
  }
  return index;
}

function hasLeadingSummary(messages: ContextEvent["messages"], boundary: number): boolean {
  const summaryStart = messages[0]?.role === "system" ? 1 : 0;
  return boundary > summaryStart;
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  const onlyAllowed = Object.keys(record).every((key) => allowed.includes(key));
  return onlyAllowed && allowed.some((key) => Object.hasOwn(record, key));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
