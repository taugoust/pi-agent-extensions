import type {
  DelegatedGoalEntry,
  DelegatedGoalRequest,
  DelegatedGoalObservation,
  DelegatedGoalChild,
  DelegatedGoals,
  GoalOriginBinding,
} from "./delegated-goal-contract.ts";
import {
  MAX_GOAL_PRS,
  MAX_PI_AUTO_GOAL_PRS,
  normalizeGoalChecks,
  normalizeGoalPrs,
  parsePrRef,
} from "./goal/prs.ts";
import { validatePersistedRepositoryRoots } from "./goal/repositories.ts";
import {
  MAX_GOAL_OBJECTIVE_LENGTH,
  MAX_SAVED_GOAL_BRIEF_LENGTH,
} from "../shared/goal-text-limits.ts";
import {
  createGoalRecord,
  isFinalGoalStatus,
  mergeGoalChecklist,
  resolveGoalTransitionStatus,
} from "../shared/goal-model.ts";
import { goalControlFingerprint, type GoalStatus } from "../shared/goal-state.ts";
import type { GoalTimelineKind } from "./goal-story-contract.ts";
import { emptyGoalStory } from "./goal-story-machine.ts";
import { recordGoalEvent, mergeGoalStory } from "./goal-story-updates.ts";
import { validateGoalStory } from "./goal-story.ts";
import {
  validateGoalPlanning,
  pruneGoalDependencies,
  setGoalDependencies,
  addGoalBlocker,
  clearGoalBlocker,
  goalPlanningFields,
  type GoalPlanning,
} from "./goal-planning.ts";
import { validateGoalDiagnostics, type GoalDiagnostics } from "./goal-diagnostics.ts";
import { validateGoalReview, mergeGoalReview } from "./goal-review.ts";
import type { GoalReviewReference } from "./goal-review-contract.ts";
import {
  validateGoalLimitOverrides,
  type GoalContinuationLimits,
} from "../shared/delegated-goal-policy.ts";
import { completionSummaryRejection } from "./goal/completion-summary.ts";
import { savedGoalTaskText, mutateSavedGoalTasks } from "./saved-goal-tasks.ts";

const MAX_GOAL_ENTRIES = 1000;
const MAX_GOAL_TASKS = 50;
const MAX_OBJECTIVE_LENGTH = 4000;
const MAX_ID_LENGTH = 128;
const MAX_MODEL_LENGTH = 512;
export const MAX_SUMMARY_LENGTH = 6000;
const MAX_WAITING_LENGTH = 1000;
const MAX_TOKEN_BUDGET = 1_000_000;
const MAX_COMPLETION_REQUEST_BYTES = 48 * 1024;
const MAX_TASK_EVIDENCE_BYTES = 1000;
const GOAL_STATUSES = [
  "paused",
  "active",
  "blocked",
  "usage_limited",
  "budget_limited",
  "complete",
  "cleared",
];
const TASK_STATUSES = ["pending", "in_progress", "completed", "blocked"];
const PAUSE_OR_RESUME = ["goals.pause", "goals.resume"];
const FINAL_GOAL_ACTIONS = ["goals.reference", "goals.blocker.clear"];

/** Fields a child observation overwrites on its registry entry. */
export const OBSERVED_FIELDS = [
  "status",
  "tasks",
  "tokensUsed",
  "automaticTurns",
  "noProgressTurns",
  "summary",
  "waiting",
  "diagnostics",
  "prs",
  "checks",
] as const;
type ObservedField = (typeof OBSERVED_FIELDS)[number];
/** Pause decides the status itself. */
export const PAUSE_OBSERVED_FIELDS = OBSERVED_FIELDS.filter((key) => key !== "status");

