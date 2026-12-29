import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import workflows from "../workflows/index.ts";
import progress from "../progress/index.ts";
import { sameGoalWorker, serveGoalWorker, type GoalWorkerIdentity } from "./goal-rpc.ts";
import type { DelegatedGoalEntry } from "../workflows/delegated-goal-contract.ts";
import { dirname, join } from "node:path";
import { installWorkerInteractions } from "../shared/foreground-tasks.ts";
import { installGoalQuestionRecorder } from "../shared/goal-question-recorder.ts";
import { holdWakes, releaseHeldWakes } from "../shared/quiet-state.ts";
import { sessionLifetime, type RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import { handoffRuntime, receiveRuntime } from "../shared/runtime-handoff.ts";
import { createGoalQuestions, GOAL_QUESTIONS_ENTRY } from "../workflows/goal-questions.ts";
import type { GoalQuestionReply } from "../workflows/goal-story-contract.ts";
import type { PrEvent } from "../shared/goal-state.ts";
import { recordQuestionnaireQuestion } from "../shared/goal-question-journal.ts";
import { dedicatedGoalPolicy, sameGoalLimits, type DedicatedGoalPolicy } from "./goal-policy.ts";
import {
  delegatedChildGoal,
  type createDelegatedChildGoalService,
} from "../workflows/delegated-child.ts";
import { createWorkerGoalReview, GOAL_REVIEW_ENTRY } from "../workflows/goal-review-worker.ts";
import {
  goalParentNotifier,
  hasDeliveredGoalReport,
  registerGoalParentNotifications,
} from "./goal-parent-notification.ts";

type Binding = {
  path: string;
  token: string;
  entryId: string;
  backend?: "native" | "pi-auto";
  repos?: string[];
  goalTools: string[];
  policy: DedicatedGoalPolicy;
  identity: GoalWorkerIdentity;
  questionnaireEnabled?: boolean;
  reviewEnabled?: boolean;
};
type ChildGoalService = ReturnType<typeof createDelegatedChildGoalService>;
type Snapshot = ReturnType<ChildGoalService["snapshot"]>;
type Questions = ReturnType<typeof createGoalQuestions>;
type Reviews = ReturnType<typeof createWorkerGoalReview>;
type ParentRequest = {
  operation: string;
  entry?: DelegatedGoalEntry;
  reply?: GoalQuestionReply;
  requestId?: string;
  expectedGoalId?: string;
  expectedActivationId?: string;
  ref?: string;
  event?: PrEvent;
};
const PARENT_REQUEST_FIELDS = [
  "operation",
  "entry",
  "reply",
  "requestId",
  "expectedGoalId",
  "expectedActivationId",
  "ref",
  "event",
];

import { installGoalReviewWorker } from "../workflows/goal-review-contract.ts";
let retainedPolicy: RetainedPolicy | undefined;
type RetainedPolicy = {
  sessionId: string;
  entryId: string;
  identity: GoalWorkerIdentity;
  policy: DedicatedGoalPolicy;
  /** This exact worker process started or resumed the Goal. It survives an SDK reload. */
  activated?: true;
};
const childGoalService = () => delegatedChildGoal;
function retainPolicy(
  binding: Binding,
  sessionId: string,
  policy: DedicatedGoalPolicy,
  activated = restoredPolicy(binding, sessionId)?.activated === true,
): void {
  const retained: RetainedPolicy = {
    sessionId,
    entryId: binding.entryId,
    identity: structuredClone(binding.identity),
    policy: structuredClone(policy),
    ...(activated ? { activated: true } : {}),
  };
  retainedPolicy = retained;
}
function restoredPolicy(binding: Binding, sessionId: string): RetainedPolicy | undefined {
  const retained = retainedPolicy;
  if (
    retained?.sessionId !== sessionId ||
    retained.entryId !== binding.entryId ||
    !sameGoalWorker(retained.identity, binding.identity)
  )
    return undefined;
  return retained;
}

function readBinding(): Binding {
  if (process.env.PI_DEDICATED_GOAL_CHILD !== "1")
    throw new Error("Dedicated goal worker mode is required");
  const raw = process.env.PI_DEDICATED_GOAL_BINDING;
  if (!raw) throw new Error("Dedicated goal worker binding is missing");
  const binding = JSON.parse(raw) as Binding;
  if (
    !binding.path ||
    !binding.entryId ||
    !binding.identity ||
    (binding.backend !== undefined && !["native", "pi-auto"].includes(binding.backend)) ||
    (binding.backend === "pi-auto" &&
      (process.env.PI_AUTO_GOAL_WORKER !== "1" ||
        binding.goalTools.includes("goal_pr") ||
        !binding.repos?.length)) ||
    binding.identity.childId !== process.env.PI_SUBAGENT_ID
  )
    throw new Error("Dedicated goal worker launch identity mismatch");
  return binding;
}

/** Explicit helper extension, including guarded workers. It grants no additional
 * filesystem authority: optional review registration delegates to the inherited
 * read tool/hooks and never widens the parent/profile/retained allowlist. */
export default async function goalWorker(
  pi: ExtensionAPI,
  host: { releaseCancellation?: () => void } = {},
) {
  const binding = readBinding();
  const { workerEpoch } = binding.identity;
  let policy = dedicatedGoalPolicy(binding.policy);
  progress(pi, { assignedGoalBootstrap: true });
  if (binding.questionnaireEnabled)
    (await import("../questionnaire/index.ts")).default(pi, { assignedGoalBootstrap: true });
  workflows(pi, {
    delegatedChild: true,
    hostOwnedPublication: binding.backend === "pi-auto",
    goalSettingsPath: join(dirname(binding.path), "goal-settings.json"),
  });

  let current = false;
  let questions: Questions | undefined;
  let reviews: Reviews | undefined;
  let server: Awaited<ReturnType<typeof serveGoalWorker>> | undefined;
  let disposeWakeHold: (() => void) | undefined;
  let disposeGoalParentNotifications: (() => void) | undefined;
  let releaseReview: (() => void) | undefined;
  let releaseInteractions: (() => void) | undefined;
  let releaseRecorder: (() => void) | undefined;

  function startReviews(ctx: ExtensionContext, lifetime: RuntimeLifetime): Reviews | undefined {
    if (!binding.reviewEnabled) return undefined;
    const { taskId, childId, jobId, attempt } = binding.identity;
    const review = createWorkerGoalReview({
      lifetime,
      entryId: binding.entryId,
      child: { taskId, childId, jobId, attempt },
      workerEpoch,
      root: ctx.cwd,
      branch: ctx.sessionManager.getBranch() as unknown[],
      persist: (data) => pi.appendEntry(GOAL_REVIEW_ENTRY, data),
      current: () => {
        const service = childGoalService();
        if (!current || !service) throw Error("Goal reference worker unavailable");
        return service.snapshot();
      },
      readEnabled: () =>
        pi.getActiveTools().includes("read") && pi.getActiveTools().includes("goal_reference"),
    });
    releaseReview = installGoalReviewWorker({
      sessionId: ctx.sessionManager.getSessionId(),
      workerEpoch,
      register: review.register,
    });
    return review;
  }

  function startQuestions(ctx: ExtensionContext, lifetime: RuntimeLifetime): Questions {
    const bindAttachments = (id: string, input: Parameters<Reviews["bindAttachments"]>[1]) => {
      if (!reviews && input.questions.some((question) => question.attachmentIds?.length))
        throw Error("Goal attachment registration unavailable");
      return reviews?.bindAttachments(id, input) ?? [];
    };
    const created = createGoalQuestions(
      binding.entryId,
      workerEpoch,
      ctx.sessionManager.getBranch() as unknown[],
      (data) => pi.appendEntry(GOAL_QUESTIONS_ENTRY, data),
      {
        lifetime,
        bindAttachments,
        async observe(question, kind) {
          await recordQuestionnaireQuestion(
            binding.entryId,
            {
              kind: "agent",
              sessionId: ctx.sessionManager.getSessionId(),
              childId: binding.identity.childId,
              workerEpoch,
            },
            question,
            kind,
          );
        },
      },
    );
    if (binding.questionnaireEnabled) {
      releaseInteractions = installWorkerInteractions({
        mode: "headless",
        workerEpoch,
        supportedKinds: ["questionnaire"],
        request: created.request,
      });
      releaseRecorder = installGoalQuestionRecorder({
        sessionId: ctx.sessionManager.getSessionId(),
        workerEpoch,
        request: (input, signal, upstream) => {
          if (!current || !questions) throw Error("Goal question recorder unavailable");
          const forward =
            upstream.request === questions.request ? undefined : upstream.request.bind(upstream);
          return questions.request(input, signal, forward);
        },
      });
    }
    return created;
  }

  /** Run one parent operation against the child goal engine and return its new snapshot. */
  async function apply(
    service: ChildGoalService,
    r: ParentRequest,
    snapshot: Snapshot,
    ctx: ExtensionContext,
  ): Promise<Snapshot> {
    const sameActivation =
      r.expectedGoalId === snapshot.childGoalId &&
      r.expectedActivationId === snapshot.childActivationId;
    // This process is the exact attempt. Once it started or resumed the Goal, a repeated start or
    // resume is acknowledged without new Goal work. Only an explicit parent pause clears that.
    const sessionId = ctx.sessionManager.getSessionId();
    const activated = restoredPolicy(binding, sessionId)?.activated === true;
    switch (r.operation) {
      case "limits": {
        if (!r.entry || r.entry.id !== binding.entryId || !sameActivation)
          throw new Error("Dedicated child identity or activation changed");
        const nextPolicy = dedicatedGoalPolicy({ continuationLimits: r.entry.continuationLimits });
        const next = await service.updateLimits(
          binding.entryId,
          r.expectedGoalId!,
          r.entry,
          r.expectedActivationId!,
        );
        policy.continuationLimits = nextPolicy.continuationLimits;
        retainPolicy(binding, ctx.sessionManager.getSessionId(), policy);
        return next;
      }
      case "start":
        if (!r.entry) break;
        if (r.entry.id !== binding.entryId)
          throw new Error("Dedicated parent goal identity changed");
        if (activated) return snapshot;
        return service.bootstrap(r.entry).then((started) => {
          retainPolicy(binding, sessionId, policy, true);
          return started;
        });
    }
    if (r.entry !== undefined && r.operation !== "resume")
      throw new Error("Entry is start/resume-only");
    switch (r.operation) {
      case "settle": {
        const stopped =
          sameActivation &&
          snapshot.goal?.status !== "active" &&
          ctx.isIdle() &&
          !ctx.hasPendingMessages();
        if (!stopped) throw new Error("Goal questionnaire stop is not verified");
        questions!.cancelPending();
        return service.snapshot();
      }
      case "resume":
      case "pause": {
        if (r.operation === "resume" && r.entry?.id !== binding.entryId)
          throw new Error("Dedicated Resume requires matching parent metadata");
        if (!snapshot.entryId || !snapshot.childGoalId)
          throw new Error("Dedicated child binding is missing");
        if (r.operation === "resume" && activated) return snapshot;
        if (!sameActivation) throw new Error("Dedicated child goal identity or activation changed");
        if (r.operation === "pause") {
          const paused = await service.pause(
            snapshot.entryId,
            r.expectedGoalId!,
            r.expectedActivationId!,
          );
          retainPolicy(binding, sessionId, policy, false);
          return paused;
        }
        if (
          !["paused", "blocked", "usage_limited", "budget_limited"].includes(
            snapshot.goal?.status ?? "",
          ) ||
          !ctx.isIdle() ||
          ctx.hasPendingMessages()
        )
          throw new Error(
            "Dedicated goal restore must be resumable and idle before explicit Resume",
          );
        // The parent's pause before Resume cancels any run. Resume is deliberate parent input.
        host.releaseCancellation?.();
        const resumed = await service.resume(
          snapshot.entryId,
          r.expectedGoalId!,
          r.entry!,
          r.expectedActivationId!,
        );
        retainPolicy(binding, sessionId, policy, true);
        return resumed;
      }
      case "pr-event": {
        if (!sameActivation || typeof r.ref !== "string" || !r.event)
          throw new Error("PR event identity changed");
        const allowed = ["review", "comment", "push", "ci-green", "ci-failed", "merged", "closed"];
        if (
          !allowed.includes(r.event.event) ||
          Object.keys(r.event).length > 32 ||
          (r.event.pr !== undefined && r.event.pr !== r.ref) ||
          (r.event.watchEventId !== undefined &&
            (typeof r.event.watchEventId !== "string" || r.event.watchEventId.length > 256))
        )
          throw new Error("Invalid host PR event");
        return service.recordHostPrEvent(
          binding.entryId,
          r.expectedGoalId!,
          r.expectedActivationId!,
          r.ref,
          r.event,
        );
      }
      case "answer":
        if (!binding.questionnaireEnabled || !r.reply || !r.requestId)
          throw new Error("Goal question reply unavailable");
        await questions!.answer(r.reply, r.requestId);
        return service.snapshot();
      case "observe":
        return snapshot;
    }
    throw new Error("Unknown child goal operation");
  }

  function report(snapshot: Snapshot, ctx: ExtensionContext) {
    const goal = snapshot.goal!;
    const { questionsTruncated: _previous, ...eventCoverage } = snapshot.story?.coverage ?? {};
    const questionsTruncated = questions!.coverage();
    const story = {
      ...(snapshot.story ?? { version: 1, timeline: [], activity: [] }),
      questions: questions!.snapshot(),
      coverage: {
        ...eventCoverage,
        ...(questionsTruncated === undefined ? {} : { questionsTruncated }),
      },
    };
    return {
      goalId: snapshot.childGoalId,
      activationId: snapshot.childActivationId,
      revision: snapshot.revision,
      status: goal.status,
      executionStopped: ctx.isIdle() && !ctx.hasPendingMessages(),
      waiting: goal.waiting,
      tasks: goal.tasks,
      prs: goal.prs,
      checks: goal.checks,
      tokensUsed: goal.tokensUsed,
      automaticTurns: goal.automaticTurns,
      noProgressTurns: goal.noProgressTurns,
      tokenBudget: snapshot.tokenBudget,
      limitsEditable: true,
      ...(reviews ? { review: reviews.snapshot() } : {}),
      summary: goal.summary,
      diagnostics: goal.diagnostics,
      story,
      limits: snapshot.limits,
    };
  }

  async function handle(input: unknown, ctx: ExtensionContext) {
    const service = childGoalService();
    if (!service) throw new Error("Dedicated child goal engine is unavailable");
    if (!input || typeof input !== "object") throw new Error("Invalid child goal request");
    const r = input as ParentRequest;
    if (Object.keys(r).some((key) => !PARENT_REQUEST_FIELDS.includes(key)))
      throw new Error("Unknown child goal request field");

    const before = service.snapshot();
    if (r.operation === "shutdown") {
      if (
        binding.backend !== "pi-auto" ||
        (before.entryId !== null && before.entryId !== binding.entryId) ||
        r.entry !== undefined ||
        r.reply !== undefined ||
        r.ref !== undefined ||
        r.event !== undefined
      )
        throw new Error("Pi Auto shutdown request identity changed");
      let stopped = service.snapshot();
      if (stopped.goal?.status === "active") {
        if (!stopped.childGoalId || !stopped.childActivationId)
          throw new Error("The running Pi Auto Goal is unknown during shutdown");
        stopped = await service.pause(
          binding.entryId,
          stopped.childGoalId,
          stopped.childActivationId,
        );
      }
      if (stopped.goal?.status === "active" || !ctx.isIdle() || ctx.hasPendingMessages())
        throw new Error("Pi Auto Goal shutdown requires an idle, stopped worker");
      questions?.cancelPending();
      return {
        stopped: true,
        entryId: binding.entryId,
        goalId: stopped.childGoalId,
        activationId: stopped.childActivationId,
        executionStopped: true,
      };
    }
    if (!sameGoalLimits(policy.continuationLimits, before.limits))
      throw new Error("Dedicated child effective limits differ from parent confirmation");
    if (r.operation !== "start" && before.entryId !== binding.entryId)
      throw new Error("Dedicated parent goal identity changed");
    if (
      r.entry &&
      r.operation !== "limits" &&
      !sameGoalLimits(policy.continuationLimits, r.entry.continuationLimits)
    )
      throw new Error("Goal metadata differs from confirmed continuation limits");

    const after = await apply(service, r, before, ctx);
    if (after.goal?.status === "active") releaseHeldWakes(ctx.sessionManager.getSessionId());
    if (after.entryId !== binding.entryId)
      throw new Error("Dedicated parent goal identity changed");
    if (!sameGoalLimits(policy.continuationLimits, after.limits))
      throw new Error("Dedicated child effective limits changed during operation");
    if (!after.childGoalId || !after.goal) throw new Error("Dedicated child goal state is missing");
    return report(after, ctx);
  }

  function stop() {
    current = false;
    disposeWakeHold?.();
    disposeWakeHold = undefined;
    disposeGoalParentNotifications?.();
    disposeGoalParentNotifications = undefined;
    questions?.dispose();
    reviews?.dispose();
  }

  pi.on("session_start", async (event, ctx) => {
    await receiveRuntime<RetainedPolicy>(ctx.sessionManager, "goal-policy", (retained) => {
      retainedPolicy = retained;
    });
    const lifetime = sessionLifetime(event);
    if (server) {
      current = false;
      await server.close();
      server = undefined;
    }
    stop();
    policy = dedicatedGoalPolicy(binding.policy);
    const retained = restoredPolicy(binding, ctx.sessionManager.getSessionId());
    if (retained) policy = dedicatedGoalPolicy(retained.policy);
    reviews = startReviews(ctx, lifetime);
    questions = startQuestions(ctx, lifetime);
    // Worker wakes would start turns while the goal is paused. That keeps a
    // restored coordinator busy, so pause, cancel and resume can't prove it stopped.
    disposeWakeHold = holdWakes(
      ctx.sessionManager.getSessionId(),
      () => childGoalService()?.snapshot().goal?.status !== "active",
    );
    disposeGoalParentNotifications = registerGoalParentNotifications(
      (handler) => pi.on("tool_result", handler),
      () => goalParentNotifier,
      () => ctx.sessionManager.getBranch() as unknown[],
      () => {
        const tasks = childGoalService()?.snapshot().goal?.tasks;
        return Array.isArray(tasks)
          ? tasks.map((task) => [task.id ?? null, task.text ?? "", task.status ?? ""])
          : undefined;
      },
      (handler) => pi.on("tool_call", handler as any),
      hasDeliveredGoalReport,
    );
    current = true;
    server = await serveGoalWorker({
      ...binding,
      isCurrent: () => current,
      handle: (input) => handle(input, ctx),
      afterReply: (input) => {
        if (
          binding.backend === "pi-auto" &&
          input !== null &&
          typeof input === "object" &&
          ["settle", "shutdown"].includes(String(Reflect.get(input, "operation")))
        ) {
          setImmediate(() => {
            if (current && ctx.isIdle() && !ctx.hasPendingMessages()) ctx.shutdown();
          });
        }
      },
    });
  });
  pi.on("tool_result", (event) => {
    const service = childGoalService();
    if (!current || !service || event.isError) return;
    if (event.toolName === "notify_parent" && typeof event.input.message === "string")
      service.recordActivity(`${workerEpoch}:${event.toolCallId}`, event.input.message);
    service.recordState();
  });
  // The saved Goal is the source of the objective and brief, so owner edits reach the next turn.
  pi.on("turn_start", async (_event, ctx) => {
    if (current) await childGoalService()?.refreshSavedGoal(ctx);
  });
  pi.on("agent_end", async (_event, ctx) => {
    if (!current) return;
    // Refresh before the next automatic continuation prompt is built.
    await childGoalService()?.refreshSavedGoal(ctx);
    childGoalService()?.recordState();
  });
  pi.on("session_shutdown", async (event, ctx) => {
    stop();
    releaseReview?.();
    releaseInteractions?.();
    releaseRecorder?.();
    await server?.close();
    server = undefined;
    if (event.reason === "reload" && retainedPolicy)
      handoffRuntime(ctx.sessionManager, "goal-policy", retainedPolicy);
    retainedPolicy = undefined;
  });
}
