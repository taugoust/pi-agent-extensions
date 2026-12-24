import type {
  DelegatedGoalEntry,
  DelegatedGoalRequest,
  DelegatedGoalObservation,
  DelegatedGoalIntent,
} from "./delegated-goals.ts";
import type { GoalQuestionReply } from "./goal-story.ts";
import type { GoalReviewReference } from "./goal-review.ts";
import { emptyGoalStory, recordGoalEvent } from "./goal-story.ts";
import { validInteractionAnswer } from "../shared/task-interactions.ts";
import { completionSummaryRejection } from "./goal/completion-summary.ts";
import { validateGoalReview } from "./goal-review.ts";
import { validateGoalLimitOverrides } from "../shared/delegated-goal-policy.ts";
import { isFinalGoalStatus } from "../shared/goal-model.ts";
import {
  verifiedTaskEvidence,
  applyMergeGate,
  nextStatus,
  mergeObservedMetadata,
  applyObservedFields,
  OBSERVED_FIELDS,
  PAUSE_OBSERVED_FIELDS,
  belongsToAttempt,
  budget,
  bumpPolicyRevision,
  mayHaveCompleted,
} from "./delegated-goal-transitions.ts";

export type ControlEvent =
  | {
      type: "effect-prepare";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      runtimeEpoch: string;
      available: boolean | undefined;
      reason: string | null | undefined;
    }
  | {
      type: "entry-gate";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      observed?: DelegatedGoalObservation | null;
      afterObservation?: boolean;
    }
  | {
      type: "pause-observation-admission";
      entry: DelegatedGoalEntry;
      observed: DelegatedGoalObservation;
    }
  | {
      type: "entry-revised";
      entry: DelegatedGoalEntry;
      action: string;
      briefChanged?: boolean;
    }
  | { type: "child-completed"; entry: DelegatedGoalEntry; observed: DelegatedGoalObservation }
  | {
      type: "pause-observed";
      entry: DelegatedGoalEntry;
      observed: DelegatedGoalObservation | null | undefined;
    }
  | {
      type: "answer-prepare";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      available: boolean;
    }
  | { type: "answer-receipt"; entry: DelegatedGoalEntry; observed: DelegatedGoalObservation }
  | {
      type: "completion-prepare";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      canVerify: boolean;
    }
  | {
      type: "completion-commit";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      now: number;
      storyIds: string[];
    }
  | {
      type: "clear-prepare";
      entry: DelegatedGoalEntry;
      canVerify: boolean;
      pendingIntent?: DelegatedGoalIntent;
      canVerifyClearable?: boolean;
    }
  | { type: "clear-commit"; entry: DelegatedGoalEntry }
  | {
      type: "limits-prepare";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      available: boolean;
    }
  | { type: "reference-prepare"; entry: DelegatedGoalEntry; available: boolean }
  | { type: "reference-receipt"; entry: DelegatedGoalEntry; reference: GoalReviewReference };
export type ControlResult = {
  entry: DelegatedGoalEntry;
  directive?: "noop" | "observe" | "complete" | "apply";
  reply?: GoalQuestionReply;
  verify?: boolean;
  clearOnly?: boolean;
  intent?: DelegatedGoalIntent;
};