/** Request fields every action accepts. */
const BASE_REQUEST_FIELDS = [
  "operation",
  "sessionId",
  "serviceEpoch",
  "requestId",
  "action",
  "expectedGoalId",
];
const CREATE_REQUEST_FIELDS = [
  "expectedRegistryRevision",
  "objective",
  "brief",
  "model",
  "tokenBudget",
  "continuationLimits",
  "initialTasks",
  "initialPrs",
  "repos",
];
const ACTION_REQUEST_FIELDS = new Map<string, string[]>([
  ["goals.edit", ["objective", "brief", "model", "tokenBudget", "continuationLimits"]],
  ["goals.limits", ["tokenBudget", "continuationLimits"]],
  ["goals.add_task", ["text"]],
  ["goals.tasks", ["taskEdits", "removeTaskIds", "repos", "brief", "objective", "model"]],
  ["goals.start", ["repos"]],
  ["goals.resume", ["repos"]],
  ["goals.pr", ["pr", "remove"]],
  [
    "goals.complete",
    [
      "user_authorized",
      "summary",
      "taskEvidence",
      "userOverride",
      "ownerOverrideReason",
      "checkedPrs",
    ],
  ],
  ["goals.reference", ["reviewTitle", "reviewTarget", "reviewRole"]],
  ["goals.answer", ["questionId", "questionRevision", "workerEpoch", "answer"]],
]);
const EVENT_KINDS = new Map<string, GoalTimelineKind>([
  ["goals.create", "created"],
  ["goals.start", "started"],
  ["goals.resume", "resumed"],
  ["goals.edit", "edited"],
  ["goals.limits", "edited"],
  ["goals.clear", "cleared"],
  ["goals.complete", "completed"],
  ["goals.add_task", "task"],
  ["goals.tasks", "edited"],
  ["goals.reference", "edited"],
  ["goals.pr", "edited"],
  ["goals.dependencies", "edited"],
  ["goals.blocker.add", "edited"],
  ["goals.blocker.clear", "edited"],
]);

export type MutationFacts = { ids: string[]; now: number };
const copy = <T>(value: T): T => structuredClone(value);
const isPositiveInteger = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1;
const isCount = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const isLinkId = (id: unknown) =>
  typeof id === "string" && id.length > 0 && id.length <= MAX_ID_LENGTH;

function consumeId(facts: MutationFacts): string {
  const id = facts.ids.shift();
  if (!id) throw new Error("Missing delegated goal identity");
  return id;
}

function goalRecord(entry: DelegatedGoalEntry) {
  const waiting = entry.waiting
    ? { reason: entry.waiting, resumeAt: entry.diagnostics?.waitDeadline ?? undefined }
    : undefined;
  return {
    id: entry.id,
    text: entry.text,
    brief: entry.brief,
    status: entry.status,
    tasks: entry.tasks,
    tokensUsed: entry.tokensUsed,
    tokenBudget: entry.tokenBudget ?? undefined,
    tokenBudgetExplicit: entry.tokenBudget !== null,
    continuationLimits: entry.continuationLimits,
    waiting,
  };
}
export function controlFingerprint(entry: DelegatedGoalEntry) {
  const record = goalControlFingerprint(goalRecord(entry));
  return JSON.stringify([
    record,
    entry.child,
    entry.story?.questions,
    entry.planning,
    entry.repos,
    entry.model,
    entry.originBindings,
  ]);
}
export function nextStatus(entry: DelegatedGoalEntry, status: GoalStatus) {
  return resolveGoalTransitionStatus(goalRecord(entry), status);
}
function checklist(
  previous: DelegatedGoalEntry["tasks"],
  additions: string[],
  facts: MutationFacts,
) {
  const pending = additions.map((text) => ({
    text: savedGoalTaskText(text),
    status: "pending" as const,
  }));
  return mergeGoalChecklist(previous, pending, [], () => consumeId(facts)).map((task) => ({
    ...task,
    id: task.id!,
  }));
}
function savedGoalBrief(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > MAX_SAVED_GOAL_BRIEF_LENGTH)
    throw new Error(`Saved Goal brief must be at most ${MAX_SAVED_GOAL_BRIEF_LENGTH} characters`);
  return value.trim() || undefined;
}
function objective(value: unknown, max: number) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max) {
    throw new Error(`Expected text of 1–${max} characters`);
  }
  return value.trim();
}
export function budget(value: unknown) {
  const inRange =
    Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= MAX_TOKEN_BUDGET;
  if (value !== undefined && !inRange) throw new Error("Invalid token budget");
  return value as number | undefined;
}

