import { createHash, randomUUID } from "node:crypto";
import { MAX_GOAL_OBJECTIVE_LENGTH } from "../shared/goal-text-limits.ts";
import { homedir } from "node:os";
import {
  ancestryStateRoot,
  readJobAncestry,
  type JobAncestry,
} from "../shared/readonly-job-ancestry.ts";
import { worktreeGoalProvenance } from "./worktree-goal-provenance.ts";
import {
  DelegatedGoalRegistry,
  DelegatedGoalRevisionError,
  validateDelegatedGoals,
  type DelegatedGoals,
  type DelegatedGoalEntry,
  type DelegatedGoalExecutor,
  type DelegatedGoalStopProof,
  type DelegatedGoalRequest,
} from "./delegated-goals.ts";
import { controlFingerprint } from "./delegated-goal-transitions.ts";
import { registerGoalReview, previewGoalReview } from "./goal-review.ts";
import { resolveGoalLimits } from "../shared/delegated-goal-policy.ts";
import { confirmHumanLegacyForget } from "./human-goal-forget.ts";
import { defaultSavedGoalRepository, validateSavedGoalRepositories } from "./goal/repositories.ts";
import { piAutoGoalWorkerBin } from "../shared/pi-auto-worker-bin.ts";
import { TaskwarriorGoalBackend, type GoalManagement } from "./taskwarrior-goal-backend.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { goalDefaultsToPiAuto } from "./goal/experimental-settings.ts";
import { goalSessionBranch } from "../shared/goal-session-state.ts";
import {
  validateGoalManagement,
  validateSavedGoalControl,
  savedGoalBudgetUpdate,
  type SavedGoalControl,
} from "./saved-goal-control.ts";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { workspaceRepositories } from "./worktree/repositories.js";
import {
  ownedWorktrees,
  recordedWorktreeOwner,
  worktreeGit,
  type OwnedWorktree,
} from "../shared/subagent-worktrees.ts";
import { withinDiscoveryBudget, yieldDiscovery } from "./worktree/discovery-budget.ts";
import { harnessReadOnlyRegistry } from "../shared/harness-readonly.ts";
import { savedGoalPrNotificationToolCallId } from "./saved-goal-notifications.ts";
import { SAVED_GOAL_STATUS_KEY, savedGoalFooterText } from "./saved-goal-footer.ts";
import { setStatusIfChanged } from "../shared/status-line.ts";
import { readGoalTasks, addGoalTask } from "../shared/goal-progress.ts";
import { readGoalHistory } from "./goal/history.js";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { addFlow, removeFlow, pruneFlow } from "./worktree/command.js";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import {
  currentWorktreePath,
  listWorktrees,
  runGit,
  pathsEqual,
  pathIdentity,
  stripTerminalControls,
} from "./worktree/git.js";
import type { WorktreeSettingsRuntime } from "./worktree/settings.js";
import { createGoal, transitionGoal, type GoalRuntime } from "./goal/runtime.js";
import { verifyHostPrCompletion } from "./goal/host-publication-gate.ts";
import {
  checkPr,
  gateResult,
  openPrRefs,
  parsePrRef,
  prFromCheck,
  PrWatchers,
  type GoalCheck,
  type GoalPr,
  type PrEvent,
} from "./goal/prs.ts";
import { currentTokenTotal } from "./goal/accounting.js";
import {
  createLandingGate,
  landPiAutoGoal,
  type PiAutoLandingDeps,
} from "./goal/pi-auto-landing.ts";
import type { GoalCommandController } from "./goal/commands.js";

function truncateServiceTextUtf8(text: string, maxBytes: number): string {
  let result = "";
  for (const character of text) {
    if (Buffer.byteLength(result + character) > maxBytes) break;
    result += character;
  }
  return result;
}

type Dialog = {
  id: string;
  operationId: string;
  kind: "input" | "select" | "confirm";
  title: string;
  message: string;
  options: string[];
};
type Operation = {
  worktreeRemovalPreview?: import("./worktree/removal-preview.ts").WorktreeRemovalPreview;
  confirmedLoss?: string;
  id: string;
  action: string;
  protectedPaths: string[];
  expectedGoalId: string | null;
  wasWaiting: boolean;
  controller: AbortController;
  policyCheck?: () => boolean;
  worktreeCwd?: string;
  dialog?: Dialog;
  reply?: (value: unknown) => void;
  reject?: (error: Error) => void;
};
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
const actions = [
  "goals.create",
  "goals.start",
  "goals.pause",
  "goals.resume",
  "goals.edit",
  "goals.limits",
  "goals.clear",
  "goals.complete",
  "goals.add_task",
  "goals.tasks",
  "goals.answer",
  "goals.reference",
  "goals.pr",
  "goals.dependencies",
  "goals.blocker.add",
  "goals.blocker.clear",
  "worktree.add",
  "worktree.remove",
  "worktree.prune",
  "worktree.open",
  "worktree.complete",
  "worktree.cleanup",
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
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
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
  "expectedPolicyRevision",
  "tokenBudget",
  "continuationLimits",
];
const SAVED_GOAL_PAGE_SIZE = 50;
const MAX_REQUESTS = 2048;
const WORKTREE_CACHE_MS = 5000;
// Repository search and git get this budget. Reading Pi's own state comes first
// and has only a generous safety deadline, so many retained subagents on a busy
// host can no longer use up the discovery time.
const WORKTREE_DISCOVERY_MS = 2000;
const WORKTREE_STATE_READ_MS = 30_000;
// Subagent ancestry reads every retained worker. Reuse it across the frequent
// worktree refreshes; it only affects which goal a worktree is shown under.
const ANCESTRY_CACHE_MS = 30_000;
const WORKTREE_TIMEOUT_MESSAGE = "Still loading some worktrees. Showing what was found so far.";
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
    "Role: coordinator (default gpt-6.1-sol. Resume retains the recorded model)",
    "Execution: independent dedicated child. The parent never executes this goal.",
    "It may edit this workspace and make paid model calls.",
    `Dedicated automatic limit: ${limits.automaticTurns ?? "unlimited"} responses.`,
    `Dedicated no-progress limit: ${limits.noProgressTurns ?? "unlimited"} repeated runs.`,
    "Unset limits inherit the configured defaults. This execution uses the values shown above.",
    `Token budget: ${entry.tokenBudget ?? "unlimited"}. The final request can exceed it.`,
  ].join("\n");
}

/** Owned worktree tasks are completed or cleaned up by task ID only. */
function validateWorktreeCompletionRequest(r: any) {
  const ownedTaskId = typeof r.taskId === "string" && /^subagent-task-[a-f0-9]{24}$/.test(r.taskId);
  if (!ownedTaskId || r.path !== undefined) {
    throw new Error("Completion/cleanup requires an owned task ID, not a path");
  }
  const validReason = typeof r.reason === "string" && r.reason.trim() && r.reason.length <= 2000;
  if (r.action === "worktree.complete" && !validReason) {
    throw new Error("Completion rationale required (1–2000 characters)");
  }
  if (r.action === "worktree.cleanup" && r.reason !== undefined) {
    throw new Error("Cleanup cannot replace completion rationale");
  }
}

