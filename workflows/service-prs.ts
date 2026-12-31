import { createHash, randomUUID } from "node:crypto";
import type { GoalCheck, GoalPr, PrEvent } from "../shared/goal-state.ts";
import type { DelegatedGoalEntry, DelegatedGoalExecutor } from "./delegated-goal-contract.ts";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import { type DelegatedGoalRegistry } from "./delegated-goals.ts";
import { savedGoalPrNotificationToolCallId } from "./saved-goal-notifications.ts";
import { PI_AUTO_HOST_PR_STATUSES, verifyHostPrCompletion } from "./goal/host-publication-gate.ts";
import {
  checkPr,
  gateResult,
  openPrRefs,
  parsePrRef,
  prFromCheck,
  PrWatchers,
} from "./goal/prs.ts";

function truncateServiceTextUtf8(text: string, maxBytes: number): string {
  let result = "";
  for (const character of text) {
    if (Buffer.byteLength(result + character) > maxBytes) break;
    result += character;
  }
  return result;
}

export function createWorkflowPrTracking(
  pi: ExtensionAPI,
  context: () => ExtensionContext,
  lifetime: RuntimeLifetime,
  delegated: DelegatedGoalRegistry,
  childExecutor: () => DelegatedGoalExecutor,
  current: () => void,
  notice: { value: string | null },
) {
  const savedPrWatchers = new PrWatchers(
    async (ref, event) => {
      await processSavedPrEvent(ref, event);
      await recoverSavedPrFailures(ref, event.watchEventId);
    },
    () => lifetime,
  );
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
  async function processSavedPrEvent(ref: string, event: PrEvent) {
    const eventId =
      event.watchEventId ?? createHash("sha256").update(JSON.stringify(event)).digest("hex");
    if (!SAVED_PR_EVENTS.has(event.event)) return;
    const before = delegated
      .snapshot()
      .entries.filter(
        (entry) =>
          entry.child?.backend === "pi-auto" &&
          ["active", ...PI_AUTO_HOST_PR_STATUSES].includes(entry.status) &&
          entry.hostPrs?.some((pr) => pr.ref === ref),
      );
    if (!before.length) return;
    const owners = before.map((entry) => entry.id);
    try {
      const check = await checkPr(ref, true, lifetime.signal);
      current();
      const existing = before.flatMap((entry) => entry.hostPrs ?? []).find((pr) => pr.ref === ref);
      const pr = prFromCheck(ref, check, existing);
      const gate = gateResult(ref, check);
      const updated = await delegated.recordHostPr(ref, pr, gate);
      current();
      syncSavedPrWatchers();
      for (let entry of updated.entries.filter((candidate) => owners.includes(candidate.id))) {
        if (!entry.child || entry.child.backend !== "pi-auto") continue;
        const worktreeResult =
          event.event === "merged"
            ? await (
                await import("./goal/pr-tool.ts")
              ).completeMergedWorktree(context(), pr, entry.id, true, current, lifetime.signal)
            : undefined;
        current();
        if (
          ["merged", "ci-green"].includes(event.event) &&
          entry.hostPrs?.every((pr) => pr.state === "merged" && pr.ci === "green") &&
          entry.tasks.every((task) => task.status === "completed")
        ) {
          await delegated.refresh();
          const fresh = delegated
            .snapshot()
            .entries.find((candidate) => candidate.id === entry.id)!;
          const completed = await delegated.mutate(
            delegated.sessionId,
            {
              action: "goals.complete",
              requestId: randomUUID(),
              expectedGoalId: entry.id,
              expectedEntryRevision: fresh.revision,
              summary: "All host PRs are merged with green CI and the saved checklist is complete.",
            },
            undefined,
            "host-merge",
          );
          entry = completed.entries.find((candidate) => candidate.id === entry.id)!;
          syncSavedPrWatchers();
        }
        const notificationId = savedGoalPrNotificationToolCallId(entry.id, ref, eventId);
        const parentMessage = truncateServiceTextUtf8(
          [
            entry.status === "complete"
              ? `Pi Auto Goal ${entry.id} completed. All host PRs merged with green CI.`
              : `Pi Auto Goal ${entry.id}: PR ${ref} reported ${event.event}; host check ` +
                `${pr.state}, CI ${pr.ci ?? "unknown"}. Review the saved Goal; ` +
                "the worker was not resumed.",
            worktreeResult,
          ]
            .filter(Boolean)
            .join(" "),
          900,
        );
        const { notifyParent } = await import("../shared/quiet-state.ts");
        const notification = notifyParent(
          delegated.sessionId,
          entry.child!.childId,
          notificationId,
          {
            message: parentMessage,
            requires_guidance: entry.status !== "complete",
          },
        );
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
      await delegated.clearHostPrFailure(ref, eventId);
    } catch (error) {
      if (lifetime.closed) return;
      const reason = error instanceof Error ? error.message : String(error);
      notice.value = `Saved Goal PR watch retained for recovery: ${reason.slice(0, 800)}`;
      await delegated.recordHostPrFailure(ref, event.event, reason, eventId);
    }
  }
  async function recoverSavedPrFailures(excludeRef?: string, excludeEventId?: string) {
    const failures = new Map<string, PrEvent & Required<Pick<PrEvent, "pr">>>();
    for (const entry of delegated.snapshot().entries) {
      for (const failure of entry.hostPrFailures ?? []) {
        if (failure.ref === excludeRef && failure.eventId === excludeEventId) continue;
        const key = JSON.stringify([failure.ref, failure.eventId]);
        failures.set(key, {
          event: failure.event,
          pr: failure.ref,
          watchEventId: failure.eventId,
        });
      }
    }
    for (const event of failures.values()) await processSavedPrEvent(event.pr, event);
  }
  function syncSavedPrWatchers() {
    const refs = new Set<string>();
    for (const entry of delegated.snapshot().entries) {
      if (
        entry.child?.backend !== "pi-auto" ||
        !["active", ...PI_AUTO_HOST_PR_STATUSES].includes(entry.status)
      )
        continue;
      for (const ref of openPrRefs(entry.hostPrs)) {
        refs.add(ref);
      }
    }
    savedPrWatchers.sync([...refs]);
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
  return {
    sync: syncSavedPrWatchers,
    recover: recoverSavedPrFailures,
    async verifyCompletion(entry: Readonly<DelegatedGoalEntry>) {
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
    },
    async registerPr(entry: Readonly<DelegatedGoalEntry>, ref: string) {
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
    /** The merge gate's checks for completing a saved goal with recorded PRs. */
    async completionPrChecks(entry: DelegatedGoalEntry, signal?: AbortSignal) {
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
    },
    checkedSavedPrs,
  };
}