export function allowedRequestFields(action: string): string[] {
  const planning = goalPlanningFields(action);
  if (action === "goals.create")
    return [...BASE_REQUEST_FIELDS, ...CREATE_REQUEST_FIELDS, ...planning];
  return [
    ...BASE_REQUEST_FIELDS,
    "expectedEntryRevision",
    ...(ACTION_REQUEST_FIELDS.get(action) ?? []),
    ...planning,
  ];
}
export function validateRequestFields(request: DelegatedGoalRequest): void {
  const allowed = allowedRequestFields(request.action);
  if (Object.keys(request).some((key) => !allowed.includes(key)))
    throw new Error("Unknown delegated goal request fields");
}

export function savedGoalModel(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > MAX_MODEL_LENGTH)
    throw new Error("Invalid saved Goal coordinator model");
  return value;
}

export function createEntry(
  next: DelegatedGoals,
  request: DelegatedGoalRequest,
  facts: MutationFacts,
): DelegatedGoalEntry {
  const r = request;
  if (r.expectedGoalId !== null || r.expectedEntryRevision !== undefined)
    throw new Error("Create requires null goal identity");
  if (r.expectedRegistryRevision !== undefined && r.expectedRegistryRevision !== next.revision)
    throw new Error("Registry changed");
  if (next.entries.length >= MAX_GOAL_ENTRIES)
    throw new Error("Delegated goal history limit reached");
  const validInitialTasks =
    r.initialTasks === undefined ||
    (Array.isArray(r.initialTasks) &&
      r.initialTasks.length <= MAX_GOAL_TASKS &&
      r.initialTasks.every(
        (task) =>
          typeof task === "string" ||
          (task &&
            Object.keys(task).every((key) => key === "text" || key === "status") &&
            typeof task.text === "string" &&
            ["pending", "in_progress", "completed", "blocked"].includes(task.status)),
      ));
  if (!validInitialTasks) throw new Error("Invalid initial Goal checklist");
  const initialPrs = r.initialPrs ?? { prs: [], checks: [] };
  if (
    !Array.isArray(initialPrs.prs) ||
    initialPrs.prs.length > MAX_GOAL_PRS ||
    !Array.isArray(initialPrs.checks) ||
    initialPrs.checks.length > MAX_GOAL_PRS ||
    normalizeGoalPrs(initialPrs.prs)?.length !== initialPrs.prs.length ||
    normalizeGoalChecks(initialPrs.checks)?.length !== initialPrs.checks.length
  )
    throw new Error("Invalid initial Goal PR metadata");
  const record = createGoalRecord({
    id: consumeId(facts),
    activationId: consumeId(facts),
    text: objective(r.objective, MAX_GOAL_OBJECTIVE_LENGTH),
    tokenBudget: budget(r.tokenBudget),
    baselineTokens: 0,
    now: facts.now,
  });
  const initialTasks = (r.initialTasks ?? []).map((task) =>
    typeof task === "string"
      ? { text: savedGoalTaskText(task), status: "pending" as const }
      : { text: savedGoalTaskText(task.text), status: task.status },
  );
  const tasks = mergeGoalChecklist([], initialTasks, [], () => consumeId(facts)).map((task) => ({
    ...task,
    id: task.id!,
  }));
  const limits =
    r.continuationLimits === undefined ? {} : { continuationLimits: copy(r.continuationLimits) };
  const brief = savedGoalBrief(r.brief);
  const entry: DelegatedGoalEntry = {
    id: record.id,
    revision: 1,
    text: record.text,
    ...(brief === undefined ? {} : { brief }),
    ...(r.model === undefined ? {} : { model: savedGoalModel(r.model) }),
    status: record.status,
    tasks,
    child: null,
    ...limits,
    ...(r.repos === undefined ? {} : { repos: copy(r.repos) }),
    tokenBudget: record.tokenBudget ?? null,
    tokensUsed: record.tokensUsed,
    automaticTurns: record.automaticModelTurns,
    noProgressTurns: record.toolFreeRepeatCount,
    summary: null,
    waiting: null,
    prs: copy(initialPrs.prs),
    checks: copy(initialPrs.checks),
  };
  next.entries.push(entry);
  return entry;
}

