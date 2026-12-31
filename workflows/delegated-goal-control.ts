import type {
  DelegatedGoalEntry,
  DelegatedGoalRequest,
  DelegatedGoalObservation,
  DelegatedGoalIntent,
} from "./delegated-goal-contract.ts";
import type { GoalQuestionReply } from "./goal-story-contract.ts";
import type { GoalReviewReference } from "./goal-review-contract.ts";
import { emptyGoalStory } from "./goal-story-machine.ts";
import { recordGoalEvent } from "./goal-story-updates.ts";
import { validInteractionAnswer } from "../shared/task-interactions.ts";
import {
  completionSummaryRejection,
  MAX_COMPLETION_SUMMARY_LENGTH,
} from "./goal/completion-summary.ts";
import { validateGoalReview } from "./goal-review.ts";
import { validateGoalLimitOverrides } from "../shared/delegated-goal-policy.ts";
import { isFinalGoalStatus } from "../shared/goal-model.ts";
import {
  verifiedTaskEvidence,
  MAX_SUMMARY_LENGTH,
  applyMergeGate,
  nextStatus,
  mergeObservedMetadata,
  applyObservedFields,
  OBSERVED_FIELDS,
  PAUSE_OBSERVED_FIELDS,
  belongsToAttempt,
  budget,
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
      entry.revision++;
      break;
    case "child-completed":
      applyObservedFields(entry, event.observed, OBSERVED_FIELDS);
      mergeObservedMetadata(entry, event.observed);
      entry.waiting = null;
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
      if (entry.status === "active")
        throw new Error(
          r.userOverride === true
            ? "Pause the goal before marking it complete"
            : "The coordinator is still working on this goal and completes it itself.\n" +
                "Wait for its completion notice. Pause the goal only if the user asks.",
        );
      if (r.source === "host-merge") {
        if (entry.child?.backend !== "pi-auto" || entry.tasks.some((t) => t.status !== "completed"))
          throw new Error(
            "Host merge completion requires a Pi Auto Goal with a finished checklist",
          );
      } else if (r.user_authorized !== true)
        throw new Error("Parent completion requires fresh explicit user authorization");
      const summary = typeof r.summary === "string" ? r.summary.trim() : "";
      const rejection = r.ownerOverrideReason
        ? !summary || summary.length > MAX_COMPLETION_SUMMARY_LENGTH
          ? "Supply a non-empty bounded closure summary"
          : undefined
        : completionSummaryRejection(summary);
      if (rejection) throw new Error(`Goal completion rejected: ${rejection}`);
      if (r.userOverride !== true) {
        verifiedTaskEvidence(entry, r);
        if (entry.child?.backend !== "pi-auto" || r.ownerOverrideReason)
          applyMergeGate(entry, r.checkedPrs, !!r.ownerOverrideReason);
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
        const evidence = verified.get(task.id);
        if (!evidence && (!r.ownerOverrideReason || task.status === "completed")) continue;
        if (evidence) task.status = "completed";
        const story = (entry.story ??= emptyGoalStory());
        const text = evidence
          ? r.userOverride === true
            ? evidence
            : `Parent verified: ${evidence}`
          : `Left open: ${r.ownerOverrideReason}`;
        const storyId = event.storyIds[storyIndex++];
        if (!storyId) throw new Error("Missing goal event identity");
        recordGoalEvent(story, "task", text, task.id, event.now, task.status, storyId);
      }
      entry.status = nextStatus(entry, "complete");
      const summary = r.ownerOverrideReason
        ? `Owner override. ${r.ownerOverrideReason}\n${r.summary!.trim().slice(0, 2000)}`
        : r.summary!.trim();
      const leftOpen = r.ownerOverrideReason
        ? [
            ...entry.tasks.flatMap((task, index) =>
              task.status === "completed" ? [] : [`Left open task ${index + 1}. ${task.text}`],
            ),
            ...(entry.checks ?? []).flatMap((check, index) =>
              check.verdict === "ok" ? [] : [`Left open PR ${index + 1}. ${entry.prs![index].url}`],
            ),
          ]
        : [];
      const itemLimit = Math.floor((MAX_SUMMARY_LENGTH - summary.length) / (leftOpen.length + 1));
      entry.summary = [summary, ...leftOpen.map((item) => item.slice(0, itemLimit))].join("\n");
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
