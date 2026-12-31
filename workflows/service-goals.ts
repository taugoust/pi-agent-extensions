import { randomUUID } from "node:crypto";
import { currentDelegatedGoalExecutor } from "./goal-execution.ts";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "../shared/goal-text-limits.ts";
import { isFinalGoalStatus } from "../shared/goal-model.ts";
import { resolveGoalLimits } from "../shared/delegated-goal-policy.ts";
import { piAutoGoalWorkerBin } from "../shared/pi-auto-worker-bin.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { goalSessionBranch } from "../shared/goal-session-state.ts";
import { readGoalTasks, addGoalTask } from "../shared/goal-progress.ts";
import { controlFingerprint } from "./delegated-goal-transitions.ts";
import {
  DelegatedGoalRegistry,
  DelegatedGoalRevisionError,
  validateDelegatedGoals,
} from "./delegated-goals.ts";
import type {
  DelegatedGoals,
  DelegatedGoalEntry,
  DelegatedGoalRequest,
  DelegatedGoalStopProof,
  DelegatedGoalExecutor,
} from "./delegated-goal-contract.ts";
import { registerGoalReview, previewGoalReview } from "./goal-review.ts";
import { confirmHumanLegacyForget } from "./human-goal-forget.ts";
import { defaultSavedGoalRepository, validateSavedGoalRepositories } from "./goal/repositories.ts";
import { TaskwarriorGoalBackend, type GoalManagement } from "./taskwarrior-goal-backend.ts";
import { delegatedChildGoal } from "./delegated-child.ts";
import { subGoalTree } from "./goal-subgoals.ts";
import {
  validateSavedGoalControl,
  savedGoalBudgetUpdate,
  type SavedGoalControl,
} from "./saved-goal-control.ts";
import { readGoalHistory } from "./goal/history.js";
import type { GoalRuntime } from "./goal/runtime.js";
import { piAutoCoordinatorEnabled } from "./goal/experimental-settings.ts";
import type { GoalStory } from "./goal-story-contract.ts";
import type { GoalCommandController } from "./goal/commands.js";
import { parsePrRef } from "./goal/prs.ts";
import type { GoalPr, GoalCheck } from "../shared/goal-state.ts";
import type { Operation, SavedGoalPrBinding } from "./service-contract.ts";
import { createWorkflowPrTracking } from "./service-prs.ts";
import { PI_AUTO_HOST_PR_STATUSES } from "./goal/host-publication-gate.ts";

/** Delegated-goal actions that only edit metadata and never start or stop a child. */
const METADATA_GOAL_ACTIONS = [
  "goals.edit",
  "goals.limits",
  "goals.add_task",
  "goals.tasks",
  "goals.clear",
  "goals.complete",
  "goals.answer",
  "goals.reference",
  "goals.pr",
  "goals.dependencies",
  "goals.blocker.add",
  "goals.blocker.clear",
];
export const GOAL_ACTIONS = [
  "goals.create",
  "goals.start",
  "goals.pause",
  "goals.resume",
  ...METADATA_GOAL_ACTIONS,
  "goal.start",
  "goal.create_paused",
  "goal.edit",
  "goal.limits",
  "goal.pause",
  "goal.resume",
  "goal.clear",
  "goal.complete",
  "goal.add_task",
];
export const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const REVIEW_FIELDS = [
  "operation",
  "sessionId",
  "serviceEpoch",
  "expectedGoalId",
  "expectedEntryRevision",
  "referenceId",
  "question",
];
const GOAL_LIMIT_FIELDS = [
  "operation",
  "sessionId",
  "serviceEpoch",
  "requestId",
  "action",
  "expectedGoalId",
  "expectedActivationId",
  "tokenBudget",
  "continuationLimits",
];
const SAVED_GOAL_PAGE_SIZE = 50;
const EXECUTION_UNAVAILABLE =
  "Dedicated goal execution is unavailable: " +
  "required child goal/progress tools or execution policy are not enabled. " +
  "Paused metadata remains available.";
const EXECUTOR_UNAVAILABLE =
  "Dedicated goal child execution is unavailable for this session. " +
  "Paused goal metadata remains available.";

/** Confirmation text for starting or resuming a dedicated goal child. */
function dedicatedLaunchMessage(
  entry: DelegatedGoalEntry,
  workspace: string,
  limits: ReturnType<typeof resolveGoalLimits>,
) {
  return [
    entry.text,
    "",
    `Workspace: ${workspace}`,
    `Role: coordinator${entry.model ? ` (${entry.model})` : " (configured default)"}`,
    "New coordinator attempts use the saved model. A retained live worker keeps its model.",
    "Execution: independent dedicated child. The parent never executes this goal.",
    "It may edit this workspace and make paid model calls.",
    `Dedicated automatic limit: ${limits.automaticTurns ?? "unlimited"} responses.`,
    `Dedicated no-progress limit: ${limits.noProgressTurns ?? "unlimited"} repeated runs.`,
    "Unset limits inherit the configured defaults. This execution uses the values shown above.",
    `Token budget: ${entry.tokenBudget ?? "unlimited"}. The final request can exceed it.`,
  ].join("\n");
}

/** Each saved Goal's parent and nested subGoals, read from the registry catalog. */
function hierarchyOf(entries: DelegatedGoals["entries"], store: TaskwarriorGoalBackend) {
  const parentOf = (id: string) => store.loadedDetails[id].management.parent!;
  const tree = subGoalTree(
    entries.filter((entry) => parentOf(entry.id)),
    parentOf,
  );
  return (id: string) => {
    const parent = parentOf(id);
    const subGoals = tree.get(id);
    return { ...(parent ? { parent } : {}), ...(subGoals ? { subGoals } : {}) };
  };
}

/** List rows carry enough story for cards and pending questions. Full history is per Goal. */
const LISTED_STORY_EVENTS = 5;
function listedStory(story: GoalStory): GoalStory {
  const questions = story.questions?.filter((question) => question.status === "pending");
  return {
    version: story.version,
    timeline: story.timeline.slice(-LISTED_STORY_EVENTS),
    activity: story.activity.slice(-LISTED_STORY_EVENTS),
    ...(questions?.length ? { questions } : {}),
    coverage: {
      ...story.coverage,
      timelineTruncated:
        !!story.coverage?.timelineTruncated || story.timeline.length > LISTED_STORY_EVENTS,
      activityTruncated:
        !!story.coverage?.activityTruncated || story.activity.length > LISTED_STORY_EVENTS,
      questionsTruncated:
        !!story.coverage?.questionsTruncated ||
        (story.questions?.length ?? 0) > (questions?.length ?? 0),
      questionHistoryTruncated:
        !!story.coverage?.questionHistoryTruncated || !!story.questionHistory?.length,
    },
  };
}