export function applyEntryAction(
  entry: DelegatedGoalEntry,
  request: DelegatedGoalRequest,
  facts: MutationFacts,
): void {
  const r = request;
  switch (r.action) {
    case "goals.edit":
      if (
        entry.status === "active" &&
        (r.tokenBudget !== undefined || r.continuationLimits !== undefined)
      )
        throw new Error("Pause goal before editing limits");
      entry.text = objective(r.objective, MAX_GOAL_OBJECTIVE_LENGTH);
      if (r.brief !== undefined) {
        const brief = savedGoalBrief(r.brief);
        if (brief === undefined) delete entry.brief;
        else entry.brief = brief;
      }
      if (r.model !== undefined) entry.model = savedGoalModel(r.model);
      if (r.tokenBudget !== undefined)
        entry.tokenBudget = r.tokenBudget === null ? null : budget(r.tokenBudget)!;
      if (r.continuationLimits !== undefined) entry.continuationLimits = copy(r.continuationLimits);
      return;
    case "goals.dependencies":
      entry.planning = setGoalDependencies(entry.planning, entry.tasks, r.taskId!, r.waitsFor!);
      return;
    case "goals.blocker.add":
      entry.planning = addGoalBlocker(
        entry.planning,
        entry.tasks,
        r.blockerReason!,
        r.blockerEvidence!,
        r.blockerTaskId,
        { id: consumeId(facts), now: facts.now },
      );
      return;
    case "goals.blocker.clear":
      entry.planning = clearGoalBlocker(entry.planning, entry.tasks, r.blockerId!, facts.now);
      return;
    case "goals.add_task":
      if (entry.tasks.length >= MAX_GOAL_TASKS) throw new Error("Goal task limit reached");
      entry.tasks = checklist(entry.tasks, [savedGoalTaskText(r.text)], facts);
      return;
    case "goals.tasks": {
      if (r.repos !== undefined) {
        if (entry.child && JSON.stringify(entry.repos ?? []) !== JSON.stringify(r.repos))
          throw new Error("Repository scope is pinned to the retained child attempt");
        entry.repos = copy(r.repos);
      }
      const taskChanges = Boolean(r.taskEdits?.length || r.removeTaskIds?.length);
      if (
        r.brief === undefined &&
        r.objective === undefined &&
        r.model === undefined &&
        !taskChanges &&
        r.repos === undefined
      )
        throw new Error(
          "Saved Goal update must change its objective, brief, model, repositories or tasks",
        );
      if (r.model !== undefined) entry.model = savedGoalModel(r.model);
      if (r.objective !== undefined) entry.text = objective(r.objective, MAX_GOAL_OBJECTIVE_LENGTH);
      if (r.brief !== undefined) {
        const brief = savedGoalBrief(r.brief);
        if (brief === undefined) delete entry.brief;
        else entry.brief = brief;
      }
      if (taskChanges) {
        entry.tasks = mutateSavedGoalTasks(
          entry.tasks,
          r.taskEdits ?? [],
          r.removeTaskIds ?? [],
          () => consumeId(facts),
        );
        pruneGoalDependencies(entry.planning, entry.tasks);
      }
      return;
    }
    default:
      throw new Error("Unknown pure delegated goal action");
  }
}

export function normalizeTaskDescriptions(
  entry: DelegatedGoalEntry,
  facts: { id: string; now: number },
): void {
  const dependencies = JSON.stringify(entry.planning?.dependencies);
  pruneGoalDependencies(entry.planning, entry.tasks);
  if (dependencies !== JSON.stringify(entry.planning?.dependencies)) {
    const story = (entry.story ??= emptyGoalStory());
    recordGoalEvent(
      story,
      "edited",
      "Task dependencies updated after a recorded task removal",
      undefined,
      facts.now,
      undefined,
      facts.id,
    );
  }
  if (Array.isArray(entry.tasks))
    entry.tasks = entry.tasks.map((task) => ({
      ...task,
      text: typeof task.text === "string" ? task.text.trim() : task.text,
    }));
}