/** Keep Paseo's strict saved-Goal wire schema independent of private execution metadata. */
function bridgeGoals(snapshot: DelegatedGoals): DelegatedGoals {
  return {
    ...snapshot,
    entries: snapshot.entries.map(
      ({
        stopProof: _stopProof,
        repos: _repos,
        originBindings: _origins,
        hostPrs: _hostPrs,
        hostChecks: _hostChecks,
        initialHostPrRefs: _initialRefs,
        hostPrFailures: _hostFailures,
        child,
        prs,
        checks,
        ...entry
      }) => ({
        ...entry,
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

/** A Pi Auto coordinator reported ready work. The owner lands it in the background. */
type PublicationReady = {
  ownerSessionId: string;
  entryId: string;
  childId: string;
  summary: string;
};
const publicationHooks = new Map<string, (update: PublicationReady) => void>();
(globalThis as any).__paeGoalLandingV1 ??= {
  publicationReady(update: PublicationReady) {
    publicationHooks.get(update?.ownerSessionId)?.(update);
  },
};

export function createWorkflowService(
  pi: ExtensionAPI,
  initialContext: ExtensionContext,
  runtime: GoalRuntime,
  commands: GoalCommandController,
  settings: WorktreeSettingsRuntime,
  externalBusy: () => boolean = () => false,
) {
  let ctx = initialContext,
    closed = false,
    operation: Operation | undefined,
    notice: string | null = null;
  let toolMutation: { check(): void } | undefined;
  const sessionId = ctx.sessionManager.getSessionId(),
    serviceEpoch = randomUUID();
  const requests = new Map<string, string>();
  function childExecutor(): DelegatedGoalExecutor {
    current();
    const executor = (globalThis as any).__paeDelegatedGoalExecutorV1;
    if (
      executor?.protocol !== 1 ||
      executor.sessionId !== sessionId ||
      !["start", "resume", "pause"].every((method) => typeof executor[method] === "function")
    )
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
  /** Footer for saved Goals running here. The registry's commits and refreshes signal changes. */
  function publishSavedGoalFooter(entries: readonly DelegatedGoalEntry[]) {
    if (closed) return;
    // A footer failure must never fail a saved-Goal commit.
    try {
      setStatusIfChanged(ctx.ui, SAVED_GOAL_STATUS_KEY, savedGoalFooterText(entries));
    } catch {
      // The footer is presentation only. The next change publishes again.
    }
  }
  const delegated = new DelegatedGoalRegistry(
    sessionId,
    {
      executionAvailable: (entry) => executionUnavailableReason(entry) === null,
      executionUnavailableReason,
      preflight: (entry, action) => {
        const executor = childExecutor();
        if (!executor.preflight) throw new Error("Trusted Goal launch preflight is unavailable");
        return executor.preflight(withResolvedLimits(entry), action);
      },
      prepareStart: (entry) => {
        const executor = childExecutor();
        if (!executor.prepareStart)
          throw new Error("Trusted Goal backend and repository preflight is unavailable");
        return executor.prepareStart(withResolvedLimits(entry));
      },
      start: (entry, preparation) => childExecutor().start(withResolvedLimits(entry), preparation),
      prepareResume: (entry) => {
        const executor = childExecutor();
        if (entry.child?.backend === "pi-auto" && !executor.prepareResume)
          throw new Error("Trusted Pi Auto continuation preparation is unavailable");
        return executor.prepareResume?.(withResolvedLimits(entry));
      },
      resume: (entry, preparation) =>
        childExecutor().resume(withResolvedLimits(entry), preparation),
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
      verifyCompletion: async (entry) => {
        const executor = childExecutor();
        // Backend choice is pinned to the exact retained child identity at launch. Never
        // consult the mutable experimental selector here: toggling it cannot erase a gate.
        const verification = await executor.verifyCompletion?.(entry);
        if (entry.child?.backend !== "pi-auto") return;
        if (!verification) throw new Error("Pi cannot check the Draft's Apply and cleanup receipt");
        const hostPrs = entry.hostPrs ?? [];
        if (verification.requiresPrs && !hostPrs.length)
          throw new Error("Main host has not registered any published PRs for this Pi Auto Goal");
        const fresh = await verifyHostPrCompletion(
          verification.requiredPrs ?? [],
          hostPrs,
          entry.initialHostPrRefs ?? [],
          async (previous) => {
            const parsed = parsePrRef(previous.ref);
            const check = await checkPr(parsed.ref, true, lifetime.signal);
            return {
              pr: prFromCheck(parsed.ref, check, previous),
              check: gateResult(parsed.ref, check),
            };
          },
          async (pr) => {
            if (!executor.verifyPublishedPr)
              throw new Error("Host PR commit binding is unavailable");
            await executor.verifyPublishedPr(entry, pr);
          },
        );
        return {
          requiresPrs: verification.requiresPrs,
          requiredPrs: verification.requiredPrs,
          hostChecks: fresh.checks,
          hostPrs: fresh.prs,
        };
      },
      requiredPrs: (entry) => {
        const executor = childExecutor();
        if (!executor.requiredPrs) throw new Error("Applied repository coverage is unavailable");
        return executor.requiredPrs(entry);
      },
      registerPr: async (entry, ref) => {
        if (entry.child?.backend !== "pi-auto")
          throw new Error("Only Pi Auto saved Goals accept host PR registration");
        const parsed = parsePrRef(ref);
        const check = await checkPr(parsed.ref, true, lifetime.signal);
        const headSha = check.head ?? check.headSha ?? check.head_sha;
        if (!headSha)
          throw new Error(`Host forge check did not report the source commit for ${parsed.ref}`);
        const pr = { ...prFromCheck(parsed.ref, check), headSha };
        const executor = childExecutor();
        if (!executor.verifyPublishedPr)
          throw new Error("Wrapper-published PR verification is unavailable");
        await executor.verifyPublishedPr(entry, pr);
        return { pr, check: gateResult(parsed.ref, check) };
      },
      // Lets a restarted parent settle a start that never produced a child (#707).
      verifyLaunchAbsent: (entry) => {
        const executor = childExecutor();
        if (!executor.verifyLaunchAbsent)
          throw new Error("Goal launch absence verification is unavailable");
        return executor.verifyLaunchAbsent(entry);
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
      current();
      delegatedStore.save(state, request ? managementEdits.get(request.requestId) : undefined);
      publishSavedGoalFooter(state.entries);
    },
    delegatedStore.load(),
    {
      initial: delegatedStore.loadIntent(),
      save: (intent) => {
        current();
        delegatedStore.saveIntent(intent);
      },
    },
    () => delegatedStore.load(),
  );
  const launches = new Map<
    string,
    { fingerprint: string; result: ReturnType<typeof delegated.mutate> }
  >();
  async function mutateGoal(request: DelegatedGoalRequest) {
    current();
    // Resuming starts a coordinator, which breaks the landing's PR registration.
    if (
      request.action === "goals.resume" &&
      !(request as { landing?: boolean }).landing &&
      landings.running(request.expectedGoalId!)
    )
      throw new Error("This Goal is publishing its PR. Resume it after the landing finishes.");
    if (["goals.start", "goals.resume"].includes(request.action)) {
      const fingerprint = JSON.stringify(Object.entries(request).sort());
      const previous = launches.get(request.requestId);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw new Error("Goal request ID was reused");
        return previous.result;
      }
      const result = Promise.resolve().then(async () => {
        await delegated.validateLaunch(request);
        const entry = delegated
          .snapshot()
          .entries.find((entry) => entry.id === request.expectedGoalId)!;
        const limits = withResolvedLimits(entry).continuationLimits;
        if (!delegatedStore.authorize(request, ctx.cwd, limits)) {
          await delegated.refresh();
          return delegated.snapshot();
        }
        return delegated.mutate(sessionId, request);
      });
      launches.set(request.requestId, { fingerprint, result });
      return result;
    }
    if (["goals.pause", "goals.clear", "goals.complete"].includes(request.action))
      delegatedStore.cancel(request.expectedGoalId!);
    const result = await delegated.mutate(sessionId, request);
    if (request.action === "goals.clear" || request.action === "goals.complete")
      await removeFinishedClones(request);
    return result;
  }
  /** The latest finished Goal whose own clone was kept, with its request ID. */
  let keptCloneNote: { requestId: string; note: string } | undefined;
  /** A cleared or completed Goal's own clones go, unless they hold unpushed or uncommitted work. */
  async function removeFinishedClones(request: DelegatedGoalRequest) {
    const entry = findDelegatedEntry(request.expectedGoalId);
    if (!entry?.repos?.length || !["cleared", "complete"].includes(entry.status)) return;
    const { removeFinishedGoalClones } = await import("./goal/own-branch.ts");
    const kept = await removeFinishedGoalClones(
      entry.repos,
      [...(entry.hostPrs ?? []), ...(entry.prs ?? [])],
      lifetime.signal,
    ).catch(() => []);
    if (!kept.length) return;
    const note = kept
      .map((path) => `Kept the Goal clone ${path} because it has unpushed or uncommitted work.`)
      .join(" ");
    keptCloneNote = { requestId: request.requestId, note };
    notice = note;
  }
  const lifetime = new AbortController();
  const savedPrOwners = new Map<string, Set<string>>();
  const savedPrRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const savedPrWatchers = new PrWatchers((ref, event) => {
    void processSavedPrEvent(ref, event, 0);
  });
  const SAVED_PR_EVENTS = new Set([
    "review",
    "comment",
    "push",
    "ci-green",
    "ci-failed",
    "merged",
    "closed",
    "error",
  ]);
  function scheduleSavedPrRetry(ref: string, event: PrEvent, attempt: number) {
    if (closed || attempt > 3 || savedPrRetryTimers.has(ref)) return;
    const delays = [1_000, 5_000, 15_000];
    const timer = setTimeout(
      () => {
        savedPrRetryTimers.delete(ref);
        void processSavedPrEvent(ref, event, attempt);
      },
      delays[Math.min(attempt - 1, delays.length - 1)],
    );
    savedPrRetryTimers.set(ref, timer);
  }
  async function processSavedPrEvent(ref: string, event: PrEvent, attempt: number) {
    const eventId =
      event.watchEventId ?? createHash("sha256").update(JSON.stringify(event)).digest("hex");
    const owners = [...(savedPrOwners.get(ref) ?? [])];
    if (!owners.length || !SAVED_PR_EVENTS.has(event.event)) return;
    try {
      const before = delegated.snapshot().entries.filter((entry) => owners.includes(entry.id));
      if (!before.length) return;
      const check = await checkPr(ref, true, lifetime.signal);
      current();
      const existing = before.flatMap((entry) => entry.hostPrs ?? []).find((pr) => pr.ref === ref);
      const pr = prFromCheck(ref, check, existing);
      const gate = gateResult(ref, check);
      const updated = await delegated.recordHostPr(ref, pr, gate);
      current();
      syncSavedPrWatchers();
      for (const entry of updated.entries.filter((candidate) => owners.includes(candidate.id))) {
        if (!entry.child || entry.child.backend !== "pi-auto") continue;
        const worktreeResult =
          event.event === "merged"
            ? await (
                await import("./goal/pr-tool.ts")
              ).completeMergedWorktree(ctx, pr, entry.id, true, current, lifetime.signal)
            : undefined;
        current();
        // A merged landing completes the Goal, and an active coordinator handles other events.
        // Main is woken only when neither happens.
        const completed = event.event === "merged" && (await completeLandedGoal(entry.id));
        if (completed && entry.repos) {
          // The Goal's own clone goes once its work is merged. Anything else keeps it.
          const { removeMergedGoalClones } = await import("./goal/own-branch.ts");
          await removeMergedGoalClones(entry.repos, entry.hostPrs ?? [], lifetime.signal);
          current();
        }
        let delivery = "";
        if (!completed && entry.status === "active" && event.event !== "error") {
          try {
            await deliverPrEventToGoal(entry, ref, event);
          } catch (error) {
            delivery = `Its coordinator could not take the event: ${String(error).slice(0, 300)}`;
          }
        }
        if (!completed && (delivery || entry.status !== "active" || event.event === "error")) {
          const notificationId = savedGoalPrNotificationToolCallId(
            entry.id,
            ref,
            JSON.stringify([eventId, pr.state, pr.ci, pr.headSha ?? null]),
          );
          const parentMessage = truncateServiceTextUtf8(
            [
              `Pi Auto Goal ${entry.id}: PR ${ref} reported ${event.event}; host check ` +
                `${pr.state}, CI ${pr.ci ?? "unknown"}. Review the saved Goal.`,
              delivery || "Its coordinator was not resumed.",
              worktreeResult,
            ]
              .filter(Boolean)
              .join(" "),
            900,
          );
          const { notifyParent } = await import("../shared/quiet-state.ts");
          const notification = notifyParent(sessionId, entry.child.childId, notificationId, {
            message: parentMessage,
            requires_guidance: true,
          });
          if ((notification.details as any)?.accepted !== true)
            throw new Error("Parent wake was not durably accepted");
        }
        pi.events.emit("workflows:saved-goal-pr-event", {
          entryId: entry.id,
          goalId: entry.id,
          ref,
          event: structuredClone(event),
          pr: structuredClone(pr),
          check: structuredClone(gate),
          ...(worktreeResult ? { worktree: worktreeResult } : {}),
        });
      }
      const retry = savedPrRetryTimers.get(ref);
      if (retry) clearTimeout(retry);
      savedPrRetryTimers.delete(ref);
    } catch (error) {
      if (closed) return;
      const reason = error instanceof Error ? error.message : String(error);
      notice = `Saved Goal PR watch retained for retry: ${reason.slice(0, 800)}`;
      try {
        await delegated.recordHostPrFailure(ref, event.event, reason, attempt + 1, eventId);
      } catch (persistError) {
        notice += `; failure receipt could not be persisted: ${String(persistError).slice(0, 300)}`;
      }
      scheduleSavedPrRetry(ref, event, attempt + 1);
    }
  }
  function syncSavedPrWatchers() {
    savedPrOwners.clear();
    const refs = new Set<string>();
    for (const entry of delegated.snapshot().entries) {
      if (
        entry.child?.backend !== "pi-auto" ||
        !["active", "paused", "budget_limited"].includes(entry.status)
      )
        continue;
      for (const ref of openPrRefs(entry.hostPrs)) {
        refs.add(ref);
        const owners = savedPrOwners.get(ref) ?? new Set<string>();
        owners.add(entry.id);
        savedPrOwners.set(ref, owners);
      }
      for (const failure of entry.hostPrFailures ?? [])
        scheduleSavedPrRetry(
          failure.ref,
          { event: failure.event, pr: failure.ref, watchEventId: failure.eventId },
          failure.attempts,
        );
    }
    savedPrWatchers.sync([...refs]);
  }
  let startingReady = false;
  async function startReadyGoals() {
    if (closed || startingReady || operation || toolMutation || externalBusy()) return;
    startingReady = true;
    try {
      for (const queued of delegatedStore.ready()) {
        current();
        if (queued.cwd !== ctx.cwd || executionUnavailableReason()) continue;
        await delegated.refresh();
        const entry = delegated
          .snapshot()
          .entries.find((entry) => entry.id === queued.request.expectedGoalId)!;
        const fence = {
          check() {
            if (
              ctx.cwd !== queued.cwd ||
              JSON.stringify(queued.limits) !==
                JSON.stringify(withResolvedLimits(entry).continuationLimits)
            )
              throw new Error("Goal launch context or limits changed. Start it again.");
          },
        };
        toolMutation = fence;
        try {
          fence.check();
          await delegated.mutate(sessionId, queued.request);
        } catch (error) {
          delegatedStore.cancel(entry.id);
          if (!closed) notice = error instanceof Error ? error.message : String(error);
        } finally {
          if (toolMutation === fence) toolMutation = undefined;
        }
      }
    } catch (error) {
      if (!closed) notice = error instanceof Error ? error.message : String(error);
    } finally {
      startingReady = false;
    }
  }
  const readyTimer = setInterval(() => {
    void startReadyGoals();
  }, 5000);
  readyTimer.unref();
  const landings = createLandingGate();
  publicationHooks.set(sessionId, publicationReady);
  function publicationReady(update: PublicationReady) {
    if (closed || update.ownerSessionId !== sessionId) return;
    const entry = findDelegatedEntry(update.entryId);
    if (
      !entry ||
      entry.status !== "active" ||
      entry.child?.backend !== "pi-auto" ||
      entry.child.childId !== update.childId
    )
      return;
    // Background landing. Main's tool calls and chat never wait for its approvals.
    landings.start(entry.id, () => landPiAutoGoalEntry(entry.id));
  }
  async function freshSavedEntry(goalId: string) {
    await delegated.refresh();
    current();
    const entry = findDelegatedEntry(goalId);
    if (!entry) throw new Error("the saved Goal was not found");
    return entry;
  }
  /** The same AgentSH Draft action that the subagent tool runs for mode=draft. */
  async function runDraftAction(draftId: string, action: "review" | "apply" | "publish") {
    const adapter = (globalThis as any).__AGENTSH_PI__?.subagentAdapter;
    if (!adapter?.execute) throw new Error("AgentSH Draft actions are unavailable");
    const result = await adapter.execute(
      `pi-auto-landing-${randomUUID()}`,
      { mode: "draft", draft_id: draftId, action },
      lifetime.signal,
      undefined,
      ctx,
    );
    const text = (Array.isArray(result?.content) ? result.content : [])
      .filter((part: any) => part?.type === "text" && typeof part.text === "string")
      .map((part: any) => part.text)
      .join("\n");
    if (adapter.detailsFailed(result?.details)) throw new Error(text || `Draft ${action} failed`);
    return text;
  }
  function notifyMain(line: string) {
    try {
      pi.sendMessage(
        { customType: "goal-landing", content: line, display: true },
        { deliverAs: "followUp", triggerTurn: false },
      );
    } catch (error) {
      notice = `Goal landing message failed: ${String(error).slice(0, 300)}`;
    }
  }
  /** Completes a landed Goal once every registered PR merged with green CI. Never merges. */
  async function completeLandedGoal(goalId: string): Promise<boolean> {
    const entry = findDelegatedEntry(goalId);
    const prs = entry?.hostPrs ?? [];
    if (
      !entry ||
      entry.child?.backend !== "pi-auto" ||
      !["active", "paused"].includes(entry.status) ||
      !prs.length ||
      !prs.every((pr) => pr.state === "merged" && pr.ci === "green")
    )
      return false;
    try {
      const fresh = await freshSavedEntry(goalId);
      await mutateGoal({
        action: "goals.complete",
        requestId: randomUUID(),
        expectedGoalId: fresh.id,
        expectedEntryRevision: fresh.revision,
        summary: "The landed PRs merged with green CI and the Draft VM was cleaned up.",
        landing: true,
      } as DelegatedGoalRequest);
      notifyMain(`Goal done: ${prs.map((pr) => pr.url).join(", ")} merged.`);
      return true;
    } catch (error) {
      notice = `Saved Goal ${goalId} is not complete yet. ${String(error).slice(0, 300)}`;
      return false;
    }
  }
  /** An active Pi Auto Goal with no live coordinator gets a fresh one for this PR event. */
  async function deliverPrEventToGoal(entry: SavedEntry, ref: string, event: PrEvent) {
    const executor = childExecutor();
    try {
      await executor.prEvent?.(entry, ref, event);
    } catch (error) {
      if ((error as { code?: unknown } | undefined)?.code !== "no_live_goal_child") throw error;
      const fresh = await freshSavedEntry(entry.id);
      await mutateGoal({
        action: "goals.resume",
        requestId: randomUUID(),
        expectedGoalId: fresh.id,
        expectedEntryRevision: fresh.revision,
        landing: true,
      } as DelegatedGoalRequest);
      await executor.prEvent?.(findDelegatedEntry(entry.id)!, ref, event);
    }
  }
  async function landPiAutoGoalEntry(goalId: string): Promise<void> {
    const landing: PiAutoLandingDeps = {
      // Stops the coordinator and keeps the Goal active. Main's Pause control never sets this.
      seal: async () => {
        const entry = await freshSavedEntry(goalId);
        await mutateGoal({
          action: "goals.pause",
          requestId: randomUUID(),
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
          landing: true,
        } as DelegatedGoalRequest);
        const sealed = await freshSavedEntry(goalId);
        const view = await childExecutor().piAutoGoalView?.(sealed);
        if (!view?.draftId) throw new Error("the Draft ID is unavailable");
        return view.draftId;
      },
      review: async (draftId) => {
        await runDraftAction(draftId, "review");
      },
      apply: async (draftId) => {
        await runDraftAction(draftId, "apply");
      },
      publish: (draftId) => runDraftAction(draftId, "publish"),
      registerPr: async (url) => {
        const entry = await freshSavedEntry(goalId);
        const ref = parsePrRef(url).ref;
        const known = (entry.hostPrs ?? []).some((pr) => pr.ref === ref);
        await mutateGoal({
          action: "goals.pr",
          requestId: randomUUID(),
          expectedGoalId: entry.id,
          expectedEntryRevision: entry.revision,
          pr: url,
          landing: true,
        } as DelegatedGoalRequest);
        // Watch the new PR now, so its merge completes the Goal without a status call.
        syncSavedPrWatchers();
        return !known;
      },
      notify: notifyMain,
      objective: findDelegatedEntry(goalId)?.text,
    };
    await landPiAutoGoal(landing);
  }
  let worktreeCache:
    | {
        rows: any[];
        error: string | null;
        at: number;
        repositoryCount?: number;
        container?: boolean;
      }
    | undefined;
  let reading: Promise<void> | undefined;
  let scheduled: ReturnType<typeof setImmediate> | undefined;
  let inventoryController: AbortController | undefined;
  let inventoryGeneration = 0;
  let completionInventory: { records: OwnedWorktree[]; error: string | null } | undefined;
  let repositoryCache:
    | {
        cwd: string;
        at: number;
        value: Awaited<ReturnType<typeof workspaceRepositories>>;
      }
    | undefined;
  async function filesystemIdentity(path: string) {
    const item = await stat(path);
    return { dev: String(item.dev), ino: String(item.ino), birthtimeMs: String(item.birthtimeMs) };
  }
  async function repositories(signal = lifetime.signal) {
    const cwd = ctx.cwd;
    if (repositoryCache?.cwd === cwd && Date.now() - repositoryCache.at < 30_000)
      return repositoryCache.value;
    const value = await withinDiscoveryBudget(signal, () => workspaceRepositories(pi, cwd, signal));
    current();
    if (cwd !== ctx.cwd) throw new Error("Workspace changed during repository discovery");
    repositoryCache = { cwd, at: Date.now(), value };
    return value;
  }
  let completionLeaf: string | null | undefined;
  let completedGoalsKey: string | undefined;
  let completedGoalsCache: ReturnType<typeof readGoalHistory> = [];
  let lastCompletion: {
    id: string;
    text: string;
    summary: string | null;
  } | null = null;
  function completion() {
    const leaf = ctx.sessionManager.getLeafId();
    if (leaf === completionLeaf) return lastCompletion;
    completionLeaf = leaf;
    lastCompletion = null;
    const entries = goalSessionBranch(ctx.sessionManager);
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
    const key = `${ctx.sessionManager.getLeafId() ?? ""}/${activeGoalId ?? ""}`;
    if (key === completedGoalsKey) return completedGoalsCache;
    completedGoalsKey = key;
    completedGoalsCache = readGoalHistory(ctx);
    return completedGoalsCache;
  }
  function current(op?: Operation) {
    if (
      closed ||
      ctx.sessionManager.getSessionId() !== sessionId ||
      (op && (operation !== op || op.controller.signal.aborted))
    )
      throw new Error("Workflow session changed or operation cancelled");
    toolMutation?.check();
  }
  let delegatedRefresh: Promise<void> | undefined;
  function refreshDelegatedGoalsInBackground() {
    if (closed || delegatedRefresh) return;
    const refresh = (async () => {
      try {
        current();
        await delegated.refresh();
        current();
        publishSavedGoalFooter(delegated.snapshot().entries);
      } catch {
        // Presentation reads keep the durable cache when child observation fails.
      }
    })().finally(() => {
      if (delegatedRefresh === refresh) delegatedRefresh = undefined;
    });
    delegatedRefresh = refresh;
  }
  function cancel() {
    const op = operation;
    if (
      !closed &&
      op?.action.startsWith("goal.") &&
      runtime.activeGoal?.status === "active" &&
      (runtime.activeGoal.id !== op.expectedGoalId ||
        (op.wasWaiting && !runtime.activeGoal.waiting))
    )
      commands.pauseGoal(ctx);
    op?.controller.abort();
    op?.reject?.(new Error("Operation cancelled"));
    if (op) {
      op.dialog = undefined;
      op.reply = undefined;
      op.reject = undefined;
    }
  }
  async function worktreeRepository(path: string, signal: AbortSignal) {
    const mine = await ownedWorktrees(sessionId);
    const tracked = await allSessionCreatedRecords();
    const owned = mine.find((record) => pathsEqual(record.path, path));
    const trackedHere = tracked.some(
      (record) => record.ownerSessionId === sessionId && pathsEqual(record.path, path),
    );
    if (trackedHere && !owned) {
      const found = await locateTrackedWorktree(path, tracked, signal);
      if (found) return found;
    }
    if (owned) return owned.commonDir;
    const roots = new Set(mine.map((record) => record.commonDir));
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const discovered = await workspaceRepositories(pi, ctx.cwd, lookup);
    current();
    for (const root of discovered.roots) roots.add(root);
    for (const root of roots) {
      try {
        if ((await listWorktrees(pi, root, lookup)).some((record) => pathsEqual(record.path, path)))
          return root;
      } catch {
        lookup.throwIfAborted();
      }
    }
    throw new Error("Worktree is no longer available in this session's repositories");
  }
  function sessionCreatedRecords() {
    const entries = ctx.sessionManager.getEntries?.() ?? ctx.sessionManager.getBranch?.() ?? [];
    return (entries as any[]).flatMap((entry) => {
      const created = entry?.type === "custom" && entry.customType === "workflow-worktree-created";
      const data = created ? entry.data : undefined;
      const ours = data?.version === 1 && data.ownerSessionId === sessionId;
      const valid =
        ours &&
        [data.path, data.commonDir, data.gitDir].every(
          (value: unknown) => typeof value === "string",
        ) &&
        validPhysicalIdentity(data.identity);
      return valid ? [data] : [];
    });
  }
  function validPhysicalIdentity(value: any) {
    return (
      value &&
      typeof value.dev === "string" &&
      typeof value.ino === "string" &&
      typeof value.birthtimeMs === "string"
    );
  }
  function samePhysicalIdentity(actual: any, expected: any) {
    return (
      validPhysicalIdentity(expected) &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.birthtimeMs === expected.birthtimeMs
    );
  }
  async function allSessionCreatedRecords(signal?: AbortSignal) {
    const manual = sessionCreatedRecords();
    const owned = (await ownedWorktrees(sessionId, signal)).filter(
      (record) =>
        record.ownerSessionId === sessionId && validPhysicalIdentity(record.physicalIdentity),
    );
    const recorded = owned.map((record) => ({
      ownerSessionId: record.ownerSessionId,
      path: record.path,
      commonDir: record.commonDir,
      identity: record.physicalIdentity,
    }));
    return [...manual, ...recorded];
  }
  /** Absolute common and per-worktree Git directories of a checkout. */
  async function gitDirectories(path: string, signal: AbortSignal) {
    const [commonDir, gitDir] = await Promise.all([
      runGit(pi, ["rev-parse", "--path-format=absolute", "--git-common-dir"], path, signal),
      runGit(pi, ["rev-parse", "--path-format=absolute", "--git-dir"], path, signal),
    ]);
    return { commonDir: commonDir.stdout.trim(), gitDir: gitDir.stdout.trim() };
  }
  async function locateTrackedWorktree(path: string, tracked: any[], signal: AbortSignal) {
    for (const item of tracked) {
      try {
        const records = await listWorktrees(pi, item.commonDir, signal);
        const record = records.find((row) => pathsEqual(row.path, path));
        if (record) return item.commonDir;
      } catch {}
    }
    return undefined;
  }
  function scheduleWorktrees() {
    if (closed || scheduled || reading || worktreeCacheFresh()) return;
    // Serve the foreground reply before any cold filesystem/Git work starts.
    scheduled = setImmediate(() => {
      scheduled = undefined;
      if (!closed) void refreshWorktrees();
    });
    scheduled.unref();
  }
  let ancestryCache: { at: number; key: string; value: JobAncestry | undefined } | undefined;
  // Same session and same state directories: reuse the last result for a while.
  function cachedAncestry(): JobAncestry | undefined {
    const root = ancestryStateRoot(process.env, homedir());
    const key = JSON.stringify([
      sessionId,
      ...["groups", "headless-groups", "workers"].map((name) => {
        try {
          return statSync(join(root, name)).mtimeMs;
        } catch {
          return null;
        }
      }),
    ]);
    if (
      ancestryCache &&
      ancestryCache.key === key &&
      Date.now() - ancestryCache.at < ANCESTRY_CACHE_MS
    )
      return ancestryCache.value;
    let value: JobAncestry | undefined;
    try {
      value = readJobAncestry(root, sessionId);
    } catch {}
    ancestryCache = { at: Date.now(), key, value };
    return value;
  }
  function worktreeCacheFresh() {
    return worktreeCache && Date.now() - worktreeCache.at < WORKTREE_CACHE_MS;
  }
  async function refreshWorktrees() {
    if (reading) return reading;
    if (closed || worktreeCacheFresh()) return;
    const cwd = ctx.cwd,
      generation = inventoryGeneration;
    const controller = new AbortController();
    inventoryController = controller;
    const baseSignal = AbortSignal.any([lifetime.signal, controller.signal]);
    // Reading Pi's state first: only the safety deadline applies. The discovery
    // budget starts once the repository search begins.
    let inventorySignal = AbortSignal.any([
      baseSignal,
      AbortSignal.timeout(WORKTREE_STATE_READ_MS),
    ]);
    const valid = () => !closed && generation === inventoryGeneration && ctx.cwd === cwd;
    const read = <T>(fn: () => Promise<T>) => withinDiscoveryBudget(inventorySignal, fn);
    const rows: any[] = [];
    const mergePartialRows = () => {
      const merged = new Map(
        (worktreeCache?.rows ?? []).map((row) => [pathIdentity(row.path), row]),
      );
      for (const row of rows) merged.set(pathIdentity(row.path), row);
      return [...merged.values()].slice(0, 100);
    };
    const timedOut = () => {
      if (!valid()) return;
      const message = WORKTREE_TIMEOUT_MESSAGE;
      completionInventory = { records: completionInventory?.records ?? [], error: message };
      worktreeCache = { at: Date.now(), rows: mergePartialRows(), error: message };
    };
    inventorySignal.addEventListener("abort", timedOut, { once: true });
    reading = (async () => {
      try {
        const ownership = await read(() => ownedWorktrees(undefined, inventorySignal));
        if (valid() && !inventorySignal.aborted) {
          const records = ownership.filter((record) => record.ownerSessionId === sessionId);
          completionInventory = { records, error: null };
        }
        const mine = ownership.filter((record) => record.ownerSessionId === sessionId);
        const ancestry = cachedAncestry();
        const provenance = worktreeGoalProvenance(
          sessionId,
          delegated.snapshot().entries,
          ancestry,
        );
        const presentationOwned = ownership.filter(
          (record) => provenance(record).goalScopeSessionId === sessionId,
        );
        const createdRecords = await read(() => allSessionCreatedRecords(inventorySignal));
        // Discovery only: descendant records do not enter completion/removal ownership.
        const roots = new Set([...mine, ...presentationOwned].map((record) => record.commonDir));
        for (const item of createdRecords) roots.add(item.commonDir);
        inventorySignal.removeEventListener("abort", timedOut);
        inventorySignal = AbortSignal.any([baseSignal, AbortSignal.timeout(WORKTREE_DISCOVERY_MS)]);
        inventorySignal.addEventListener("abort", timedOut, { once: true });
        const discovered = await read(() => repositories(inventorySignal));
        const active = discovered.active;
        for (const root of discovered.roots) roots.add(root);
        const warnings = [...discovered.warnings];
        if (!ancestry || ancestry.unavailable) {
          warnings.push(
            "Some Goal worktree ancestry is unavailable. Only verified associations are shown.",
          );
        }
        if (discovered.limited || roots.size > 64)
          warnings.push(
            "Repository discovery is limited to two directory levels and 64 repository roots. " +
              "Open a repository directly to inspect more.",
          );
        const repositoryPaths = new Set<string>();
        const service = harnessReadOnlyRegistry()?.subagents;
        const workers =
          service?.sessionId === sessionId
            ? await service.list({ sessionId, limit: 50 }).catch(() => undefined)
            : undefined;
        const sessionCreated = new Map<string, any[]>();
        for (const record of createdRecords) {
          const key = pathIdentity(record.path);
          sessionCreated.set(key, [...(sessionCreated.get(key) ?? []), record]);
        }
        for (const root of [...roots].slice(0, 64)) {
          if (!valid()) return;
          if (inventorySignal.aborted) {
            lifetime.signal.throwIfAborted();
            warnings.push(WORKTREE_TIMEOUT_MESSAGE);
            break;
          }
          current();
          if (rows.length >= 100) break;
          let records;
          try {
            await yieldDiscovery(inventorySignal);
            records = await read(() => listWorktrees(pi, root, inventorySignal));
          } catch {
            lifetime.signal.throwIfAborted();
            warnings.push(`Cannot list worktrees for ${root}`);
            continue;
          }
          const repositoryPath = records.find((record) => record.isMain)?.path ?? root;
          repositoryPaths.add(repositoryPath);
          const relativeName = relative(ctx.cwd, repositoryPath);
          const repositoryLabel = stripTerminalControls(
            !relativeName || relativeName === ".." || relativeName.startsWith(`..${sep}`)
              ? basename(repositoryPath)
              : relativeName,
          );
          for (const record of records) {
            if (rows.length >= 100 || inventorySignal.aborted) break;
            await yieldDiscovery(inventorySignal);
            if (rows.some((row) => pathsEqual(row.path, record.path))) continue;
            const owned = ownership.find(
              (row) => pathsEqual(row.path, record.path) && row.branch === record.branch,
            );
            if (record.bare || (active && record.isMain && !owned)) continue;
            let changedFiles: number | null = null;
            try {
              const fields = (
                await worktreeGit(
                  [
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--ignore-submodules=none",
                  ],
                  record.path,
                  inventorySignal,
                )
              ).split("\0");
              changedFiles = 0;
              for (let i = 0; i < fields.length; i++)
                if (fields[i]) {
                  changedFiles++;
                  if (/^[RC]|^.[RC]/.test(fields[i])) i++;
                }
            } catch {}
            let createdInSession = false;
            const candidates = sessionCreated.get(pathIdentity(record.path));
            if (candidates?.length) {
              try {
                const dirs = await gitDirectories(record.path, inventorySignal);
                const identity = await filesystemIdentity(dirs.gitDir);
                createdInSession = candidates.some(
                  (created) =>
                    created.ownerSessionId === sessionId &&
                    pathIdentity(dirs.commonDir) === pathIdentity(created.commonDir) &&
                    (!created.gitDir ||
                      pathIdentity(dirs.gitDir) === pathIdentity(created.gitDir)) &&
                    samePhysicalIdentity(identity, created.identity),
                );
              } catch {}
            }
            // Path/branch matches preserve legacy fields, but are not proof of ownership.
            let recordedOwner;
            if (owned && validPhysicalIdentity(owned.physicalIdentity)) {
              // shared/subagent-worktrees-metadata.test.mjs runs this block on its own
              // as plain JavaScript: no local helpers and no type annotations.
              try {
                const commonDirArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
                const gitDirArgs = ["rev-parse", "--path-format=absolute", "--git-dir"];
                const [commonDir, gitDir] = await Promise.all([
                  runGit(pi, commonDirArgs, record.path, inventorySignal),
                  runGit(pi, gitDirArgs, record.path, inventorySignal),
                ]);
                const sameRepository =
                  pathIdentity(commonDir.stdout.trim()) === pathIdentity(owned.commonDir);
                const gitDirIdentity = await filesystemIdentity(gitDir.stdout.trim());
                if (sameRepository && samePhysicalIdentity(gitDirIdentity, owned.physicalIdentity))
                  recordedOwner = recordedWorktreeOwner(owned);
              } catch {}
            }
            const worker =
              owned?.ownerSessionId === sessionId && workers?.state === "available"
                ? workers.items.find((row) => row.childId === owned.childId)
                : undefined;
            rows.push({
              repositoryPath,
              repositoryLabel,
              path: record.path,
              createdInSession,
              branch: record.branch ?? null,
              head: record.head ?? null,
              main: record.isMain,
              current: !!active && pathsEqual(record.path, active),
              locked: record.lockedReason !== undefined,
              stale: record.prunableReason !== undefined,
              detached: record.detached,
              changedFiles,
              ...(recordedOwner ? { recordedOwner, ...provenance(recordedOwner) } : {}),
              ownerTaskId: owned?.taskId,
              ownerTitle: owned?.title,
              workerStatus: worker?.status,
              inUse: !!owned && !owned.released,
              includedChanges: owned?.state === "ready" && owned.includedChanges,
              setupError:
                owned?.state === "failed" ? (owned.error ?? "Worker launch failed") : undefined,
            });
          }
        }
        current();
        if (
          inventorySignal.aborted &&
          !warnings.some((warning) => warning === WORKTREE_TIMEOUT_MESSAGE)
        )
          warnings.push(WORKTREE_TIMEOUT_MESSAGE);
        if (rows.length >= 100)
          warnings.push(
            "Showing the first 100 worktrees. Open a repository directly to inspect more.",
          );
        rows.sort(
          (a, b) =>
            a.repositoryPath.localeCompare(b.repositoryPath) ||
            Number(b.main) - Number(a.main) ||
            a.path.localeCompare(b.path),
        );
        if (!valid() || inventorySignal.aborted) return;
        worktreeCache = {
          at: Date.now(),
          error: warnings.length ? stripTerminalControls(warnings.join("\n")).slice(0, 2000) : null,
          rows: rows.slice(0, 100),
          repositoryCount: repositoryPaths.size,
          container: !active,
        };
      } catch (error) {
        if (inventorySignal.aborted) timedOut();
        else if (valid()) {
          const reason = error instanceof Error ? error.message : "Git unavailable";
          const message = stripTerminalControls(reason).slice(0, 2000);
          completionInventory = { records: completionInventory?.records ?? [], error: message };
          const partialRows = rows.length ? rows : (worktreeCache?.rows ?? []);
          worktreeCache = { at: Date.now(), rows: partialRows, error: message };
        }
      }
    })().finally(() => {
      inventorySignal.removeEventListener("abort", timedOut);
      reading = undefined;
      if (inventoryController === controller) inventoryController = undefined;
    });
    return reading;
  }
  function worktreeCompletionView(record: OwnedWorktree) {
    if (!record.completion) return [];
    const retained = record.retain === true || record.state === "failed" || !!record.error;
    return [{ ...record.completion, path: record.path, branch: record.branch, retained }];
  }
  function goalReviewAvailable(): boolean {
    try {
      return typeof childExecutor().reviewRoot === "function";
    } catch {
      return false;
    }
  }
  async function snapshot() {
    current();
    refreshDelegatedGoalsInBackground();
    scheduleWorktrees();
    // Presentation cache only: destructive actions retain their fresh checks.
    const completionRecords = completionInventory?.records ?? [];
    const worktreeCompletionError = completionInventory?.error ?? null;
    current();
    const goal = runtime.activeGoal,
      terminal = runtime.snapshotSettingsApplicationState().terminalDetails;
    const catalog = delegated.snapshot();
    return {
      protocol: 1,
      capabilities: {
        goalPlanning: true,
        goalReview: goalReviewAvailable(),
        goalLimitEditing: true,
        ownedWorktreeCompletion: true,
        createPausedGoal: false,
        delegatedGoals: true,
        delegatedGoalExecution: executionUnavailableReason() === null,
      },
      delegatedGoals: bridgeGoals(catalog),
      sessionId,
      serviceEpoch,
      cwd: ctx.cwd,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      busy: !!operation || !!toolMutation || startingReady || externalBusy(),
      idle: ctx.isIdle() && !ctx.hasPendingMessages(),
      notice: notice ?? delegated.blockedReason() ?? executionUnavailableReason(),
      operationId: operation?.id ?? null,
      operationAction: operation?.action ?? null,
      protectedPaths: operation?.protectedPaths ?? [],
      dialog: operation?.dialog ?? null,
      worktreeRemovalPreview:
        operation?.dialog?.kind === "confirm" ? (operation.worktreeRemovalPreview ?? null) : null,
      worktreeCompletions: completionRecords.flatMap(worktreeCompletionView),
      worktreeCompletionError,
      worktrees: worktreeCache?.rows ?? [],
      worktreeError: worktreeCache?.error ?? null,
      // Cached inventories remain usable during silent background refreshes.
      worktreeLoading: !worktreeCache,
      worktreeRepositoryCount: worktreeCache?.repositoryCount ?? 0,
      worktreeContainer: worktreeCache?.container ?? false,
      goal: goal
        ? {
            id: goal.id,
            activationId: goal.activationId ?? goal.id,
            revision: goal.revision,
            policyRevision: runtime.policyRevision,
            continuationLimits: goal.continuationLimits,
            effectiveLimits: runtime.continuationLimits,
            text: goal.text,
            status: goal.status,
            tasks: readGoalTasks(ctx, goal),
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
  }
  function ask(
    op: Operation,
    kind: Dialog["kind"],
    title: string,
    message = "",
    options: string[] = [],
  ) {
    current(op);
    if (title.length + message.length + options.join("").length > 48_000 || options.length > 200)
      throw new Error("Preview too large for remote confirmation. Use the terminal");
    return new Promise<unknown>((resolve, reject) => {
      op.dialog = {
        id: randomUUID(),
        operationId: op.id,
        kind,
        title,
        message,
        options,
      };
      op.reply = resolve;
      op.reject = reject;
    }).then((value) => {
      current(op);
      if (op.policyCheck && !op.policyCheck())
        throw new Error("The model, thinking, tools or limits changed. Review the goal again.");
      return value;
    });
  }
  function context(op: Operation): ExtensionCommandContext {
    // These Git-only flows use cwd, signal and public UI methods. Session switching is
    // deliberately disabled here; native Paseo opens a separate workspace instead.
    const ui = {
      ...ctx.ui,
      input: async (title: string, placeholder?: string) => {
        const value = await ask(op, "input", title, placeholder);
        return value === null ? undefined : String(value);
      },
      select: async (title: string, options: string[]) => {
        const value = await ask(op, "select", title, "", options);
        return value === null ? undefined : String(value);
      },
      confirm: async (title: string, message: string) =>
        (await ask(op, "confirm", title, message)) === true,
      notify: (message: string) => {
        if (!closed && operation === op) notice = stripTerminalControls(message).slice(0, 6000);
      },
      setStatus: ctx.ui.setStatus.bind(ctx.ui),
    };
    return new Proxy(ctx, {
      get(target, key) {
        if (key === "ui") return ui;
        if (key === "cwd") return op.worktreeCwd ?? target.cwd;
        if (key === "signal") return op.controller.signal;
        if (key === "hasUI") return true;
        if (key === "mode") return "rpc";
        return Reflect.get(target, key, target);
      },
    }) as unknown as ExtensionCommandContext;
  }
  type CommandContext = ReturnType<typeof context>;
  /** Dedicated-goal actions. Start and Resume ask the user to confirm first. */
  async function runDelegatedGoalAction(op: Operation, r: any, commandCtx: CommandContext) {
    const entry = delegated.snapshot().entries.find((e) => e.id === r.expectedGoalId);
    if (r.action === "goals.pause") {
      if (entry && delegatedStore.details()[entry.id]?.startState.state === "queued") {
        await mutateGoal(r);
        return;
      }
      childExecutor();
    }
    if (["goals.start", "goals.resume"].includes(r.action)) {
      const piAuto = entry?.child
        ? entry.child.backend === "pi-auto"
        : goalDefaultsToPiAuto(runtime.settings.experimental);
      if (piAuto) piAutoWorkerExecutable(entry);
      const unavailable = executionUnavailableReason(entry);
      if (unavailable) throw new Error(unavailable);
      if (!entry || entry.revision !== r.expectedEntryRevision) throw new Error("Goal changed");
      const workspace = ctx.cwd;
      const resolvedLimits = () =>
        resolveGoalLimits(entry.continuationLimits, runtime.settings.continuationLimits);
      const limits = resolvedLimits();
      const approvedLimits = JSON.stringify(limits);
      op.policyCheck = () =>
        ctx.cwd === workspace && JSON.stringify(resolvedLimits()) === approvedLimits;
      const title =
        r.action === "goals.start" ? "Start dedicated Goal child?" : "Resume dedicated Goal child?";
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
        : goalDefaultsToPiAuto(runtime.settings.experimental);
      if (piAuto) {
        piAutoWorkerExecutable(entry);
        let repos = entry?.repos;
        if (!repos && r.action === "goals.start") {
          const root = await defaultSavedGoalRepository(ctx.cwd, op.controller.signal);
          if (!root)
            throw new Error("This owner cwd is a repository container; explicitly select repos");
          repos = [root];
        }
        if (!repos) throw new Error("This Pi Auto Goal has no recorded repositories");
        goalRequest = { ...r, repos };
      }
    }
    await mutateGoal(goalRequest);
    syncSavedPrWatchers();
  }
  async function runWorktreeCompletion(op: Operation, r: any, commandCtx: CommandContext) {
    current(op);
    const idle = () =>
      ctx.isIdle() && !ctx.hasPendingMessages() && runtime.activeGoal?.status !== "active";
    if (!idle()) throw new Error("Wait until Pi is idle before worktree completion/cleanup");
    op.policyCheck = () => ctx.sessionManager.getSessionId() === sessionId && idle();
    const { completionFlow } = await import("./worktree/completion.ts");
    const mode = r.action === "worktree.complete" ? "complete" : "cleanup";
    await completionFlow(commandCtx, mode, r.taskId, r.reason, () => {
      current(op);
      if (!op.policyCheck?.()) {
        throw new Error("Worktree completion/cleanup context became active or changed");
      }
    });
  }
  /** Confirmation text for the read-only legacy parent goal flow. */
  function legacyGoalLaunchMessage(r: any) {
    const objective = r.objective ?? runtime.activeGoal?.text ?? "";
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "the current Pi model";
    const automatic = runtime.settings.continuationLimits.automaticTurns ?? "unlimited";
    const budget = r.tokenBudget ?? runtime.activeGoal?.tokenBudget ?? "unlimited";
    return (
      `${objective}\n\nWorkspace: ${ctx.cwd}\n` +
      `Uses ${model} with ${ctx.thinkingLevel ?? "current"} thinking and its active tools. ` +
      "It may edit this workspace and make paid model calls. " +
      `Automatic limit: ${automatic} responses. ` +
      `Token budget: ${budget}. The final request can exceed it.`
    );
  }
  async function run(op: Operation, r: any) {
    const commandCtx = context(op);
    const gitPi = new Proxy(pi, {
      get(target, key) {
        if (key === "exec")
          return async (command: string, args: string[], options: any) => {
            current(op);
            if (command === "git" && args[0] === "worktree" && args[1] === "remove") {
              const path = args[2];
              const inside = relative(pathIdentity(path), pathIdentity(ctx.cwd));
              if (
                !inside ||
                (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside))
              )
                throw new Error("Cannot remove the current working directory");
              if (
                op.action !== "worktree.remove" &&
                (await ownedWorktrees()).some(
                  (record) => pathsEqual(record.path, path) && !record.released,
                )
              )
                throw new Error(
                  "Worktree still has an attached worker. Reap the worker before removal",
                );
              current(op);
            }
            if (
              command === "git" &&
              args[0] === "worktree" &&
              ["add", "remove", "prune"].includes(args[1]) &&
              !args.includes("--dry-run") &&
              (!ctx.isIdle() || ctx.hasPendingMessages() || runtime.activeGoal?.status === "active")
            )
              throw new Error("Pi or Goal became active. Worktree mutation refused");
            return target.exec(command, args, options);
          };
        return Reflect.get(target, key, target);
      },
    });
    try {
      current(op);
      if (r.action.startsWith("goals.")) {
        await runDelegatedGoalAction(op, r, commandCtx);
      } else if (["worktree.complete", "worktree.cleanup"].includes(r.action)) {
        await runWorktreeCompletion(op, r, commandCtx);
      } else if (r.action.startsWith("worktree.")) {
        if (!ctx.isIdle() || ctx.hasPendingMessages() || runtime.activeGoal?.status === "active")
          throw new Error("Pause Goal and wait until Pi is idle before changing worktrees");
        if (typeof r.path === "string")
          op.worktreeCwd = await worktreeRepository(r.path, op.controller.signal);
        if (
          !op.worktreeCwd &&
          !(await workspaceRepositories(pi, ctx.cwd, op.controller.signal)).active
        )
          throw new Error("Select a repository checkout before changing its worktrees.");
        const repository = op.worktreeCwd ?? ctx.cwd;
        const records = await listWorktrees(pi, repository, op.controller.signal);
        if (r.path && !records.some((record) => pathsEqual(record.path, r.path)))
          throw new Error("Worktree is no longer registered");
        current(op);
        const path =
          r.action === "worktree.remove"
            ? await currentWorktreePath(pi, ctx.cwd, op.controller.signal).catch(() => ctx.cwd)
            : await currentWorktreePath(pi, repository, op.controller.signal);
        current(op);
        if (r.action === "worktree.add")
          await addFlow(gitPi, commandCtx, records, settings.get().effectiveRoot, false);
        else if (r.action === "worktree.remove")
          await removeFlow(
            gitPi,
            commandCtx,
            records,
            path,
            op.controller.signal,
            (path) => {
              current(op);
              op.protectedPaths = [path];
            },
            r.path,
            {
              onPreview: (preview) => {
                current(op);
                op.worktreeRemovalPreview = preview;
                op.confirmedLoss = undefined;
              },
              confirmedLoss: () => op.confirmedLoss,
            },
          );
        else if (r.action === "worktree.prune") await pruneFlow(gitPi, commandCtx, records);
      } else {
        const expected = r.expectedGoalId;
        const checkGoal = () => {
          current(op);
          if ((runtime.activeGoal?.id ?? null) !== expected)
            throw new Error("Goal changed. Refresh before acting");
        };
        checkGoal();
        if (["goal.start", "goal.edit", "goal.resume"].includes(r.action)) {
          if (
            !ctx.model ||
            ctx.model.provider === "unknown" ||
            !ctx.modelRegistry.find(ctx.model.provider, ctx.model.id)
          )
            throw new Error("Select a configured Pi model before starting Goal");
          // Only Start waits for idle. Resume and Edit work while Pi is busy:
          // the goal prompt is queued and runs after the current turn.
          const needsIdle = r.action === "goal.start";
          if (needsIdle && (!ctx.isIdle() || ctx.hasPendingMessages()))
            throw new Error("Wait until Pi is idle before starting Goal");
          const policy = () =>
            JSON.stringify([
              ctx.cwd,
              ctx.model?.provider,
              ctx.model?.id,
              ctx.thinkingLevel,
              pi.getActiveTools?.() ?? [],
              runtime.settings.continuationLimits,
            ]);
          const approvedPolicy = policy();
          op.policyCheck = () => policy() === approvedPolicy;
          if (
            !(await commandCtx.ui.confirm(
              r.action === "goal.resume"
                ? "Resume Goal?"
                : r.action === "goal.edit"
                  ? "Update Goal?"
                  : "Start Goal?",
              legacyGoalLaunchMessage(r),
            ))
          )
            return;
          checkGoal();
          if (policy() !== approvedPolicy)
            throw new Error("The model, thinking, tools or limits changed. Review the goal again.");
          if (needsIdle && (!ctx.isIdle() || ctx.hasPendingMessages()))
            throw new Error("Pi became busy. Review again when idle");
        }
        if (r.action === "goal.start")
          await commands.startGoal(
            r.objective,
            r.tokenBudget,
            commandCtx,
            undefined,
            undefined,
            () => !closed && operation === op && !op.controller.signal.aborted,
          );
        else if (r.action === "goal.edit")
          await commands.editGoal(r.objective, r.tokenBudget, commandCtx);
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
            completeVerifiedGoal(runtime, ctx, runtime.activeGoal!, r.summary.trim(), true);
            runtime.ensureInactiveGoalContextContract(ctx);
            runtime.markGoalSeen();
          }
        } else if (r.action === "goal.clear") {
          if (
            await commandCtx.ui.confirm(
              "Clear Goal?",
              "Clear this goal and its pending continuation?",
            )
          ) {
            checkGoal();
            commands.clearGoal(commandCtx);
          }
        }
      }
    } catch (error) {
      if (!closed && !op.controller.signal.aborted)
        notice = stripTerminalControls(
          error instanceof Error ? error.message : "Workflow failed",
        ).slice(0, 6000);
    } finally {
      if (operation === op) operation = undefined;
      worktreeCache = undefined;
    }
  }
  function findDelegatedEntry(id: unknown) {
    return delegated.snapshot().entries.find((entry) => entry.id === id);
  }
  function activeActivationId() {
    return runtime.activeGoal?.activationId ?? runtime.activeGoal?.id;
  }
  /** Read-only preview of one review reference of a delegated goal. */
  async function reviewPreview(r: any) {
    if (Object.keys(r).some((key) => !REVIEW_FIELDS.includes(key))) {
      throw new Error("Unknown review fields");
    }
    const entry = findDelegatedEntry(r.expectedGoalId);
    const sameRevision = entry && entry.revision === r.expectedEntryRevision;
    if (!sameRevision || typeof r.referenceId !== "string") {
      throw new Error("Goal review changed. Refresh");
    }
    const executor = childExecutor();
    if (!executor.reviewRoot) throw new Error("Goal review requires a newer runtime");
    const root = await executor.reviewRoot(entry);
    const preview = await previewGoalReview(root, entry, r.referenceId, r.question);
    current();
    if (findDelegatedEntry(entry.id)?.revision !== entry.revision) {
      throw new Error("Goal review changed. Refresh");
    }
    return { sessionId, serviceEpoch, preview };
  }
  /** Edits the legacy parent goal's limits. Returns the new snapshot. */
  function updateParentGoalLimits(r: any, fingerprint: string) {
    const validRequest =
      Object.keys(r).every((key) => GOAL_LIMIT_FIELDS.includes(key)) &&
      typeof r.expectedGoalId === "string" &&
      Number.isSafeInteger(r.expectedPolicyRevision);
    if (!validRequest) throw new Error("Invalid goal limit request");
    if (r.expectedActivationId !== activeActivationId()) throw new Error("Goal activation changed");
    runtime.updateGoalLimits(
      ctx,
      r.expectedGoalId,
      r.expectedPolicyRevision,
      r.tokenBudget,
      r.continuationLimits,
    );
    requests.set(r.requestId, fingerprint);
    notice = null;
    return snapshot();
  }
  async function handle(input: unknown): Promise<any> {
    current();
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Invalid workflow request");
    let r = input as any;
    if (r.sessionId !== sessionId || r.serviceEpoch !== serviceEpoch)
      throw new Error("Stale workflow identity");
    if (r.operation === "review") return reviewPreview(r);
    const allowed =
      r.operation === "snapshot"
        ? ["operation", "sessionId", "serviceEpoch", "inspectGoalId"]
        : [
            "operation",
            "sessionId",
            "serviceEpoch",
            "requestId",
            "action",
            "expectedGoalId",
            "expectedEntryRevision",
            "expectedPolicyRevision",
            "expectedActivationId",
            "expectedGoalRevision",
            "expectedRegistryRevision",
            "objective",
            "brief",
            "text",
            "tokenBudget",
            "repos",
            "continuationLimits",
            "questionId",
            "questionRevision",
            "workerEpoch",
            "answer",
            "summary",
            "user_authorized",
            "taskEvidence",
            "taskEdits",
            "removeTaskIds",
            "reviewTitle",
            "reviewTarget",
            "reviewRole",
            "pr",
            "remove",
            "waitsFor",
            "blockerReason",
            "blockerEvidence",
            "blockerTaskId",
            "blockerId",
            "operationId",
            "dialogId",
            "confirmedLoss",
            "value",
            "path",
            "taskId",
            "reason",
          ];
    if (Object.keys(r).some((key) => !allowed.includes(key)))
      throw new Error("Unknown workflow fields");
    if (r.operation === "snapshot") {
      if (r.inspectGoalId !== undefined) {
        if (typeof r.inspectGoalId !== "string" || !uuid.test(r.inspectGoalId))
          throw new Error("Invalid Goal inspection ID");
        if (!findDelegatedEntry(r.inspectGoalId))
          throw new Error("Saved Goal not found in this owner session");
        await delegated.refreshPiAutoGoalView(r.inspectGoalId);
        current();
      }
      return snapshot();
    }
    if (!uuid.test(r.requestId ?? "") || !["start", "send", "cancel"].includes(r.operation))
      throw new Error("Invalid workflow mutation");
    const fingerprint = JSON.stringify(
      Object.keys(r)
        .sort()
        .map((key) => [key, r[key]]),
    );
    if (requests.has(r.requestId)) {
      if (requests.get(r.requestId) !== fingerprint) throw new Error("Request ID conflict");
      return snapshot();
    }
    if (requests.size >= MAX_REQUESTS) throw new Error("Workflow request limit reached. Reload Pi");
    if (r.operation === "cancel") {
      if (!operation || r.operationId !== operation.id) throw new Error("Operation changed");
      requests.set(r.requestId, fingerprint);
      cancel();
      notice =
        "Operation cancelled. Refresh and inspect the current state before retrying. " +
        "An applied change is retained.";
      return snapshot();
    }
    if (r.operation === "send") {
      const op = operation,
        dialog = op?.dialog;
      if (!op || !dialog || op.id !== r.operationId || dialog.id !== r.dialogId || !op.reply)
        throw new Error("Dialog changed");
      if (
        dialog.kind === "confirm"
          ? typeof r.value !== "boolean"
          : r.value !== null &&
            (typeof r.value !== "string" ||
              r.value.length > 8000 ||
              (dialog.kind === "select" && !dialog.options.includes(r.value)))
      )
        throw new Error("Invalid dialog answer");
      requests.set(r.requestId, fingerprint);
      const reply = op.reply;
      op.confirmedLoss = typeof r.confirmedLoss === "string" ? r.confirmedLoss : undefined;
      op.reply = undefined;
      op.reject = undefined;
      op.dialog = undefined;
      reply(r.value);
      return snapshot();
    }
    // Delegated-goal actions and limit edits stay available while other work is busy.
    const blockedByOutsideWork =
      !r.action?.startsWith("goals.") && r.action !== "goal.limits" && externalBusy();
    if (
      operation ||
      toolMutation ||
      startingReady ||
      blockedByOutsideWork ||
      !actions.includes(r.action)
    )
      throw new Error("Workflow busy or invalid action");
    // This chat's goal can be paused, resumed, edited or cleared from the UI. Pi
    // asks for confirmation in the chat. New goals start as delegated goals.
    if (["goal.start", "goal.create_paused"].includes(r.action))
      throw new Error("Use dedicated delegated goals. Legacy parent goal execution is read-only");
    if (["worktree.complete", "worktree.cleanup"].includes(r.action)) {
      validateWorktreeCompletionRequest(r);
    }
    if (r.action === "goal.limits") return updateParentGoalLimits(r, fingerprint);
    if (r.action.startsWith("goal.")) {
      const goal = runtime.activeGoal;
      const sameGoal = (goal?.id ?? null) === r.expectedGoalId;
      const sameActivation =
        !goal ||
        (r.expectedActivationId === activeActivationId() &&
          r.expectedGoalRevision === goal.revision);
      if (!sameGoal || !sameActivation)
        throw new Error("Goal identity, activation or revision changed");
      if (r.action === "goal.create_paused") {
        if (runtime.activeGoal)
          throw new Error("A goal already exists. Clear it before creating another");
        if (!ctx.isIdle() || ctx.hasPendingMessages())
          throw new Error("Wait until Pi is idle before saving a goal");
        const budget = r.tokenBudget;
        if (
          typeof r.objective !== "string" ||
          !r.objective.trim() ||
          r.objective.length > MAX_GOAL_OBJECTIVE_LENGTH ||
          (budget !== undefined &&
            (!Number.isSafeInteger(budget) || budget < 1 || budget > 1_000_000))
        )
          throw new Error(
            `Provide an objective of 1–${MAX_GOAL_OBJECTIVE_LENGTH} characters ` +
              "and an optional budget between 1 and 1000000",
          );
      }
      if (r.action === "goal.add_task") {
        if (!runtime.activeGoal || runtime.activeGoal.status === "complete")
          throw new Error("There is no current goal to add a task to");
        if (!ctx.isIdle() || ctx.hasPendingMessages() || runtime.activeGoal.status === "active")
          throw new Error("Pause the goal and wait for the current turn before adding a task");
        if (typeof r.text !== "string" || !r.text.trim() || [...r.text.trim()].length > 503)
          throw new Error("Provide a task of at most 503 characters");
      }
      if (
        r.action === "goal.complete" &&
        (typeof r.summary !== "string" || !r.summary.trim() || r.summary.length > 2000)
      )
        throw new Error("Describe in a short summary why the goal is complete");
      if (
        ["goal.start", "goal.edit"].includes(r.action) &&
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
    }
    if (r.action.startsWith("goals.")) {
      if (r.action === "goals.create") {
        await mutateGoal(r);
        requests.set(r.requestId, fingerprint);
        notice = null;
        return snapshot();
      }
      const expectedRevision =
        r.action === "goals.limits" ? r.expectedPolicyRevision : r.expectedEntryRevision;
      const validIdentity =
        typeof r.expectedGoalId === "string" &&
        uuid.test(r.expectedGoalId) &&
        Number.isSafeInteger(expectedRevision) &&
        expectedRevision >= 1;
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
        await mutateGoal(r);
        syncSavedPrWatchers();
        requests.set(r.requestId, fingerprint);
        notice = null;
        return snapshot();
      }
    }
    requests.set(r.requestId, fingerprint);
    if (r.action === "goal.create_paused") {
      current();
      const goal = transitionGoal(
        createGoal(r.objective.trim(), r.tokenBudget, currentTokenTotal(ctx)),
        "paused",
      );
      runtime.clearGoalWaitTimer();
      runtime.cancelContinuationWork();
      runtime.clearGoalRecovery();
      runtime.clearBudgetWrapUp();
      runtime.clearStaleGoalToolCallBlock();
      runtime.activeGoal = goal;
      try {
        runtime.persistGoal(goal);
      } catch (error) {
        runtime.activeGoal = undefined;
        try {
          runtime.clearPersistedGoal(ctx.cwd);
        } catch {}
        throw error;
      }
      runtime.ensureInactiveGoalContextContract(ctx);
      runtime.updateStatus(ctx, goal);
      notice = null;
      return snapshot();
    }
    if (r.action === "goal.add_task") {
      addGoalTask(pi, ctx, runtime.activeGoal!, r.expectedGoalId, r.text);
      notice = null;
      return snapshot();
    }
    if (r.action === "worktree.open") {
      if (typeof r.path !== "string" || r.path.length > 4096)
        throw new Error("Invalid worktree path");
      const repository = await worktreeRepository(r.path, lifetime.signal);
      const records = await listWorktrees(pi, repository, lifetime.signal);
      current();
      const match = records.find(
        (record) => record.path === r.path && !record.bare && record.prunableReason === undefined,
      );
      if (!match) throw new Error("Worktree is no longer available");
      return { ...(await snapshot()), openPath: match.path };
    }
    const op: Operation = {
      id: r.requestId,
      action: r.action,
      protectedPaths: [],
      expectedGoalId: runtime.activeGoal?.id ?? null,
      wasWaiting: !!runtime.activeGoal?.waiting,
      controller: new AbortController(),
    };
    operation = op;
    notice = null;
    void run(op, r);
    return snapshot();
  }
  type SavedEntry = ReturnType<typeof delegated.snapshot>["entries"][number];
  function savedGoalView(entry: SavedEntry, tasks = true) {
    const brief = {
      id: entry.id,
      objective: tasks ? entry.text : entry.text.slice(0, 320),
      status: entry.status,
      revision: entry.revision,
      policyRevision: entry.policyRevision,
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
      management: delegatedStore.management(entry.id),
      ...(entry.brief === undefined ? {} : { brief: entry.brief }),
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
  // The saved-goal revisions the model last saw. A mutation is rejected when
  // its goal changed since then. The rejection names the goal and its new status.
  const seenSavedRevisions = new Map<string, number>();
  const seenSaved = (view: { id: string; revision: number }) => {
    seenSavedRevisions.set(view.id, view.revision);
    return view;
  };
  function rejectIfChangedSinceSeen(action: string, entry: SavedEntry | undefined) {
    const seen = entry && seenSavedRevisions.get(entry.id);
    if (!entry || seen === undefined || seen === entry.revision) return;
    seenSaved(entry);
    throw new Error(
      `Saved Goal ${entry.id} changed since you last saw it, so ${action} was not applied. ` +
        `It is now ${entry.status}. Check it still applies and call again.`,
    );
  }
  /** UI command only: no saved-tool action or generic workflow mutation exposes this. */
  async function forgetLegacyGoalFromHumanUi(id: string, caller: ExtensionContext) {
    current();
    if (
      !caller.hasUI ||
      !caller.isIdle() ||
      caller.sessionManager.getSessionId() !== sessionId ||
      caller.cwd !== ctx.cwd ||
      runtime.activeGoal?.status === "active"
    )
      throw new Error("Open legacy recovery in the owning human UI with the current Goal paused");
    if (operation || toolMutation)
      throw new Error("Finish the current workflow operation before legacy recovery");
    const cwd = ctx.cwd;
    const leaf = caller.sessionManager.getLeafId();
    const menuGeneration = runtime.menuGeneration;
    const menuController = runtime.menuController;
    const fence = {
      check() {
        if (
          closed ||
          lifetime.signal.aborted ||
          caller.sessionManager.getSessionId() !== sessionId ||
          caller.cwd !== cwd ||
          ctx.cwd !== cwd ||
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
          !closed &&
          toolMutation === fence &&
          ctx.cwd === cwd &&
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
      seenSavedRevisions.delete(id);
      syncSavedPrWatchers();
      caller.ui.notify(
        "Forgot the Goal records only. No resources were stopped or removed.",
        "info",
      );
    } finally {
      if (toolMutation === fence) toolMutation = undefined;
    }
  }
  async function manageSavedGoal(
    params: SavedGoalControl,
    caller: ExtensionContext,
    signal?: AbortSignal,
  ) {
    current();
    signal?.throwIfAborted();
    validateSavedGoalControl(params);
    const sameOwner = caller.sessionManager.getSessionId() === sessionId && caller.cwd === ctx.cwd;
    if (!sameOwner) throw new Error("Saved-Goal owner session/workspace changed");
    if (params.action === "list" || params.action === "status")
      return readSavedGoals(params, signal);
    return mutateSavedGoal(params, caller, signal);
  }
  async function readSavedGoals(params: SavedGoalControl, signal?: AbortSignal) {
    await delegated.refresh();
    current();
    syncSavedPrWatchers();
    publishSavedGoalFooter(delegated.snapshot().entries);
    signal?.throwIfAborted();
    if (params.action === "status") {
      await delegated.refreshPiAutoGoalView(params.goal_id!);
      current();
      signal?.throwIfAborted();
    }
    const entries = delegated.snapshot().entries;
    if (params.action === "list") {
      const offset = params.offset ?? 0;
      const end = offset + SAVED_GOAL_PAGE_SIZE;
      const goals = entries
        .slice(offset, end)
        .map((entry) => seenSaved(savedGoalView(entry, false)));
      return { scope: "saved", goals, next_offset: end < entries.length ? end : null };
    }
    const entry = entries.find((entry) => entry.id === params.goal_id);
    if (!entry) throw new Error("Saved Goal not found in this owner session");
    return { scope: "saved", goal: seenSaved(savedGoalView(entry)) };
  }
  async function mutateSavedGoal(
    params: SavedGoalControl,
    caller: ExtensionContext,
    signal?: AbortSignal,
  ) {
    if (runtime.agentRunOrigin === "automatic") {
      throw new Error(
        "Saved-Goal controls require a new user instruction, " + "not automatic continuation",
      );
    }
    if (operation || toolMutation || startingReady || externalBusy()) {
      throw new Error("Finish pending workflow/permission operations before saved-Goal mutations");
    }
    const create = params.action === "create";
    let entry = create ? undefined : findDelegatedEntry(params.goal_id);
    if (!create && !entry) throw new Error("Saved Goal not found in this owner session");
    rejectIfChangedSinceSeen(params.action, entry);
    const lifecycle = ["pause", "resume", "complete"].includes(params.action);
    if (entry?.status === "active" && lifecycle) {
      // A coordinator that stopped or died reads active until it is observed.
      // Observe it now, so pause, resume and complete act on its real state.
      const seen = seenSavedRevisions.get(entry.id);
      await delegated.refresh();
      current();
      entry = findDelegatedEntry(params.goal_id)!;
      if (seen !== undefined) seenSavedRevisions.set(entry.id, entry.revision);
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
      : goalDefaultsToPiAuto(runtime.settings.experimental);
    if ((params.action === "start" || params.action === "resume") && piAutoForRequest)
      piAutoWorkerExecutable(entry);
    if (create && piAutoForRequest && scopedRepos === undefined) {
      const root = await defaultSavedGoalRepository(ctx.cwd, signal);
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
      const root = await defaultSavedGoalRepository(ctx.cwd, signal);
      if (!root)
        throw new Error("This owner cwd is a repository container; explicitly select repos");
      scopedRepos = [root];
    }
    const cwd = ctx.cwd;
    const resolvedLimits = () =>
      JSON.stringify(
        resolveGoalLimits(entry?.continuationLimits, runtime.settings.continuationLimits),
      );
    const limits = resolvedLimits();
    const launch = params.action === "start" || params.action === "resume";
    const fence = {
      check() {
        signal?.throwIfAborted();
        const sameContext =
          caller.sessionManager.getSessionId() === sessionId &&
          caller.cwd === cwd &&
          ctx.cwd === cwd;
        if (!sameContext || (launch && limits !== resolvedLimits())) {
          throw new Error("Saved-Goal launch context or limits changed");
        }
      },
    };
    toolMutation = fence;
    try {
      current();
      const checkedPrs = create
        ? await checkedSavedPrs(params.prs ?? [], signal)
        : params.action === "complete"
          ? await completionPrChecks(entry!, signal)
          : undefined;
      current();
      fence.check();
      if (launch) {
        const unavailable = executionUnavailableReason();
        if (unavailable) throw new Error(unavailable);
      }
      // Fresh authorization was supplied through the registered model tool,
      // not a fabricated UI-dialog response. All registry/executor fences,
      // durable intent, exact child identity and stop proofs are shared.
      if (create && piAutoForRequest && scopedRepos !== undefined) {
        const { piAutoGoalRepositories } = await import("./goal/own-branch.ts");
        scopedRepos = await piAutoGoalRepositories(scopedRepos, params.objective!, signal);
        current();
        fence.check();
      }
      if (params.management) {
        stageManagement(params.request_id!, { id: entry?.id, change: params.management });
      }
      const request = savedGoalRequest(params, entry, checkedPrs, scopedRepos);
      let result: DelegatedGoals;
      try {
        result = await mutateGoal(request);
      } catch (error) {
        if (
          params.action !== "pr" ||
          entry?.child?.backend !== "pi-auto" ||
          !["paused", "budget_limited"].includes(entry.status) ||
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
          runtime.agentRunOrigin === "automatic" ||
          operation ||
          startingReady ||
          externalBusy() ||
          !fresh ||
          fresh.revision === entry.revision ||
          !["paused", "budget_limited"].includes(fresh.status) ||
          fresh.child?.backend !== "pi-auto" ||
          controlFingerprint(fresh) !== expected
        )
          throw error;
        if (fresh.repos !== undefined) await validateSavedGoalRepositories(fresh.repos, signal);
        current();
        fence.check();
        if (
          runtime.agentRunOrigin === "automatic" ||
          operation ||
          startingReady ||
          externalBusy() ||
          toolMutation !== fence
        )
          throw error;
        entry = fresh;
        result = await mutateGoal({
          ...savedGoalRequest(params, entry, undefined, entry.repos),
          requestId: randomUUID(),
        });
      }
      current();
      syncSavedPrWatchers();
      const id = create ? result.entries.at(-1)!.id : params.goal_id!;
      const note = keptCloneNote?.requestId === params.request_id ? keptCloneNote.note : undefined;
      return {
        scope: "saved",
        goal: seenSaved(savedGoalView(findDelegatedEntry(id)!)),
        ...(note ? { note } : {}),
      };
    } finally {
      managementEdits.delete(params.request_id!);
      if (toolMutation === fence) toolMutation = undefined;
    }
  }
  /** The merge gate's checks for completing a saved goal with recorded PRs. */
  async function completionPrChecks(entry: SavedEntry, signal?: AbortSignal) {
    // An active goal is refused before its PRs matter, so don't wait on forge-pr.
    if (!entry.prs?.length || entry.status === "active") return undefined;
    try {
      return await checkedSavedPrs(
        entry.prs.map((pr) => pr.ref),
        signal,
        entry.prs,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`Goal completion rejected: its PRs could not be checked.\n${reason}`);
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
    return { user_authorized: true, summary: params.summary, ...taskEvidence, ...prs };
  }
  async function checkedSavedPrs(refs: string[], signal?: AbortSignal, previous?: GoalPr[]) {
    const prs: GoalPr[] = [];
    const checks: GoalCheck[] = [];
    for (const input of refs) {
      signal?.throwIfAborted();
      const ref = parsePrRef(input).ref;
      const check = await checkPr(ref, true, signal);
      prs.push(
        prFromCheck(
          ref,
          check,
          previous?.find((pr) => pr.ref === ref),
        ),
      );
      checks.push(gateResult(ref, check));
    }
    return { prs, checks };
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
      (params.management !== undefined || params.objective !== undefined) &&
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
            initialTasks: (params.steps ?? []).map(({ text, status }) => ({ text, status })),
            initialPrs: checkedPrs ?? { prs: [], checks: [] },
            ...(params.token_budget === undefined ? {} : { tokenBudget: params.token_budget }),
            ...(scopedRepos === undefined ? {} : { repos: scopedRepos }),
            expectedRegistryRevision: delegated.snapshot().revision,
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
      ...(metadataOnly ? { objective: params.objective ?? entry!.text } : taskChanges),
      ...completion,
      ...pr,
      ...launchScope,
    };
  }
  publishSavedGoalFooter(delegated.snapshot().entries);
  void delegated
    .refresh()
    .then(syncSavedPrWatchers)
    .catch((error) => {
      if (!closed) notice = `Saved Goal refresh failed: ${String(error).slice(0, 1000)}`;
    });
  return {
    protocol: 1,
    sessionId,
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
      return delegated.reconcileVerifiedStoppedChild(sessionId, identity, proof);
    },
    serviceEpoch,
    async handle(input: any, negotiated?: { goalManagementV1?: boolean }) {
      const { clientCapabilities, management, ...request } = input ?? {};
      const understands =
        negotiated?.goalManagementV1 === true || clientCapabilities?.goalManagementV1 === true;
      if (management !== undefined) {
        if (!understands || !["goals.create", "goals.edit"].includes(request.action))
          throw new Error("Goal management editing is unavailable");
        validateGoalManagement(management);
        stageManagement(request.requestId, {
          id: request.expectedGoalId ?? undefined,
          change: management,
        });
      }
      try {
        const result = await handle(request);
        if (!understands || result?.protocol !== 1) return result;
        const details = delegatedStore.details();
        return {
          ...result,
          goalBackend: "taskwarrior",
          capabilities: { ...result.capabilities, goalManagementV1: true },
          delegatedGoals: {
            ...result.delegatedGoals,
            entries: result.delegatedGoals.entries.map((entry: DelegatedGoalEntry) => ({
              ...entry,
              ...details[entry.id],
            })),
          },
        };
      } finally {
        if (management !== undefined) managementEdits.delete(request.requestId);
      }
    },
    manageSavedGoal,
    /** Internal read-only PR provenance. Not an RPC action or physical cleanup proof. */
    savedGoalPrCleanupRevision(binding: {
      sessionId: string;
      serviceEpoch: string;
      entryId: string;
      ref: string;
      expectedRevision?: number;
    }): number | undefined {
      try {
        current();
        if (binding.sessionId !== sessionId || binding.serviceEpoch !== serviceEpoch) return;
        if (parsePrRef(binding.ref).ref !== binding.ref) return;
        const { state, intents, pending } = delegatedStore.inspection();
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
    forgetLegacyGoalFromHumanUi,
    piAutoCoordinatorEnabled: () => goalDefaultsToPiAuto(runtime.settings.experimental),
    startReadyGoals,
    hasOperation: () => !!operation || !!toolMutation || startingReady,
    refreshContext(next: ExtensionContext) {
      if (!closed && next.sessionManager.getSessionId() === sessionId) {
        if (next.cwd !== ctx.cwd) {
          inventoryGeneration++;
          inventoryController?.abort();
          if (scheduled) clearImmediate(scheduled);
          scheduled = undefined;
          worktreeCache = undefined;
          completionInventory = undefined;
          repositoryCache = undefined;
        }
        ctx = next;
      }
    },
    dispose() {
      if (closed) return;
      closed = true;
      if (publicationHooks.get(sessionId) === publicationReady) publicationHooks.delete(sessionId);
      savedPrWatchers.stopAll();
      savedPrOwners.clear();
      for (const timer of savedPrRetryTimers.values()) clearTimeout(timer);
      savedPrRetryTimers.clear();
      lifetime.abort();
      clearInterval(readyTimer);
      inventoryController?.abort();
      if (scheduled) clearImmediate(scheduled);
      scheduled = undefined;
      cancel();
      operation = undefined;
      requests.clear();
    },
  };
}