/** Keep Paseo's strict saved-Goal wire schema independent of private execution metadata. */
function bridgeGoals(
  snapshot: DelegatedGoals,
  store: TaskwarriorGoalBackend,
  inspectedGoalId?: string,
): DelegatedGoals {
  const hierarchy = hierarchyOf(snapshot.entries, store);
  return {
    ...snapshot,
    entries: snapshot.entries.map(
      ({
        stopProof: _stopProof,
        model: _model,
        repos: _repos,
        originBindings: _origins,
        hostPrs: _hostPrs,
        hostChecks: _hostChecks,
        initialHostPrRefs: _initialRefs,
        hostPrFailures: _hostFailures,
        child,
        prs,
        checks,
        story,
        ...entry
      }) => ({
        ...entry,
        ...(story ? { story: entry.id === inspectedGoalId ? story : listedStory(story) } : {}),
        ...hierarchy(entry.id),
        child: child
          ? {
              taskId: child.taskId,
              childId: child.childId,
              jobId: child.jobId,
              attempt: child.attempt,
              ...(child.model === undefined ? {} : { model: child.model }),
            }
          : null,
        // Registry validation already caps both lists below Paseo's limit.
        ...(prs ? { prs: prs.map(({ head: _head, headSha: _headSha, ...pr }) => pr) } : {}),
        ...(checks ? { checks } : {}),
      }),
    ),
  };
}