export function applyEntryEvent(
  entry: DelegatedGoalEntry,
  request: DelegatedGoalRequest,
  facts: { id: string; now: number },
): void {
  entry.story ??= emptyGoalStory();
  if (request.action === "goals.answer") return;
  const kind =
    request.action === "goals.pause"
      ? entry.status === "complete"
        ? "completed"
        : "paused"
      : EVENT_KINDS.get(request.action);
  if (!kind) throw new Error("Unknown delegated goal event kind");
  let text: string;
  switch (request.action) {
    case "goals.dependencies":
      text = "Advisory task dependencies updated";
      break;
    case "goals.blocker.add":
      text = `Recorded blocker: ${request.blockerReason?.trim()}`;
      break;
    case "goals.blocker.clear": {
      const blocker = entry.planning?.blockers.find((item) => item.id === request.blockerId);
      text = `Recorded blocker cleared: ${blocker?.reason}`;
      break;
    }
    case "goals.complete":
      text = request.ownerOverrideReason
        ? entry.summary!
        : `Parent verified completion: ${entry.summary}`;
      break;
    case "goals.add_task":
      text = `Task added: ${request.text?.trim()}`;
      break;
    case "goals.pr":
      text =
        request.remove === true
          ? `Host-registered PR removed: ${request.pr}`
          : `Host-registered PR added or refreshed: ${request.pr}`;
      break;
    case "goals.tasks":
      text = "Saved-Goal checklist edited";
      break;
    default:
      text = `Goal ${kind}`;
  }
  recordGoalEvent(entry.story, kind, text, undefined, facts.now, undefined, facts.id);
}