/** Internal transition implementation. Called only by the registry reducer step. */
export function control(event: ControlEvent): ControlResult {
  const entry = structuredClone(event.entry);
  switch (event.type) {
    case "effect-prepare": {
      const r = event.request;
      if (["goals.start", "goals.resume"].includes(r.action) && event.available === false)
        throw new Error(event.reason || "Dedicated child execution preflight refused");
      return {
        entry,
        intent: {
          requestId: r.requestId,
          action: r.action,
          entryId: entry.id,
          expectedEntryRevision: entry.revision,
          previousChild: structuredClone(entry.child),
          writerEpoch: event.runtimeEpoch,
        },
      };
    }
    case "pause-observation-admission":
      if (event.observed.status === "cleared")
        throw new Error("Child cannot clear parent goal history");
      return { entry };
    case "entry-gate": {
      const r = event.request;
      if (entry.status === "complete" && ["goals.pause", "goals.resume"].includes(r.action))
        return { entry, directive: "noop" };
      if (!event.afterObservation && mayHaveCompleted(entry, r))
        return { entry, directive: "observe" };
      if (event.observed?.status === "complete") {
        if (entry.child?.backend === "pi-auto")
          throw new Error("Pi Auto saved Goal completion is host-owned");
        return { entry, directive: "complete" };
      }
      if (
        r.action === "goals.pause" &&
        entry.status !== "active" &&
        !isFinalGoalStatus(entry.status)
      )
        return { entry, directive: "noop" };
      if (
        isFinalGoalStatus(entry.status) &&
        !["goals.reference", "goals.blocker.clear"].includes(r.action)
      )
        throw new Error("Goal is terminal");
      return { entry, directive: "apply" };
    }
    case "entry-revised":
      if (event.action !== "goals.tasks" || event.briefChanged) bumpPolicyRevision(entry);
      entry.revision++;
      break;
    case "child-completed":
      applyObservedFields(entry, event.observed, OBSERVED_FIELDS);
      mergeObservedMetadata(entry, event.observed);
      entry.waiting = null;
      bumpPolicyRevision(entry);
      entry.revision++;
      break;
    case "pause-observed":
      if (event.observed) {
        applyObservedFields(entry, event.observed, PAUSE_OBSERVED_FIELDS);
        mergeObservedMetadata(entry, event.observed);
      }
      break;
    case "answer-prepare": {
      const r = event.request;
      const question = entry.story?.questions?.find((q) => q.id === r.questionId);
      if (
        !(
          entry.status === "active" &&
          entry.child &&
          event.available &&
          question &&
          question.status === "pending" &&
          question.revision === r.questionRevision &&
          question.workerEpoch === r.workerEpoch &&
          r.answer &&
          validInteractionAnswer(question.request, r.answer)
        )
      )
        throw new Error("Goal question changed or is unavailable");
      return {
        entry,
        reply: {
          questionId: question.id,
          questionRevision: question.revision,
          workerEpoch: question.workerEpoch,
          answer: r.answer!,
        },
      };
    }
    case "answer-receipt":
      if (!event.observed.story) throw new Error("Goal answer receipt is missing");
      mergeObservedMetadata(entry, event.observed);
      break;
    case "completion-prepare": {
      const r = event.request;
      // Only the owner completes a landed Pi Auto Goal, after its PRs merged with green CI.
      const landed = r.landing === true && entry.child?.backend === "pi-auto";
      if (entry.status === "active" && !landed)
        throw new Error(
          r.userOverride === true
            ? "Pause the goal before marking it complete"
            : "The coordinator is still working on this goal and completes it itself.\n" +
                "Wait for its completion notice. Pause the goal only if the user asks.",
        );
      if (r.user_authorized !== true && !landed)
        throw new Error("Parent completion requires fresh explicit user authorization");
      const summary = typeof r.summary === "string" ? r.summary.trim() : "";
      const rejection = completionSummaryRejection(summary);
      if (rejection) throw new Error(`Goal completion rejected: ${rejection}`);
      if (r.userOverride !== true) {
        verifiedTaskEvidence(entry, r);
        if (entry.child?.backend !== "pi-auto") applyMergeGate(entry, r.checkedPrs);
      }
      if (entry.child && !event.canVerify)
        throw new Error("Cannot complete until exact owned child stop is verified");
      return { entry, verify: !!entry.child };
    }
    case "completion-commit": {
      const r = event.request;
      const verified =
        r.userOverride === true
          ? new Map(
              entry.tasks
                .filter((t) => t.status !== "completed")
                .map((t) => [t.id, "Marked complete by the user."]),
            )
          : verifiedTaskEvidence(entry, r);
      let storyIndex = 0;
      for (const task of entry.tasks) {
        if (!verified.has(task.id)) continue;
        task.status = "completed";
        const story = (entry.story ??= emptyGoalStory());
        const text =
          r.userOverride === true
            ? verified.get(task.id)!
            : `Parent verified: ${verified.get(task.id)}`;
        const storyId = event.storyIds[storyIndex++];
        if (!storyId) throw new Error("Missing goal event identity");
        recordGoalEvent(story, "task", text, task.id, event.now, "completed", storyId);
      }
      entry.status = nextStatus(entry, "complete");
      entry.summary = typeof r.summary === "string" ? r.summary.trim() : "";
      entry.waiting = null;
      if (entry.diagnostics) entry.diagnostics.waitDeadline = null;
      break;
    }
    case "clear-prepare":
      if (entry.status === "active") throw new Error("Pause child before clearing goal");
      if (event.pendingIntent) {
        const intent = event.pendingIntent;
        if (
          intent.action !== "goals.start" ||
          intent.entryId !== entry.id ||
          !intent.requestId ||
          !Number.isSafeInteger(intent.expectedEntryRevision) ||
          intent.expectedEntryRevision < 1 ||
          intent.expectedEntryRevision > entry.revision ||
          intent.previousChild !== null ||
          typeof intent.writerEpoch !== "string" ||
          !intent.writerEpoch ||
          entry.child?.backend !== "pi-auto"
        )
          throw new Error("Only a failed Pi Auto Start can be cleared this way");
        if (!event.canVerifyClearable)
          throw new Error("Pi cannot check this failed Pi Auto Start for Clear");
        return { entry, clearOnly: true };
      }
      if (entry.child && !event.canVerify)
        throw new Error("Cannot clear until owned child stop is verified");
      return { entry, verify: !!entry.child };
    case "clear-commit":
      entry.status = nextStatus(entry, "cleared");
      break;
    case "limits-prepare": {
      const r = event.request;
      if (r.tokenBudget === undefined || r.continuationLimits === undefined)
        throw new Error("Explicit limit policy required");
      entry.tokenBudget = r.tokenBudget === null ? null : budget(r.tokenBudget)!;
      validateGoalLimitOverrides(r.continuationLimits);
      entry.continuationLimits = structuredClone(r.continuationLimits);
      if (entry.child && !event.available) throw new Error("Worker does not support limit editing");
      return { entry, verify: !!entry.child };
    }
    case "reference-prepare":
      if (!entry.child || !event.available || (entry.review?.length ?? 0) >= 16)
        throw new Error("Review registration unavailable or full");
      break;
    case "reference-receipt":
      validateGoalReview([event.reference], entry.id);
      if (!belongsToAttempt(event.reference, entry.child))
        throw new Error("Review attempt changed");
      (entry.review ??= []).push(structuredClone(event.reference));
      break;
  }
  return { entry };
}