export async function createWorkflowGoals(
  pi: ExtensionAPI,
  context: () => ExtensionContext,
  runtime: GoalRuntime,
  commands: GoalCommandController,
  sessionId: string,
  serviceEpoch: string,
  sessionCurrent: (op?: Operation) => void,
  uiBusy: () => boolean,
  externalBusy: () => boolean,
  notice: { value: string | null },
) {
  const lifetime = runtime.lifetime;
  let toolMutation: { check(): void } | undefined;
  function current(op?: Operation) {
    sessionCurrent(op);
    toolMutation?.check();
  }
  function childExecutor(): DelegatedGoalExecutor {
    current();
    const executor = currentDelegatedGoalExecutor();
    if (executor?.sessionId !== sessionId)
      throw new Error("Dedicated goal child execution is unavailable for this session");
    return executor;
  }
  function executionUnavailableReason(entry?: Readonly<DelegatedGoalEntry>): string | null {
    try {
      const executor = childExecutor();
      if (executor.executionAvailable?.(entry) !== true)
        return (
          executor.executionUnavailableReason?.(entry)?.slice(0, 1000) || EXECUTION_UNAVAILABLE
        );
      return null;
    } catch {
      return EXECUTOR_UNAVAILABLE;
    }
  }
  /** The entry with its limits resolved against the configured defaults. */
  function piAutoWorkerExecutable(entry?: Readonly<DelegatedGoalEntry>): string {
    return piAutoGoalWorkerBin(
      entry?.child?.backend === "pi-auto" ? (entry.child.piAutoWorkerBin ?? "") : undefined,
    );
  }
  function withResolvedLimits(entry: Readonly<DelegatedGoalEntry>) {
    const limits = resolveGoalLimits(entry.continuationLimits, runtime.settings.continuationLimits);
    return { ...entry, continuationLimits: limits };
  }
  const delegatedStore = new TaskwarriorGoalBackend(sessionId, goalBackendSettings());
  const managementEdits = new Map<string, { id?: string; change: GoalManagement }>();
  const managementFingerprints = new Map<string, string>();
  function stageManagement(requestId: string, edit: { id?: string; change: GoalManagement }) {
    const fingerprint = JSON.stringify([edit.id, Object.entries(edit.change).sort()]);
    const previous = managementFingerprints.get(requestId);
    if (previous !== undefined && previous !== fingerprint)
      throw new Error("Goal request ID was reused");
    managementFingerprints.set(requestId, fingerprint);
    managementEdits.set(requestId, edit);
  }
  const initialCatalog = await delegatedStore.initialize();
  current();
  const delegated = new DelegatedGoalRegistry(
    sessionId,
    {
      executionAvailable: (entry) => executionUnavailableReason(entry) === null,
      executionUnavailableReason,
      preflight: (entry, action, cwd) => {
        const executor = childExecutor();
        if (!executor.preflight) throw new Error("Trusted Goal launch preflight is unavailable");
        return executor.preflight(withResolvedLimits(entry), action, cwd);
      },
      prepareStart: (entry) => {
        const executor = childExecutor();
        if (!executor.prepareStart)
          throw new Error("Trusted Goal backend and repository preflight is unavailable");
        return executor.prepareStart(withResolvedLimits(entry));
      },
      start: (entry, preparation, cwd) =>
        childExecutor().start(withResolvedLimits(entry), preparation, cwd),
      prepareResume: async (entry) => {
        const executor = childExecutor();
        if (entry.child?.backend === "pi-auto" && !executor.prepareResume)
          throw new Error("Trusted Pi Auto continuation preparation is unavailable");
        return executor.prepareResume?.(withResolvedLimits(entry));
      },
      resume: (entry, preparation, cwd) =>
        childExecutor().resume(withResolvedLimits(entry), preparation, cwd),
      holdResume: (entry, resume) => {
        const executor = childExecutor();
        return executor.holdResume
          ? executor.holdResume(withResolvedLimits(entry), resume)
          : resume();
      },
      activate: (entry, action) => childExecutor().activate!(withResolvedLimits(entry), action),
      pause: (entry) => childExecutor().pause(entry),
      registerReview: async (entry, title, target, role) => {
        const executor = childExecutor();
        if (!executor.reviewRoot) throw new Error("Goal review requires a newer runtime");
        return registerGoalReview(await executor.reviewRoot(entry), entry, title, target, role);
      },
      steer: (entry, message) => {
        const executor = childExecutor();
        if (!executor.steer)
          throw new Error("Worker does not support live Goal updates. Reload required");
        return executor.steer(entry, message);
      },
      updateLimits: (entry) => {
        const executor = childExecutor();
        if (!executor.updateLimits) {
          throw new Error("Worker does not support limit editing. Reload required");
        }
        return executor.updateLimits(withResolvedLimits(entry));
      },
      answer: (entry, reply, requestId) => {
        const executor = childExecutor();
        if (!executor.answer) throw new Error("Goal answers unavailable in this runtime");
        return executor.answer(entry, reply, requestId);
      },
      verifyStopped: (entry) => {
        const executor = childExecutor();
        if (!executor.verifyStopped)
          throw new Error("Owned child stop verification is unavailable");
        return executor.verifyStopped(entry);
      },
      verifyClearable: async (context) => {
        const executor = childExecutor();
        if (!executor.verifyClearable)
          throw new Error("Clear-only resource verification is unavailable");
        await executor.verifyClearable(context);
        current();
      },
      verifyLegacyForget: async (entry, pendingIntent) => {
        const executor = childExecutor();
        if (!executor.verifyLegacyForget)
          throw new Error("Human recovery eligibility is unavailable");
        await executor.verifyLegacyForget(entry, pendingIntent);
        current();
      },
      piAutoGoalView: async (entry) => {
        const executor = childExecutor();
        if (!executor.piAutoGoalView) throw new Error("Pi Auto Goal diagnostics are unavailable");
        const view = await executor.piAutoGoalView(entry);
        current();
        return view;
      },
      humanForgetReport: async (entry) => {
        const executor = childExecutor();
        if (!executor.humanForgetReport) throw new Error("Human recovery inventory is unavailable");
        const report = await executor.humanForgetReport(entry);
        current();
        return report;
      },
      verifyCleanup: async (entry) => {
        if (entry.child?.backend !== "pi-auto") return;
        const executor = childExecutor();
        if (!executor.verifyCleanup)
          throw new Error(
            "Pi Auto volume, artifact and helper teardown verification is unavailable",
          );
        await executor.verifyCleanup(entry);
      },
      verifyCompletion: (entry) => prTracking.verifyCompletion(entry),
      requiredPrs: (entry) => {
        const executor = childExecutor();
        if (!executor.requiredPrs) throw new Error("Applied repository coverage is unavailable");
        return executor.requiredPrs(entry);
      },
      registerPr: (entry, ref) => prTracking.registerPr(entry, ref),
      // Lets a restarted parent settle a start whose outcome it lost (#707).
      findLaunch: (entry) => {
        const executor = childExecutor();
        if (!executor.findLaunch) throw new Error("The Goal coordinator inventory is unavailable");
        return executor.findLaunch(entry);
      },
      observe: (entry) => {
        try {
          const executor = childExecutor();
          return executor.observe?.(entry) ?? Promise.resolve(null);
        } catch {
          return Promise.resolve(null);
        }
      },
    },
    (state, request) => {
      return delegatedStore.save(
        state,
        request ? managementEdits.get(request.requestId) : undefined,
      );
    },
    initialCatalog.state,
    {
      initial: initialCatalog.intents,
      save: (intent) => delegatedStore.saveIntent(intent),
    },
    () => delegatedStore.load(),
    current,
  );
  const launches = new Map<
    string,
    { fingerprint: string; result: ReturnType<typeof delegated.mutate> }
  >();
  async function mutateGoal(request: DelegatedGoalRequest) {
    current();
    if (["goals.start", "goals.resume"].includes(request.action)) {
      const fingerprint = JSON.stringify(Object.entries(request).sort());
      const previous = launches.get(request.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("Goal request ID was reused");
        return previous.result;
      }
      const result = lifetime.run("launch", async () => {
        await delegated.validateLaunch(request);
        const entry = delegated
          .snapshot()
          .entries.find((entry) => entry.id === request.expectedGoalId)!;
        const limits = withResolvedLimits(entry).continuationLimits;
        if (!(await delegatedStore.authorize(request, context().cwd, limits))) {
          await delegated.refresh();
          return delegated.snapshot();
        }
        return delegated.mutate(sessionId, request);
      });
      launches.set(request.requestId, { fingerprint, result });
      return result;
    }
    if (["goals.pause", "goals.clear", "goals.complete"].includes(request.action))
      await delegatedStore.cancel(request.expectedGoalId!);
    return delegated.mutate(sessionId, request);
  }
  const prTracking = createWorkflowPrTracking(
    pi,
    context,
    lifetime,
    delegated,
    childExecutor,
    current,
    notice,
  );
  let readyGoals: Promise<void> | undefined;
  function startReadyGoals() {
    if (readyGoals) return readyGoals;
    if (
      lifetime.closed ||
      uiBusy() ||
      toolMutation ||
      externalBusy() ||
      !delegatedStore.hasQueuedGoals()
    )
      return Promise.resolve();
    return (readyGoals = lifetime
      .run("ready-goals", async () => {
        try {
          for (const queued of await delegatedStore.ready()) {
            current();
            if (executionUnavailableReason()) continue;
            await delegated.refresh();
            const entry = delegated
              .snapshot()
              .entries.find((entry) => entry.id === queued.request.expectedGoalId)!;
            const fence = {
              check() {
                if (
                  JSON.stringify(queued.limits) !==
                  JSON.stringify(withResolvedLimits(entry).continuationLimits)
                )
                  throw new Error("Goal launch limits changed. Start it again.");
              },
            };
            toolMutation = fence;
            try {
              fence.check();
              await delegated.mutate(
                sessionId,
                { ...queued.request, repos: queued.repos },
                queued.cwd,
              );
            } catch (error) {
              await delegatedStore.cancel(entry.id);
              notice.value = error instanceof Error ? error.message : String(error);
            } finally {
              if (toolMutation === fence) toolMutation = undefined;
            }
          }
        } catch (error) {
          notice.value = error instanceof Error ? error.message : String(error);
        }
      })
      .finally(() => {
        readyGoals = undefined;
      }));
  }
  lifetime.every("ready-goals-poll", 5000, () => startReadyGoals());
  let completionLeaf: string | null | undefined;
  let completedGoalsKey: string | undefined;
  let completedGoalsCache: ReturnType<typeof readGoalHistory> = [];
  let lastCompletion: {
    id: string;
    text: string;
    summary: string | null;
  } | null = null;
  function completion() {
    const leaf = context().sessionManager.getLeafId();
    if (leaf === completionLeaf) return lastCompletion;
    completionLeaf = leaf;
    lastCompletion = null;
    const entries = goalSessionBranch(context().sessionManager);
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i] as any;
      const goal =
        entry.type === "custom" && entry.customType === "goal-state" ? entry.data?.goal : undefined;
      if (
        goal?.status !== "complete" ||
        typeof goal.id !== "string" ||
        typeof goal.text !== "string"
      )
        continue;
      let summary: string | null = null;
      for (const later of entries.slice(i + 1) as any[]) {
        const message = later.type === "message" ? later.message : undefined;
        if (
          message?.role === "toolResult" &&
          (message.toolName === "goal_complete" || message.toolName === "goal_manage") &&
          !message.isError &&
          message.details?.goal_id === goal.id &&
          typeof message.details.summary === "string" &&
          message.content?.some(
            (part: any) => part.type === "text" && part.text?.startsWith("Goal complete:"),
          )
        ) {
          summary = message.details.summary.slice(0, 4000);
          break;
        }
      }
      lastCompletion = { id: goal.id, text: goal.text.slice(0, 4000), summary };
      break;
    }
    return lastCompletion;
  }
  function completedGoals(activeGoalId: string | null) {
    const key = `${context().sessionManager.getLeafId() ?? ""}/${activeGoalId ?? ""}`;
    if (key === completedGoalsKey) return completedGoalsCache;
    completedGoalsKey = key;
    completedGoalsCache = readGoalHistory(context());
    return completedGoalsCache;
  }
  let delegatedRefresh: Promise<unknown> | undefined;
  function refreshDelegatedGoalsInBackground(initial = false) {
    if (delegatedRefresh) return;
    delegatedRefresh = lifetime
      .background("refresh-goals", async () => {
        try {
          await delegated.refresh();
          current();
          if (initial) {
            prTracking.sync();
            await prTracking.recover();
          }
        } catch (error) {
          if (initial) notice.value = `Saved Goal refresh failed: ${String(error).slice(0, 1000)}`;
        }
      })
      .finally(() => {
        delegatedRefresh = undefined;
      });
  }
  function goalReviewAvailable(): boolean {
    try {
      return typeof childExecutor().reviewRoot === "function";
    } catch {
      return false;
    }
  }
  /** Confirmation text for the read-only legacy parent goal flow. */
  function legacyGoalLaunchMessage(r: any) {
    const objective = r.objective ?? runtime.activeGoal?.text ?? "";
    const selectedModel = context().model;
    const model = selectedModel
      ? `${selectedModel.provider}/${selectedModel.id}`
      : "the current Pi model";
    const automatic = runtime.settings.continuationLimits.automaticTurns ?? "unlimited";
    const budget = r.tokenBudget ?? runtime.activeGoal?.tokenBudget ?? "unlimited";
    return (
      `${objective}\n\nWorkspace: ${context().cwd}\n` +
      `Uses ${model} with ${context().thinkingLevel ?? "current"} thinking and its active tools. ` +
      "It may edit this workspace and make paid model calls. " +
      `Automatic limit: ${automatic} responses. ` +
      `Token budget: ${budget}. The final request can exceed it.`
    );
  }
  function findDelegatedEntry(id: unknown) {
    return delegated.snapshot().entries.find((entry) => entry.id === id);
  }
  function activeActivationId() {
    return runtime.activeGoal?.activationId ?? runtime.activeGoal?.id;
  }
  type SavedEntry = ReturnType<typeof delegated.snapshot>["entries"][number];
  function savedGoalView(
    entry: SavedEntry,
    tasks = true,
    hierarchy = hierarchyOf(delegated.snapshot().entries, delegatedStore),
  ) {
    const { parent: _parent, ...management } = delegatedStore.loadedDetails[entry.id].management;
    const brief = {
      id: entry.id,
      ...hierarchy(entry.id),
      objective: tasks ? entry.text : entry.text.slice(0, 320),
      status:
        delegatedStore.loadedDetails[entry.id].startState.state === "queued"
          ? "queued"
          : entry.status,
      revision: entry.revision,
      child: entry.child,
      ...(entry.piAuto ? { piAuto: entry.piAuto } : {}),
      repos: entry.repos ?? [],
      taskCount: entry.tasks.length,
      completedTasks: entry.tasks.filter((task) => task.status === "completed").length,
    };
    if (!tasks) return brief;
    return {
      ...brief,
      tasks: entry.tasks,
      management,
      ...(entry.brief === undefined ? {} : { brief: entry.brief }),
      ...(entry.model === undefined ? {} : { model: entry.model }),
      waiting: entry.waiting,
      summary: entry.summary,
      continuationLimits: entry.continuationLimits,
      tokenBudget: entry.tokenBudget,
      tokensUsed: entry.tokensUsed,
      observation: entry.observation,
      planning: entry.planning,
      prs: entry.child?.backend === "pi-auto" ? (entry.hostPrs ?? []) : (entry.prs ?? []),
      checks: entry.child?.backend === "pi-auto" ? (entry.hostChecks ?? []) : (entry.checks ?? []),
      ...(entry.hostPrFailures?.length ? { host_pr_failures: entry.hostPrFailures } : {}),
    };
  }
  async function readSavedGoals(params: SavedGoalControl, signal?: AbortSignal) {
    await delegated.refresh();
    current();
    prTracking.sync();
    await prTracking.recover();
    current();
    signal?.throwIfAborted();
    if (params.action === "status") {
      await delegated.refreshPiAutoGoalView(params.goal_id!);
      current();
      signal?.throwIfAborted();
    }
    const entries = delegated.snapshot().entries;
    if (params.action === "list") {
      const live = entries.filter((entry) => !isFinalGoalStatus(entry.status));
      const offset = params.offset ?? 0;
      const end = offset + SAVED_GOAL_PAGE_SIZE;
      const hierarchy = hierarchyOf(entries, delegatedStore);
      const goals = live.slice(offset, end).map((entry) => savedGoalView(entry, false, hierarchy));
      return { scope: "saved", goals, next_offset: end < live.length ? end : null };
    }
    const entry = entries.find((entry) => entry.id === params.goal_id);
    if (!entry) throw new Error("Saved Goal not found in this owner session");
    return {
      scope: "saved",
      goal: savedGoalView(entry, true, hierarchyOf(entries, delegatedStore)),
    };
  }
  async function mutateSavedGoal(
    params: SavedGoalControl,
    caller: ExtensionContext,
    signal?: AbortSignal,
  ) {
    // Controls never refuse because other work runs (#896). The registry lane serializes them,
    // and request IDs plus the launch admission stop a duplicate start.
    const create = params.action === "create";
    let entry = create ? undefined : findDelegatedEntry(params.goal_id);
    if (!create && !entry) throw new Error("Saved Goal not found in this owner session");
    const parent = create
      ? params.parent
      : entry && delegatedStore.loadedDetails[entry.id].management.parent;
    const subGoalLaunch =
      (create || params.action === "start") &&
      typeof parent === "string" &&
      findDelegatedEntry(parent) !== undefined;
    const automatic = () => runtime.agentRunOrigin === "automatic";
    if (automatic() && !subGoalLaunch) {
      throw new Error(
        "Only creating or starting owned subGoals is allowed during automatic continuation. " +
          "Other saved-Goal controls require a new user instruction",
      );
    }
    const lifecycle = ["pause", "resume", "complete"].includes(params.action);
    if (entry?.status === "active" && lifecycle) {
      // A coordinator that stopped or died reads active until it is observed.
      // Observe it now, so pause, resume and complete act on its real state.
      await delegated.refresh();
      current();
      entry = findDelegatedEntry(params.goal_id)!;
    }
    let scopedRepos = params.repos ?? entry?.repos;
    // Pause, Clear, Complete and PR registration must still work after a repository moved.
    const checksRepos =
      create ||
      params.action === "start" ||
      params.action === "resume" ||
      (params.action === "update" && params.repos !== undefined);
    if (scopedRepos !== undefined && checksRepos)
      scopedRepos = await validateSavedGoalRepositories(scopedRepos, signal);
    const piAutoForRequest = entry?.child
      ? entry.child.backend === "pi-auto"
      : piAutoCoordinatorEnabled(runtime.settings.experimental);
    if ((params.action === "start" || params.action === "resume") && piAutoForRequest)
      piAutoWorkerExecutable(entry);
    if (create && piAutoForRequest && scopedRepos === undefined) {
      const root = await defaultSavedGoalRepository(context().cwd, signal);
      if (!root)
        throw new Error("This owner cwd is a repository container; explicitly select repos");
      scopedRepos = [root];
    }
    if (
      (params.action === "start" || params.action === "resume") &&
      piAutoForRequest &&
      scopedRepos === undefined
    ) {
      if (params.action === "resume")
        throw new Error("This Pi Auto Goal has no recorded repositories");
      const root = await defaultSavedGoalRepository(context().cwd, signal);
      if (!root)
        throw new Error("This owner cwd is a repository container; explicitly select repos");
      scopedRepos = [root];
    }
    const cwd = context().cwd;
    const resolvedLimits = () =>
      JSON.stringify(
        resolveGoalLimits(entry?.continuationLimits, runtime.settings.continuationLimits),
      );
    const limits = resolvedLimits();
    const launch = params.action === "start" || params.action === "resume";
    const fence = {
      check() {
        // Cancellation must not veto saving an effect after its coordinator has launched.
        const sameContext =
          caller.sessionManager.getSessionId() === sessionId &&
          caller.cwd === cwd &&
          context().cwd === cwd;
        if (!sameContext || (launch && limits !== resolvedLimits())) {
          throw new Error("Saved-Goal launch context or limits changed");
        }
      },
    };
    // A control that runs next to another operation leaves that operation's fence in place.
    toolMutation ??= fence;
    try {
      current();
      const checkedPrs = create
        ? await prTracking.checkedSavedPrs(params.prs ?? [], signal)
        : params.action === "complete"
          ? await prTracking.completionPrChecks(entry!, signal)
          : undefined;
      current();
      signal?.throwIfAborted();
      fence.check();
      if (launch) {
        const unavailable = executionUnavailableReason();
        if (unavailable) throw new Error(unavailable);
      }
      // Fresh authorization was supplied through the registered model tool,
      // not a fabricated UI-dialog response. All registry/executor fences,
      // durable intent, exact child identity and stop proofs are shared.
      if (params.management || params.parent !== undefined) {
        stageManagement(params.request_id!, {
          id: entry?.id,
          change: {
            ...params.management,
            ...(params.parent === undefined ? {} : { parent: params.parent }),
          },
        });
      }
      // Every control applies to the Goal as it is now. What the model saw last is not checked
      // (#896). A coordinator updates its checklist all the time.
      if (entry) entry = findDelegatedEntry(entry.id) ?? entry;
      let result!: DelegatedGoals;
      try {
        result = await mutateGoal(savedGoalRequest(params, entry, checkedPrs, scopedRepos));
      } catch (error) {
        if (
          params.action !== "pr" ||
          entry?.child?.backend !== "pi-auto" ||
          !PI_AUTO_HOST_PR_STATUSES.includes(entry.status) ||
          !(error instanceof DelegatedGoalRevisionError)
        )
          throw error;
        // Only a pre-action revision race may be retried. A fresh request reruns
        // stopped-attempt, origin, forge and repository-coverage checks in full.
        const expected = controlFingerprint(entry);
        current();
        fence.check();
        await delegated.refresh();
        current();
        fence.check();
        const fresh = findDelegatedEntry(params.goal_id);
        if (
          automatic() ||
          uiBusy() ||
          readyGoals ||
          externalBusy() ||
          !fresh ||
          fresh.revision === entry.revision ||
          !PI_AUTO_HOST_PR_STATUSES.includes(fresh.status) ||
          fresh.child?.backend !== "pi-auto" ||
          controlFingerprint(fresh) !== expected
        )
          throw error;
        if (fresh.repos !== undefined) await validateSavedGoalRepositories(fresh.repos, signal);
        current();
        fence.check();
        if (automatic() || uiBusy() || readyGoals || externalBusy() || toolMutation !== fence)
          throw error;
        entry = fresh;
        result = await mutateGoal({
          ...savedGoalRequest(params, entry, undefined, entry.repos),
          requestId: randomUUID(),
        });
      }
      current();
      prTracking.sync();
      const id = create ? result.entries.at(-1)!.id : params.goal_id!;
      // A stopped Pi Auto Goal names its sealed Draft, read from the worker's own receipt, so
      // the owner can land it right after Pause.
      const saved = findDelegatedEntry(id);
      if (saved?.child?.backend === "pi-auto" && saved.status !== "active") {
        await delegated.refreshPiAutoGoalView(id);
        current();
      }
      return { scope: "saved", goal: savedGoalView(findDelegatedEntry(id)!) };
    } finally {
      managementEdits.delete(params.request_id!);
      if (toolMutation === fence) toolMutation = undefined;
    }
  }
  function savedGoalCompletion(
    params: SavedGoalControl,
    checkedPrs?: { prs: GoalPr[]; checks: GoalCheck[] },
  ) {
    const evidence = params.task_evidence;
    const taskEvidence =
      evidence === undefined
        ? {}
        : {
            taskEvidence: evidence.map((item) => ({
              taskId: item.task_id,
              evidence: item.evidence,
            })),
          };
    const prs = checkedPrs === undefined ? {} : { checkedPrs };
    return {
      user_authorized: true,
      summary: params.summary,
      ...(params.owner_override_reason === undefined
        ? {}
        : { ownerOverrideReason: params.owner_override_reason.trim() }),
      ...taskEvidence,
      ...prs,
    };
  }
  /** The registry request for a saved-goal mutation. */
  function savedGoalRequest(
    params: SavedGoalControl,
    entry: SavedEntry | undefined,
    checkedPrs?: { prs: GoalPr[]; checks: GoalCheck[] },
    scopedRepos?: string[],
  ) {
    const budgetUpdate = savedGoalBudgetUpdate(params, entry);
    const metadataOnly =
      params.action === "update" &&
      (params.management !== undefined ||
        params.parent !== undefined ||
        params.objective !== undefined ||
        params.model !== undefined) &&
      params.repos === undefined &&
      params.brief === undefined &&
      !params.task_edits?.length &&
      !params.remove_task_ids?.length;
    const action = budgetUpdate
      ? "goals.limits"
      : metadataOnly
        ? "goals.edit"
        : params.action === "update"
          ? "goals.tasks"
          : `goals.${params.action}`;
    const target =
      params.action === "create"
        ? {
            expectedGoalId: null,
            objective: params.objective!,
            ...(params.brief === undefined ? {} : { brief: params.brief }),
            ...(params.model === undefined ? {} : { model: params.model }),
            initialTasks: (params.steps ?? []).map(({ text, status }) => ({ text, status })),
            initialPrs: checkedPrs ?? { prs: [], checks: [] },
            ...(params.token_budget === undefined ? {} : { tokenBudget: params.token_budget }),
            ...(scopedRepos === undefined ? {} : { repos: scopedRepos }),
          }
        : budgetUpdate
          ? { expectedGoalId: params.goal_id!, ...budgetUpdate }
          : { expectedGoalId: params.goal_id!, expectedEntryRevision: entry!.revision };
    const taskChanges =
      params.action === "update" && !budgetUpdate
        ? {
            ...(params.task_edits === undefined ? {} : { taskEdits: params.task_edits }),
            ...(params.remove_task_ids === undefined
              ? {}
              : { removeTaskIds: params.remove_task_ids }),
            ...(scopedRepos === undefined ? {} : { repos: scopedRepos }),
            ...(params.brief === undefined ? {} : { brief: params.brief }),
            ...(params.objective === undefined ? {} : { objective: params.objective }),
            ...(params.model === undefined ? {} : { model: params.model }),
          }
        : {};
    const launchScope =
      (params.action === "start" || params.action === "resume") && scopedRepos !== undefined
        ? { repos: scopedRepos }
        : {};
    const completion = params.action === "complete" ? savedGoalCompletion(params, checkedPrs) : {};
    const pr =
      params.action === "pr" ? { pr: params.pr, ...(params.remove ? { remove: true } : {}) } : {};
    return {
      action: action as any,
      requestId: params.request_id!,
      ...target,
      ...(metadataOnly
        ? {
            objective: params.objective ?? entry!.text,
            ...(params.model === undefined ? {} : { model: params.model }),
          }
        : taskChanges),
      ...completion,
      ...pr,
      ...launchScope,
    };
  }
  async function runCurrentGoalAction(op: Operation, r: any, commandCtx: ExtensionCommandContext) {
    const expected = r.expectedGoalId;
    const checkGoal = () => {
      current(op);
      if ((runtime.activeGoal?.id ?? null) !== expected)
        throw new Error("Goal changed. Refresh before acting");
    };
    checkGoal();
    if (["goal.edit", "goal.resume"].includes(r.action)) {
      const selectedModel = context().model;
      if (
        !selectedModel ||
        selectedModel.provider === "unknown" ||
        !context().modelRegistry.find(selectedModel.provider, selectedModel.id)
      )
        throw new Error("Select a configured Pi model before starting Goal");
      const policy = () =>
        JSON.stringify([
          context().cwd,
          context().model?.provider,
          context().model?.id,
          context().thinkingLevel,
          pi.getActiveTools?.() ?? [],
          runtime.settings.continuationLimits,
        ]);
      const approvedPolicy = policy();
      op.policyCheck = () => policy() === approvedPolicy;
      if (
        !(await commandCtx.ui.confirm(
          r.action === "goal.resume" ? "Resume Goal?" : "Update Goal?",
          legacyGoalLaunchMessage(r),
        ))
      )
        return;
      checkGoal();
      if (policy() !== approvedPolicy)
        throw new Error("The model, thinking, tools or limits changed. Review the goal again.");
    }
    if (r.action === "goal.edit") await commands.editGoal(r.objective, r.tokenBudget, commandCtx);
    else if (r.action === "goal.pause") commands.pauseGoal(commandCtx);
    else if (r.action === "goal.resume") await commands.resumeGoal(commandCtx);
    else if (r.action === "goal.complete") {
      // The user's override: completes with open tasks or PRs.
      if (
        await commandCtx.ui.confirm(
          "Mark Goal complete?",
          "Mark this goal complete now, even if tasks or completion conditions are still open?",
        )
      ) {
        checkGoal();
        const { completeVerifiedGoal } = await import("./goal/completion.ts");
        if (runtime.activeGoal!.status === "active") commands.pauseGoal(commandCtx);
        completeVerifiedGoal(runtime, context(), runtime.activeGoal!, r.summary.trim(), true);
        runtime.ensureInactiveGoalContextContract(context());
        runtime.markGoalSeen();
      }
    } else if (r.action === "goal.clear") {
      if (
        await commandCtx.ui.confirm("Clear Goal?", "Clear this goal and its pending continuation?")
      ) {
        checkGoal();
        commands.clearGoal(commandCtx);
      }
    }
  }

  /** UI command only: no saved-tool action or generic workflow mutation exposes this. */
  async function forgetLegacyGoalFromHumanUi(id: string, caller: ExtensionContext) {
    current();
    if (
      !caller.hasUI ||
      !caller.isIdle() ||
      caller.sessionManager.getSessionId() !== sessionId ||
      caller.cwd !== context().cwd ||
      runtime.activeGoal?.status === "active"
    )
      throw new Error("Open legacy recovery in the owning human UI with the current Goal paused");
    if (uiBusy() || toolMutation)
      throw new Error("Finish the current workflow operation before legacy recovery");
    const cwd = context().cwd;
    const leaf = caller.sessionManager.getLeafId();
    const menuGeneration = runtime.menuGeneration;
    const menuController = runtime.menuController;
    const fence = {
      check() {
        if (
          lifetime.closed ||
          caller.sessionManager.getSessionId() !== sessionId ||
          caller.cwd !== cwd ||
          context().cwd !== cwd ||
          caller.sessionManager.getLeafId() !== leaf ||
          runtime.menuGeneration !== menuGeneration ||
          runtime.menuController !== menuController ||
          menuController.signal.aborted ||
          !caller.isIdle()
        )
          throw new Error("Legacy recovery owner or UI context changed");
      },
    };
    toolMutation = fence;
    try {
      const binding = await delegated.previewLegacyForget(sessionId, id);
      current();
      const backend = childExecutor();
      if (!backend.humanForgetReport)
        throw new Error("Resource check UI is unavailable; reload the updated parent runtime");
      const entry = findDelegatedEntry(id);
      if (!entry) throw new Error("Goal changed before the recovery checklist");
      const report = await backend.humanForgetReport(entry);
      current();
      const reportKey = (value: typeof report) =>
        JSON.stringify([
          value.state,
          value.recordPath,
          value.recordSha256,
          value.entries.map((item) => [
            item.sequence,
            item.kind,
            item.key,
            item.resource,
            item.status,
            item.detail,
          ]),
          value.unverifiedRows ?? [],
          value.cleanupCommands,
          value.note,
        ]);
      const originalReport = reportKey(report);
      const authorization = await confirmHumanLegacyForget(binding, caller, {
        delegatedChild: false,
        report,
        prepareCleanup(commands) {
          fence.check();
          caller.ui.setEditorText(
            "Run these cleanup commands with normal permissions. " +
              "Stop if a command cannot confirm that it owns the resource.\n" +
              commands.join("\n"),
          );
          caller.ui.notify("Cleanup is ready to submit. No Goal records were changed.", "info");
        },
        isCurrent: () =>
          !lifetime.closed &&
          toolMutation === fence &&
          context().cwd === cwd &&
          caller.sessionManager.getLeafId() === leaf &&
          runtime.menuGeneration === menuGeneration &&
          runtime.menuController === menuController &&
          !menuController.signal.aborted,
      });
      if (!authorization) return;
      current();
      const freshEntry = findDelegatedEntry(id);
      if (!freshEntry) throw new Error("Goal changed during recovery confirmation");
      const freshReport = await backend.humanForgetReport(freshEntry);
      current();
      if (reportKey(freshReport) !== originalReport)
        throw new Error("Resource checks changed. Review the updated checklist before forgetting.");
      await delegated.forgetLegacyHuman(sessionId, id, binding.expectedRevision, authorization);
      current();
      prTracking.sync();
      caller.ui.notify(
        "Forgot the Goal records only. No resources were stopped or removed.",
        "info",
      );
    } finally {
      if (toolMutation === fence) toolMutation = undefined;
    }
  }

  refreshDelegatedGoalsInBackground(true);
  return {
    snapshot(inspectedGoalId?: string) {
      current();
      refreshDelegatedGoalsInBackground();
      const goal = runtime.activeGoal,
        terminal = runtime.snapshotSettingsApplicationState().terminalDetails;
      const catalog = delegated.snapshot();
      return {
        capabilities: {
          goalPlanning: true,
          goalReview: goalReviewAvailable(),
          goalLimitEditing: true,
          createPausedGoal: false,
          delegatedGoals: true,
          delegatedGoalExecution: executionUnavailableReason() === null,
        },
        delegatedGoals: bridgeGoals(catalog, delegatedStore, inspectedGoalId),
        notice: delegated.blockedReason() ?? executionUnavailableReason(),
        goal: goal
          ? {
              id: goal.id,
              ...delegatedChildGoal?.savedOverview(goal.id),
              activationId: goal.activationId ?? goal.id,
              revision: goal.revision,
              continuationLimits: goal.continuationLimits,
              effectiveLimits: runtime.continuationLimits,
              text: goal.text,
              status: goal.status,
              tasks: readGoalTasks(context(), goal),
              prs: goal.prs ?? [],
              checks: goal.checks ?? [],
              waiting: goal.waiting?.reason ?? null,
              waitDeadline: goal.waiting?.resumeAt ?? null,
              lastWake: goal.lastWake ?? null,
              lastBlocker: goal.lastBlocker ?? null,
              lastTaskUpdateAt: goal.lastTaskUpdateAt ?? null,
              iteration: goal.iteration,
              tokensUsed: goal.tokensUsed,
              tokenBudget: goal.tokenBudget ?? null,
              automaticTurns: goal.automaticModelTurns,
              noProgressTurns: goal.toolFreeRepeatCount,
              safetyPauseCause: goal.safetyPauseCause ?? null,
              summary:
                terminal?.goalId === goal.id ? (terminal.summary ?? terminal.reason ?? null) : null,
            }
          : null,
        lastCompletion: completion(),
        completedGoals: completedGoals(goal?.id ?? null),
        limits: {
          automaticTurns: runtime.settings.continuationLimits.automaticTurns,
          noProgressTurns: runtime.settings.continuationLimits.noProgressTurns,
        },
      };
    },
    async inspectGoal(id: unknown) {
      if (id !== undefined) {
        if (typeof id !== "string" || !uuid.test(id)) throw new Error("Invalid Goal inspection ID");
        if (!findDelegatedEntry(id)) throw new Error("Saved Goal not found in this owner session");
        await delegated.refreshPiAutoGoalView(id);
        current();
      }
    },
    entries: () => delegated.snapshot().entries,
    current,
    get busy() {
      return !!toolMutation || !!readyGoals;
    },
    stageManagement,
    releaseManagement: (requestId: string) => managementEdits.delete(requestId),
    managementDetails: () => delegatedStore.loadedDetails,
    validateCurrentAction(r: any) {
      const goal = runtime.activeGoal;
      const sameGoal = (goal?.id ?? null) === r.expectedGoalId;
      const sameActivation = !goal || r.expectedActivationId === activeActivationId();
      if (!sameGoal || !sameActivation) throw new Error("Goal identity or activation changed");
      if (r.action === "goal.add_task") {
        if (!runtime.activeGoal || runtime.activeGoal.status === "complete")
          throw new Error("There is no current goal to add a task to");
        if (typeof r.text !== "string" || !r.text.trim() || [...r.text.trim()].length > 503)
          throw new Error("Provide a task of at most 503 characters");
      }
      if (
        r.action === "goal.complete" &&
        (typeof r.summary !== "string" || !r.summary.trim() || r.summary.length > 2000)
      )
        throw new Error("Describe in a short summary why the goal is complete");
      if (
        r.action === "goal.edit" &&
        (typeof r.objective !== "string" ||
          !r.objective.trim() ||
          r.objective.length > MAX_GOAL_OBJECTIVE_LENGTH ||
          (r.tokenBudget !== undefined &&
            (!Number.isSafeInteger(r.tokenBudget) ||
              r.tokenBudget < 1 ||
              r.tokenBudget > 1_000_000)))
      )
        throw new Error(
          `Provide an objective of at most ${MAX_GOAL_OBJECTIVE_LENGTH} characters and an ` +
            "optional token budget between 1 and 1000000",
        );
    },
    mutateMetadata(r: any) {
      if (r.action === "goals.create") return mutateGoal(r);
      const validIdentity =
        typeof r.expectedGoalId === "string" &&
        uuid.test(r.expectedGoalId) &&
        Number.isSafeInteger(r.expectedEntryRevision) &&
        r.expectedEntryRevision >= 1;
      if (!validIdentity) throw new Error("Expected delegated goal identity and revision");
      if (r.action === "goals.complete") {
        // The Work tab's Mark complete is the user's own override: no task
        // evidence, blockers, questions or PR conditions are required.
        const {
          taskEvidence: _evidence,
          user_authorized: _authorized,
          checkedPrs: _checked,
          ...request
        } = r;
        r = { ...request, user_authorized: true, userOverride: true };
      }
      if (METADATA_GOAL_ACTIONS.includes(r.action)) {
        // Definitive metadata result: rejected edits retain the caller's draft.
        // Cache at service level only AFTER success; failed retries must reach
        // the registry's retained rejection instead of looking applied.
        return mutateGoal(r).then(() => prTracking.sync());
      }
    },
    /** Dedicated-goal actions. Start and Resume ask the user to confirm first. */
    async runDelegatedGoalAction(op: Operation, r: any, commandCtx: ExtensionCommandContext) {
      const entry = delegated.snapshot().entries.find((e) => e.id === r.expectedGoalId);
      if (r.action === "goals.pause") {
        if (entry && delegatedStore.loadedDetails[entry.id]?.startState.state === "queued") {
          await mutateGoal(r);
          return;
        }
        childExecutor();
      }
      if (["goals.start", "goals.resume"].includes(r.action)) {
        const piAuto = entry?.child
          ? entry.child.backend === "pi-auto"
          : piAutoCoordinatorEnabled(runtime.settings.experimental);
        if (piAuto) piAutoWorkerExecutable(entry);
        const unavailable = executionUnavailableReason(entry);
        if (unavailable) throw new Error(unavailable);
        if (!entry) throw new Error("Saved Goal not found");
        const workspace = context().cwd;
        const resolvedLimits = () =>
          resolveGoalLimits(entry.continuationLimits, runtime.settings.continuationLimits);
        const limits = resolvedLimits();
        const approvedLimits = JSON.stringify(limits);
        op.policyCheck = () =>
          context().cwd === workspace && JSON.stringify(resolvedLimits()) === approvedLimits;
        const title =
          r.action === "goals.start"
            ? "Start dedicated Goal child?"
            : "Resume dedicated Goal child?";
        const message = dedicatedLaunchMessage(entry, workspace, limits);
        if (!(await commandCtx.ui.confirm(title, message))) return;
        current(op);
        const changedAvailability = executionUnavailableReason(entry);
        if (changedAvailability) throw new Error(changedAvailability);
      }
      let goalRequest = r;
      if (["goals.start", "goals.resume"].includes(r.action)) {
        const piAuto = entry?.child
          ? entry.child.backend === "pi-auto"
          : piAutoCoordinatorEnabled(runtime.settings.experimental);
        if (piAuto) {
          piAutoWorkerExecutable(entry);
          let repos = entry?.repos;
          if (!repos && r.action === "goals.start") {
            const root = await defaultSavedGoalRepository(context().cwd, op.controller.signal);
            if (!root)
              throw new Error("This owner cwd is a repository container; explicitly select repos");
            repos = [root];
          }
          if (!repos) throw new Error("This Pi Auto Goal has no recorded repositories");
          goalRequest = { ...r, repos };
        }
      }
      await mutateGoal(goalRequest);
      prTracking.sync();
    },
    runCurrentGoalAction,
    /** Read-only preview of one review reference of a delegated goal. */
    async reviewPreview(r: any) {
      if (Object.keys(r).some((key) => !REVIEW_FIELDS.includes(key))) {
        throw new Error("Unknown review fields");
      }
      const entry = findDelegatedEntry(r.expectedGoalId);
      if (!entry || typeof r.referenceId !== "string")
        throw new Error("Goal review target not found");
      const executor = childExecutor();
      if (!executor.reviewRoot) throw new Error("Goal review requires a newer runtime");
      const root = await executor.reviewRoot(entry);
      const preview = await previewGoalReview(root, entry, r.referenceId, r.question);
      current();
      return { sessionId, serviceEpoch, preview };
    },
    /** Edits the current Goal's limits. */
    updateParentGoalLimits(r: any) {
      const validRequest =
        Object.keys(r).every((key) => GOAL_LIMIT_FIELDS.includes(key)) &&
        typeof r.expectedGoalId === "string";
      if (!validRequest) throw new Error("Invalid goal limit request");
      if (r.expectedActivationId !== activeActivationId())
        throw new Error("Goal activation changed");
      runtime.updateGoalLimits(context(), r.expectedGoalId, r.tokenBudget, r.continuationLimits);
    },
    addTask(r: any) {
      addGoalTask(pi, context(), runtime.activeGoal!, r.expectedGoalId, r.text);
    },
    async manageSavedGoal(
      params: SavedGoalControl,
      caller: ExtensionContext,
      signal?: AbortSignal,
    ) {
      current();
      signal?.throwIfAborted();
      validateSavedGoalControl(params);
      const sameOwner =
        caller.sessionManager.getSessionId() === sessionId && caller.cwd === context().cwd;
      if (!sameOwner) throw new Error("Saved-Goal owner session/workspace changed");
      if (params.action === "list" || params.action === "status")
        return readSavedGoals(params, signal);
      const result = await mutateSavedGoal(params, caller, signal);
      current();
      await prTracking.recover();
      current();
      return result;
    },
    forgetLegacyGoalFromHumanUi,
    /** Internal read-only PR provenance. Not an RPC action or physical cleanup proof. */
    async savedGoalPrCleanupRevision(binding: SavedGoalPrBinding): Promise<number | undefined> {
      try {
        if (binding.sessionId !== sessionId || binding.serviceEpoch !== serviceEpoch) return;
        if (parsePrRef(binding.ref).ref !== binding.ref) return;
        const { state, intents, pending } = await delegatedStore.inspection(binding.entryId);
        current();
        validateDelegatedGoals(state);
        if (!Array.isArray(intents) || !Array.isArray(pending)) return;
        const entry = state.entries.find((candidate) => candidate.id === binding.entryId);
        const local = delegated
          .snapshot()
          .entries.find((candidate) => candidate.id === binding.entryId);
        if (
          !entry ||
          !local ||
          entry.revision !== local.revision ||
          (binding.expectedRevision !== undefined && binding.expectedRevision !== entry.revision) ||
          entry.child?.backend !== "pi-auto" ||
          !["active", "paused", "complete"].includes(entry.status) ||
          intents.some((intent) => !intent || typeof intent.entryId !== "string") ||
          intents.some((intent) => intent.entryId === entry.id) ||
          pending.includes(entry.id) ||
          !entry.hostPrs?.some(
            (pr) => pr.ref === binding.ref && pr.state === "merged" && pr.ci === "green",
          )
        )
          return;
        return entry.revision;
      } catch {
        return undefined;
      }
    },
    reconcileVerifiedStoppedGoal(
      identity: {
        entryId: string;
        taskId: string;
        childId: string;
        jobId: string;
        attempt: number;
      },
      proof: DelegatedGoalStopProof,
    ) {
      current();
      return lifetime.run("stopped-goal", () =>
        delegated.reconcileVerifiedStoppedChild(sessionId, identity, proof),
      );
    },
    startReadyGoals,
  };
}