export function validateDelegatedGoals(state: DelegatedGoals): void {
  const validRegistry =
    state?.version === 1 &&
    Number.isSafeInteger(state.revision) &&
    state.revision >= 0 &&
    Array.isArray(state.entries) &&
    state.entries.length <= MAX_GOAL_ENTRIES;
  if (!validRegistry) throw new Error("Invalid delegated registry");
  const ids = new Set<string>();
  const childTasks = new Set<string>();
  for (const entry of state.entries) validateEntry(entry, ids, childTasks);
}
function validateEntry(e: DelegatedGoalEntry, ids: Set<string>, childTasks: Set<string>): void {
  const validIdentity =
    e && /^[a-f0-9-]{36}$/i.test(e.id) && !ids.has(e.id) && isPositiveInteger(e.revision);
  if (!validIdentity) throw new Error("Invalid delegated identity");
  ids.add(e.id);
  objective(e.text, MAX_OBJECTIVE_LENGTH);
  if (
    e.brief !== undefined &&
    (typeof e.brief !== "string" || e.brief.length > MAX_SAVED_GOAL_BRIEF_LENGTH)
  )
    throw new Error("Invalid saved Goal brief");
  savedGoalModel(e.model);
  if (!GOAL_STATUSES.includes(e.status)) throw new Error("Invalid delegated status");
  budget(e.tokenBudget === null ? undefined : e.tokenBudget);
  validateGoalLimitOverrides(e.continuationLimits);
  validateGoalStory(e.story);
  validateGoalReview(e.review, e.id);
  if (e.reviewTruncated !== undefined && typeof e.reviewTruncated !== "boolean")
    throw Error("Invalid review coverage");
  for (const question of e.story?.questions ?? [])
    for (const id of question.attachmentIds ?? []) {
      const ref = e.review?.find((item) => item.id === id);
      if (
        !(ref
          ? ref.questionId === question.id && ref.workerEpoch === question.workerEpoch
          : e.reviewTruncated === true)
      )
        throw Error("Question review reference ownership changed");
    }
  validateGoalDiagnostics(e.diagnostics);
  validateGoalPlanning(e.planning, e.tasks);
  if (![e.tokensUsed, e.automaticTurns, e.noProgressTurns].every(isCount))
    throw new Error("Invalid delegated accounting");
  validateTasks(e.tasks);
  validateChild(e.child, childTasks);
  if (e.status === "active" && !e.child)
    throw new Error("Active delegated goal requires child linkage");
  if (
    e.child?.backend === "pi-auto" &&
    JSON.stringify(e.repos ?? []) !== JSON.stringify(e.child.repos ?? [])
  )
    throw new Error("Saved Goal repository scope differs from its pinned Pi Auto attempt");
  if (e.child?.backend === "native" && e.originBindings)
    throw new Error("Native Goal cannot contain Pi Auto repository origins");
  if (e.repos !== undefined && !validatePersistedRepositoryRoots(e.repos))
    throw new Error("Invalid saved Goal repository scope");
  if (e.originBindings !== undefined) validateGoalOriginBindings(e.originBindings, e.repos);
  const prLimit =
    e.child?.backend === "pi-auto" || e.originBindings ? MAX_PI_AUTO_GOAL_PRS : MAX_GOAL_PRS;
  if (e.prs !== undefined && normalizeGoalPrs(e.prs, prLimit)?.length !== e.prs.length)
    throw new Error("Invalid goal PRs");
  if (e.checks !== undefined && normalizeGoalChecks(e.checks, prLimit)?.length !== e.checks.length)
    throw new Error("Invalid goal checks");
  if (e.hostPrs !== undefined && normalizeGoalPrs(e.hostPrs, prLimit)?.length !== e.hostPrs.length)
    throw new Error("Invalid host-registered Goal PRs");
  if (
    e.initialHostPrRefs !== undefined &&
    (!Array.isArray(e.initialHostPrRefs) ||
      e.initialHostPrRefs.length > MAX_GOAL_PRS ||
      new Set(e.initialHostPrRefs).size !== e.initialHostPrRefs.length ||
      e.initialHostPrRefs.some((ref) => typeof ref !== "string" || parsePrRef(ref).ref !== ref))
  )
    throw new Error("Invalid create-time Goal PR provenance");
  if (
    e.hostChecks !== undefined &&
    normalizeGoalChecks(e.hostChecks, prLimit)?.length !== e.hostChecks.length
  )
    throw new Error("Invalid host Goal checks");
  if (
    e.hostPrFailures !== undefined &&
    (!Array.isArray(e.hostPrFailures) ||
      e.hostPrFailures.length > prLimit ||
      e.hostPrFailures.some(
        (failure) =>
          !failure ||
          typeof failure.ref !== "string" ||
          !e.hostPrs?.some((pr) => pr.ref === failure.ref) ||
          typeof failure.event !== "string" ||
          failure.event.length > 64 ||
          typeof failure.eventId !== "string" ||
          failure.eventId.length > 256 ||
          !Number.isFinite(failure.at) ||
          typeof failure.reason !== "string" ||
          failure.reason.length > 1000,
      ))
  )
    throw new Error("Invalid saved Goal host PR watch failure");
  for (const [value, max] of [
    [e.summary, MAX_SUMMARY_LENGTH],
    [e.waiting, 1000],
  ] as const)
    if (value !== null && (typeof value !== "string" || value.length > max))
      throw new Error("Invalid delegated status detail");
}
export function validateGoalOriginBindings(bindings: GoalOriginBinding[], roots?: string[]): void {
  const valid =
    Array.isArray(bindings) &&
    bindings.length > 0 &&
    bindings.length <= 32 &&
    bindings.every(
      (binding) =>
        !!binding &&
        typeof binding.name === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(binding.name) &&
        typeof binding.repository === "string" &&
        typeof binding.assigned_branch === "string" &&
        binding.assigned_branch.length > 0 &&
        binding.assigned_branch.length <= 512 &&
        !/[\0\r\n]/.test(binding.assigned_branch) &&
        /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(binding.baseline_commit) &&
        (binding.forgeRepository === undefined ||
          (typeof binding.forgeRepository === "string" &&
            binding.forgeRepository.length <= 512 &&
            binding.forgeRepository === binding.forgeRepository.toLowerCase())),
    );
  if (!valid || !validatePersistedRepositoryRoots(bindings.map((item) => item.repository)))
    throw new Error("Invalid host-captured Goal repository origins");
  if (roots && JSON.stringify(bindings.map((item) => item.repository)) !== JSON.stringify(roots))
    throw new Error("Goal repository origins differ from the pinned repository scope");
  if (new Set(bindings.map((item) => item.name)).size !== bindings.length)
    throw new Error("Goal repository origins contain duplicate names");
}
function validateTasks(tasks: DelegatedGoalEntry["tasks"]): void {
  const validList =
    Array.isArray(tasks) &&
    tasks.length <= MAX_GOAL_TASKS &&
    new Set(tasks.map((t) => t.id)).size === tasks.length;
  if (!validList) throw new Error("Invalid delegated tasks");
  if (new Set(tasks.map((task) => savedGoalTaskText(task.text))).size !== tasks.length)
    throw new Error("Goal tasks need distinct descriptions after trimming");
  for (const task of tasks) {
    if (
      typeof task.id !== "string" ||
      !task.id ||
      task.id.length > MAX_ID_LENGTH ||
      !TASK_STATUSES.includes(task.status)
    )
      throw new Error("Invalid delegated task");
    savedGoalTaskText(task.text);
  }
}
function validateChild(child: DelegatedGoalChild | null, childTasks: Set<string>): void {
  if (child === null) return;
  if (
    !child ||
    (child.backend !== undefined && !["native", "pi-auto"].includes(child.backend)) ||
    (child.piAutoWorkerBin !== undefined &&
      (child.backend !== "pi-auto" ||
        typeof child.piAutoWorkerBin !== "string" ||
        !child.piAutoWorkerBin.startsWith("/nix/store/") ||
        child.piAutoWorkerBin.length > 4096)) ||
    (child.backend === "pi-auto" &&
      (!child.piAutoWorkerBin || !validatePersistedRepositoryRoots(child.repos))) ||
    (child.repos !== undefined && !validatePersistedRepositoryRoots(child.repos)) ||
    ![child.taskId, child.childId, child.jobId].every(isLinkId) ||
    !isPositiveInteger(child.attempt)
  )
    throw new Error("Invalid child linkage");
  if (
    child.model !== undefined &&
    !(
      typeof child.model === "string" &&
      child.model.trim() &&
      child.model.length <= MAX_MODEL_LENGTH
    )
  )
    throw new Error("Invalid child launch model");
  if (childTasks.has(child.taskId))
    throw new Error("Dedicated child task cannot belong to multiple goals");
  childTasks.add(child.taskId);
}

