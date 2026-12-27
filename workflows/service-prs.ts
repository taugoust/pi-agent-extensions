import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import {
  validateDelegatedGoals,
  type DelegatedGoalEntry,
  type DelegatedGoalExecutor,
  type DelegatedGoalRegistry,
} from "./delegated-goals.ts";
import type { TaskwarriorGoalBackend } from "./taskwarrior-goal-backend.ts";
import { savedGoalPrNotificationToolCallId } from "./saved-goal-notifications.ts";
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

function truncateServiceTextUtf8(text: string, maxBytes: number): string {
  let result = "";
  for (const character of text) {
    if (Buffer.byteLength(result + character) > maxBytes) break;
    result += character;
  }
  return result;
}

type SavedEntry = DelegatedGoalEntry;
export function createWorkflowPrTracking(
  pi: ExtensionAPI,
  context: () => ExtensionContext,
  lifetime: RuntimeLifetime,
  sessionId: string,
  serviceEpoch: string,
  delegated: DelegatedGoalRegistry,
  delegatedStore: TaskwarriorGoalBackend,
  childExecutor: () => DelegatedGoalExecutor,
  current: () => void,
) {
  let notice: string | null = null;
  const savedPrOwners = new Map<string, Set<string>>();
  const savedPrWatchers = new PrWatchers(
    (ref, event) => processSavedPrEvent(ref, event, 0),
    () => lifetime,
  );
  const savedPrRetries = new Map<string, () => Promise<void>>();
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
    if (attempt > 3 || savedPrRetries.has(ref)) return;
    const delays = [1_000, 5_000, 15_000];
    const delay = delays[Math.min(attempt - 1, delays.length - 1)];
    const cancel = lifetime.after("saved-pr-retry", delay, () => {
      savedPrRetries.delete(ref);
      return processSavedPrEvent(ref, event, attempt);
    });
    savedPrRetries.set(ref, cancel);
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
              ).completeMergedWorktree(context(), pr, entry.id, true, current, lifetime.signal)
            : undefined;
        current();
        const notificationId = savedGoalPrNotificationToolCallId(
          entry.id,
          ref,
          JSON.stringify([eventId, pr.state, pr.ci, pr.headSha ?? null]),
        );
        const parentMessage = truncateServiceTextUtf8(
          [
            `Pi Auto Goal ${entry.id}: PR ${ref} reported ${event.event}; host check ` +
              `${pr.state}, CI ${pr.ci ?? "unknown"}. Review the saved Goal; ` +
              "the worker was not resumed.",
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
        pi.events.emit("workflows:saved-goal-pr-event", {
          entryId: entry.id,
          goalId: entry.id,
          ref,
          event: structuredClone(event),
          pr: structuredClone(pr),
          check: structuredClone(gate),
          ...(worktreeResult ? { worktree: worktreeResult } : {}),
        });
        if (context().hasUI)
          context().ui.notify(`Saved Goal ${entry.id} PR event: ${event.event} (${ref})`, "info");
        if (entry.status === "active" && event.event !== "error") {
          const executor = childExecutor();
          await executor.prEvent?.(entry, ref, event);
        }
      }
      void savedPrRetries.get(ref)?.();
      savedPrRetries.delete(ref);
    } catch (error) {
      if (lifetime.closed) return;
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
  async function verifyCompletion(entry: Readonly<DelegatedGoalEntry>) {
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
        if (!executor.verifyPublishedPr) throw new Error("Host PR commit binding is unavailable");
        await executor.verifyPublishedPr(entry, pr);
      },
    );
    return {
      requiresPrs: verification.requiresPrs,
      requiredPrs: verification.requiredPrs,
      hostChecks: fresh.checks,
      hostPrs: fresh.prs,
    };
  }
  async function registerPr(entry: Readonly<DelegatedGoalEntry>, ref: string) {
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
  /** Internal read-only PR provenance. Not an RPC action or physical cleanup proof. */
  async function savedGoalPrCleanupRevision(binding: {
    sessionId: string;
    serviceEpoch: string;
    entryId: string;
    ref: string;
    expectedRevision?: number;
  }): Promise<number | undefined> {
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
  }
  return {
    sync: syncSavedPrWatchers,
    verifyCompletion,
    registerPr,
    completionPrChecks,
    checkedSavedPrs,
    savedGoalPrCleanupRevision,
    get notice() {
      return notice;
    },
    clearNotice() {
      notice = null;
    },
  };
}