export function belongsToAttempt(ref: GoalReviewReference, child: DelegatedGoalChild | null) {
  return (
    ref.taskId === child?.taskId && ref.childId === child?.childId && ref.attempt === child?.attempt
  );
}
export function applyObservedFields(
  entry: DelegatedGoalEntry,
  observed: DelegatedGoalObservation,
  fields: readonly ObservedField[],
): void {
  for (const key of fields) {
    if (entry.child?.backend === "pi-auto" && (key === "prs" || key === "checks")) continue;
    if (entry.child?.backend === "pi-auto" && key === "status" && observed.status === "complete")
      throw new Error("Pi Auto saved Goal completion is host-owned");
    if (Object.hasOwn(observed, key)) (entry as any)[key] = copy(observed[key]);
  }
}
export function mergeObservedMetadata(
  entry: DelegatedGoalEntry,
  observed: DelegatedGoalObservation,
): void {
  if (observed.story) entry.story = mergeGoalStory(entry.story, observed.story);
  if (!observed.review) return;
  validateGoalReview(observed.review, entry.id);
  const review = observed.review.filter((ref) => {
    const known = entry.review?.some((previous) => previous.id === ref.id);
    return known || belongsToAttempt(ref, entry.child);
  });
  const pendingAttachments = (entry.story?.questions ?? [])
    .filter((question) => question.status === "pending")
    .flatMap((question) => question.attachmentIds ?? []);
  const merged = mergeGoalReview(entry.review, review, pendingAttachments);
  entry.review = merged.refs;
  if (merged.truncated) entry.reviewTruncated = true;
}
export function mayHaveCompleted(entry: DelegatedGoalEntry, request: DelegatedGoalRequest) {
  return (
    !!entry.child &&
    !["complete", "cleared"].includes(entry.status) &&
    PAUSE_OR_RESUME.includes(request.action)
  );
}
export function verifiedTaskEvidence(
  entry: DelegatedGoalEntry,
  request: DelegatedGoalRequest,
): Map<string, string> {
  if (Buffer.byteLength(JSON.stringify(request), "utf8") > MAX_COMPLETION_REQUEST_BYTES)
    throw new Error("Completion evidence exceeds request budget");
  if (entry.planning?.blockers.some((blocker) => blocker.clearedAt === undefined))
    throw new Error("Resolve recorded blockers before completion");
  if (entry.story?.questions?.some((question) => question.status === "pending"))
    throw new Error("Resolve pending questions before completion");
  const evidence = request.taskEvidence ?? [];
  if (!Array.isArray(evidence) || evidence.length > MAX_GOAL_TASKS)
    throw new Error("Invalid task completion evidence");
  const verified = new Map<string, string>();
  for (const item of evidence) {
    const validTask =
      item &&
      Object.keys(item).sort().join(",") === "evidence,taskId" &&
      typeof item.taskId === "string" &&
      !verified.has(item.taskId) &&
      entry.tasks.some((task) => task.id === item.taskId);
    if (!validTask) throw new Error("Completion evidence requires unique existing task IDs");
    const validEvidence =
      typeof item.evidence === "string" &&
      item.evidence.trim() &&
      Buffer.byteLength(item.evidence, "utf8") <= MAX_TASK_EVIDENCE_BYTES &&
      (request.ownerOverrideReason || !completionSummaryRejection(item.evidence.trim()));
    if (!validEvidence) throw new Error("Invalid task verification evidence");
    verified.set(item.taskId, item.evidence.trim());
  }
  if (
    !request.ownerOverrideReason &&
    entry.tasks.some((task) => task.status !== "completed" && !verified.has(task.id))
  )
    throw new Error(
      "Required tasks remain unfinished. Supply explicit verification evidence for each",
    );
  return request.ownerOverrideReason
    ? new Map(
        entry.tasks
          .filter((task) => task.status !== "completed")
          .map((task) => [task.id, `Left open: ${request.ownerOverrideReason}`]),
      )
    : verified;
}
export function applyMergeGate(
  entry: DelegatedGoalEntry,
  checked: DelegatedGoalRequest["checkedPrs"],
  ownerOverride = false,
) {
  if (!entry.prs?.length) return;
  if (!checked) throw new Error("Goal completion rejected: its PRs were not checked.");
  const wellFormed =
    Array.isArray(checked.prs) &&
    Array.isArray(checked.checks) &&
    checked.prs.length === checked.checks.length &&
    normalizeGoalPrs(checked.prs)?.length === checked.prs.length &&
    normalizeGoalChecks(checked.checks)?.length === checked.checks.length;
  const refs = new Set(wellFormed ? checked.prs.map((pr) => pr.ref) : []);
  const coversEveryPr = refs.size === entry.prs.length && entry.prs.every((pr) => refs.has(pr.ref));
  if (!wellFormed || !coversEveryPr)
    throw new Error("Goal completion rejected: its PR checks don't match its recorded PRs.");
  const unmerged = checked.prs.flatMap((pr, index) =>
    checked.checks[index].verdict === "ok"
      ? []
      : [`${pr.url}: ${checked.checks[index].detail ?? checked.checks[index].verdict}`],
  );
  if (unmerged.length && !ownerOverride)
    throw new Error(
      [
        "Goal completion rejected: its PRs aren't merged with green CI.",
        ...unmerged,
        "Only the user can override this, from the Work tab.",
      ].join("\n"),
    );
  entry.prs = copy(checked.prs);
  entry.checks = copy(checked.checks);
  if (entry.child?.backend === "pi-auto") {
    entry.hostPrs = copy(checked.prs);
    entry.hostChecks = copy(checked.checks);
  }
}
