import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { goalSessionBranch } from "../../shared/goal-session-state.ts";
import {
  checkPr,
  gateResult,
  MAX_GOAL_PRS,
  parsePrRef,
  prFromCheck,
  type GoalPr,
  type PrCheck,
  type PrEvent,
  withHead,
} from "./prs.ts";
import { step } from "./pr-record-machine.ts";
import { step as lifecycleStep } from "../../shared/goal-lifecycle-machine.ts";
import type {
  CompletionQueryEvent,
  CompletionQueryResultFor,
} from "../../shared/goal-completion-policy.ts";
import type { GoalRuntime, StatusContext } from "./runtime.js";
import { ownedWorktrees, worktreeGit } from "../../shared/subagent-worktrees.ts";
import { findMergedPrWorktree } from "./merged-pr-worktree.ts";
import {
  currentOwnerWorktreeSafety,
  ownedWorktreeCompletionHost,
  type CompletionContext,
} from "../../shared/worktree-completion-host.ts";
import {
  cleanupCompletedWorktree,
  markWorktreeComplete,
  requestMergedPrCleanup,
} from "../../shared/worktree-completion.ts";

export const GOAL_PR_EVENT_MESSAGE_TYPE = "goal-pr-event";

const DESCRIPTION = [
  "Record a pull or merge request this goal produced, as host/owner/repo#number or its URL.",
  "The goal can only complete once all its PRs are merged with green CI.",
  "While the goal waits, you are woken when a PR gets a review, comment, push, CI result, merge " +
    "or close.",
  "When a PR merges, the worktree it came from is completed and cleaned up.",
  "Set remove to true to drop a PR recorded by mistake.",
].join(" ");

const describe = (pr: GoalPr) => `${pr.title ? `"${pr.title}" ` : ""}${pr.url}`;

function completionQuery<E extends CompletionQueryEvent>(event: E): CompletionQueryResultFor<E> {
  return lifecycleStep(undefined, {
    type: "completion_query",
    event,
  }) as CompletionQueryResultFor<E>;
}

/** The merge gate: every PR merged with green CI. Returns why not, or undefined. */
export async function unmergedPrs(
  runtime: GoalRuntime,
  ctx: StatusContext | undefined,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const goal = runtime.activeGoal;
  if (!goal?.prs?.length) return undefined;
  const results: Array<{ pr: GoalPr; check: PrCheck }> = [];
  for (const pr of goal.prs) {
    const check = await checkPr(pr.ref, true, signal);
    results.push({ pr: prFromCheck(pr.ref, check, pr), check });
  }
  // Keep what the check saw, so the goal and the UI show current state.
  const current = runtime.activeGoal;
  if (current?.id === goal.id) {
    const checked = new Map(results.map((result) => [result.pr.ref, result]));
    const prs = (current.prs ?? []).map((candidate) => checked.get(candidate.ref)?.pr ?? candidate);
    const checks = prs.flatMap((pr) => {
      const result = checked.get(pr.ref);
      return result ? [gateResult(result.pr.ref, result.check)] : [];
    });
    runtime.activeGoal = { ...current, prs, checks };
    runtime.persistGoal(runtime.activeGoal);
  }
  for (const { pr } of results) {
    const currentGoal = runtime.activeGoal;
    if (
      pr.state === "merged" &&
      currentGoal?.id === goal.id &&
      currentGoal.status === "active" &&
      currentGoal.prs?.some((candidate) => candidate.ref === pr.ref && candidate.state === "merged")
    ) {
      await completeMergedWorktree(
        ctx,
        pr,
        goal.id,
        true,
        ctx ? runtime.mergedWorktreeGuard?.(ctx) : undefined,
        ctx ? runtime.mergedWorktreeSignal?.() : undefined,
      );
    }
  }

  const result = completionQuery({
    type: "pr_gate",
    observations: results.map(({ pr, check }) => ({
      title: pr.title,
      url: pr.url,
      verdict: check.verdict,
      state: check.state,
      ci: check.ci,
    })),
  });
  return result.type === "pr_gate_result" ? result.rejection : undefined;
}

/** Complete and clean up the coordinator's worktree that a merged PR came from.
 * Returns what happened, for the wake message. All cleanup safeguards still apply. */
export async function completeMergedWorktree(
  ctx: StatusContext | undefined,
  pr: GoalPr,
  goalId?: string,
  cleanupAllowed = true,
  guard: () => void = () => {},
  signal?: AbortSignal,
): Promise<string | undefined> {
  const context = ctx as unknown as CompletionContext | undefined;
  if (!pr.branch || !context?.sessionManager) return undefined;
  try {
    guard();
    const owner = context.sessionManager.getSessionId();
    const worktree = await findMergedPrWorktree(
      await ownedWorktrees(owner),
      pr,
      readFetchRemoteUrls,
    );
    if (!worktree || !goalId) return undefined;
    const parsed = parsePrRef(pr.ref);
    const binding: SavedCleanupBinding = {};
    const permissionGuard = async () => {
      if (!(await mergedPrCleanupStillAuthorized(ctx!, goalId, parsed.ref, binding)))
        throw new Error("Merged PR cleanup is no longer authorized by the recorded Goal");
    };
    await permissionGuard();
    const host = ownedWorktreeCompletionHost(
      context,
      (record) => currentOwnerWorktreeSafety(context, record),
      signal,
      guard,
      undefined,
      [],
      [],
      undefined,
      permissionGuard,
    );
    await markWorktreeComplete(host, worktree.taskId, `PR merged: ${pr.url}`);
    guard();
    await requestMergedPrCleanup(host, worktree.taskId, {
      goalId,
      ref: parsed.ref,
      repository: parsed.repo,
      branch: pr.branch ?? worktree.branch,
      ...(pr.head ? { head: pr.head } : {}),
    });
    if (!cleanupAllowed)
      return (
        `Its worktree ${worktree.path} is marked complete. ` +
        `Cleanup is deferred while the goal is stopped.`
      );
    const result = await cleanupCompletedWorktree(host, worktree.taskId);
    guard();
    return result.blockedReason
      ? `Its worktree ${worktree.path} is marked complete, but cleanup is blocked: ` +
          `${result.blockedReason}`
      : `Its worktree ${worktree.path} is cleaned up.`;
  } catch (error) {
    return (
      `Its worktree could not be completed: ` +
      `${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/** The PR with the head it merged at, read again from the forge. The stored head may miss a
 * push made before the watch started. If the forge can't be read, the head is unknown. */
async function withMergedHead(pr: GoalPr, signal?: AbortSignal): Promise<GoalPr> {
  try {
    const check = await checkPr(pr.ref, false, signal);
    return withHead(pr, check.head);
  } catch {
    return withHead(pr, undefined);
  }
}

async function retryPendingMergedWorktrees(
  ctx: StatusContext,
  guard: () => void,
  signal: AbortSignal,
) {
  const context = ctx as unknown as CompletionContext;
  if (!context.sessionManager) return;
  const owner = context.sessionManager.getSessionId();
  guard();
  const records = await ownedWorktrees(owner);
  guard();
  for (const record of records) {
    const intent = record.completion?.mergedPr;
    if (!intent || record.completion?.phase === "cleaned") continue;
    const binding: SavedCleanupBinding = {};
    if (!(await mergedPrCleanupStillAuthorized(ctx, intent.goalId, intent.ref, binding))) continue;
    guard();
    let parsed: ReturnType<typeof parsePrRef>;
    try {
      parsed = parsePrRef(intent.ref);
    } catch {
      continue;
    }
    if (parsed.repo !== intent.repository || record.branch !== intent.branch) continue;
    const pr: GoalPr = {
      ref: parsed.ref,
      url: `https://${parsed.repo}/pull/${parsed.number}`,
      branch: intent.branch,
      state: "merged",
      ci: "green",
      checkedAt: 0,
    };
    const matched = await findMergedPrWorktree([record], pr, readFetchRemoteUrls);
    guard();
    if (!matched) continue;
    const permissionGuard = async () => {
      if (!(await mergedPrCleanupStillAuthorized(ctx, intent.goalId, intent.ref, binding)))
        throw new Error("Merged PR cleanup is no longer authorized by the recorded Goal");
    };
    const host = ownedWorktreeCompletionHost(
      context,
      (owned) => currentOwnerWorktreeSafety(context, owned),
      signal,
      guard,
      undefined,
      [],
      [],
      undefined,
      permissionGuard,
    );
    await cleanupCompletedWorktree(host, record.taskId);
    guard();
  }
}

type SavedCleanupBinding = { service?: object; revision?: number };

async function mergedPrCleanupStillAuthorized(
  ctx: StatusContext,
  goalId: string,
  ref: string,
  binding: SavedCleanupBinding,
): Promise<boolean> {
  const session = ctx.sessionManager as
    | { getSessionId?: () => string; getBranch?: () => any[]; getEntries?: () => any[] }
    | undefined;
  if (!session) return false;
  const entries = goalSessionBranch(session);
  const states = entries.filter(
    (entry) => entry?.type === "custom" && entry.customType === "goal-state",
  );
  const index = states.findLastIndex((entry) => entry.data?.goal?.id === goalId);
  if (index < 0) {
    // Saved pi-auto Goals never activate a main-pi Goal or write goal-state.
    // Their independently owned host checkouts still use this same guarded cleanup.
    try {
      const service = (globalThis as any).__paeWorkflowsV1;
      if (
        service?.protocol !== 1 ||
        service.sessionId !== session.getSessionId?.() ||
        typeof service.savedGoalPrCleanupRevision !== "function" ||
        (binding.service !== undefined && binding.service !== service)
      )
        return false;
      const revision = service.savedGoalPrCleanupRevision({
        sessionId: session.getSessionId?.(),
        serviceEpoch: service.serviceEpoch,
        entryId: goalId,
        ref,
        expectedRevision: binding.revision,
      });
      if (!Number.isSafeInteger(revision) || revision < 1) return false;
      binding.service = service;
      binding.revision = revision;
      return true;
    } catch {
      return false;
    }
  }
  if (clearedAfterGoal(states, index, goalId)) return false;
  const goal = states[index].data.goal;
  if (goal.status !== "active" && goal.status !== "complete") return false;
  return goal.prs?.some((pr: GoalPr) => pr.ref === ref && pr.state === "merged") ?? false;
}

function clearedAfterGoal(states: any[], goalIndex: number, goalId: string): boolean {
  for (let index = goalIndex + 1; index < states.length; index++) {
    if (states[index].data?.goal !== null) continue;
    const previousGoal = states
      .slice(0, index)
      .findLast((entry) => entry.data?.goal && typeof entry.data.goal.id === "string")?.data.goal;
    if (previousGoal?.id === goalId) return true;
  }
  return false;
}

async function readFetchRemoteUrls(repository: string): Promise<string[]> {
  const remotes = (await worktreeGit(["remote"], repository)).trim();
  if (!remotes) return [];
  const urls = await Promise.all(
    remotes
      .split("\n")
      .filter(Boolean)
      .map((remote) => worktreeGit(["remote", "get-url", "--all", remote], repository)),
  );
  return urls.flatMap((output) => output.split("\n").filter(Boolean));
}

function eventSummary(pr: GoalPr, event: PrEvent): string {
  switch (event.event) {
    case "merged":
      return `${describe(pr)} was merged.`;
    case "closed":
      return (
        `${describe(pr)} was closed without merging. Report the goal blocked with ` +
        `goal_blocked unless the user wants otherwise.`
      );
    case "review":
      return `${describe(pr)} got a review (${String(event.state ?? "unknown")}).`;
    case "comment":
      return `${describe(pr)} got ${Number(event.new ?? 1)} new comment(s).`;
    case "push":
      return `${describe(pr)} got a new push.`;
    case "ci-green":
      return `CI passed on ${describe(pr)}.`;
    case "ci-failed": {
      const nixbot = event.nixbot as { failed_attrs?: string[]; logs?: string } | undefined;
      const attrs = nixbot?.failed_attrs?.length
        ? ` Failed nixbot attributes: ${nixbot.failed_attrs.join(", ")}. Logs: ${nixbot.logs}.`
        : "";
      return `CI failed on ${describe(pr)}.${attrs}`;
    }
    default:
      return `${describe(pr)}: ${event.event}.`;
  }
}

export function registerGoalPrTool(pi: ExtensionAPI, runtime: GoalRuntime) {
  let retryInFlight: Promise<void> | undefined;
  let pendingRetry: { ctx: StatusContext; guard: () => void; signal: AbortSignal } | undefined;
  const startRetryLoop = () => {
    retryInFlight = (async () => {
      while (pendingRetry) {
        const request = pendingRetry;
        pendingRetry = undefined;
        await retryPendingMergedWorktrees(request.ctx, request.guard, request.signal);
      }
    })().finally(() => {
      retryInFlight = undefined;
      if (pendingRetry) void startRetryLoop().catch(() => undefined);
    });
    return retryInFlight;
  };
  runtime.retryMergedWorktrees = (ctx, guard, signal) => {
    pendingRetry = { ctx, guard, signal };
    return retryInFlight ?? startRetryLoop();
  };

  // Every PR of a blocked goal merged. Complete it through the same checks as goal_manage
  // complete: the live merge gate and finished tasks. Otherwise it stays blocked.
  runtime.onBlockedGoalPrsMerged = (ctx) => {
    const goal = runtime.activeGoal;
    if (!ctx?.sessionManager || goal?.status !== "blocked") return;
    void (async () => {
      const { completeVerifiedGoal, sameGoalCompletionState } = await import("./completion.js");
      if (await unmergedPrs(runtime, ctx).catch(() => "unchecked")) return;
      const current = runtime.activeGoal;
      if (current?.status !== "blocked" || !sameGoalCompletionState(goal, current)) return;
      completeVerifiedGoal(
        runtime,
        ctx as Parameters<typeof completeVerifiedGoal>[1],
        current,
        "Every recorded PR was merged with green CI.",
      );
      runtime.ensureInactiveGoalContextContract(ctx);
    })().catch(() => undefined);
  };

  runtime.onPrEvent = (ctx, pr, event) => {
    void (async () => {
      try {
        const goal = runtime.activeGoal;
        const goalId = goal?.id;
        const cleanupAllowed = goal?.status === "active" || goal?.status === "complete";
        const guard = ctx ? runtime.mergedWorktreeGuard?.(ctx) : undefined;
        const signal = ctx ? runtime.mergedWorktreeSignal?.() : undefined;
        const worktree =
          event.event === "merged" && !runtime.hostOwnedPublication
            ? await completeMergedWorktree(
                ctx,
                await withMergedHead(pr, signal),
                goalId,
                cleanupAllowed,
                guard,
                signal,
              )
            : undefined;
        guard?.();
        const content = [
          eventSummary(pr, event),
          worktree,
          "Check the PR with forge (see the forge-pr skill) and continue the goal.",
        ]
          .filter(Boolean)
          .join(" ");
        pi.sendMessage(
          {
            customType: GOAL_PR_EVENT_MESSAGE_TYPE,
            content,
            display: true,
            details: { ref: pr.ref, event },
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      } catch {
        try {
          if (ctx) runtime.mergedWorktreeGuard?.(ctx)?.();
        } catch {
          return;
        }
        pi.sendMessage(
          {
            customType: GOAL_PR_EVENT_MESSAGE_TYPE,
            content: eventSummary(pr, event),
            display: true,
            details: { ref: pr.ref, event },
          },
          { deliverAs: "followUp", triggerTurn: true },
        );
      }
    })();
  };

  pi.registerTool(
    defineTool({
      name: "goal_pr",
      label: "Goal PR",
      executionMode: "sequential",
      description: DESCRIPTION,
      parameters: Type.Object(
        {
          pr: Type.String({
            minLength: 1,
            maxLength: 512,
            description: "host/owner/repo#number or the PR URL.",
          }),
          remove: Type.Optional(Type.Boolean()),
        },
        { additionalProperties: false },
      ),
      async execute(_toolCallId, params, signal) {
        const goal = runtime.activeGoal;
        if (!goal) throw new Error("No current goal");
        const { ref } = parsePrRef(params.pr);
        const prs = goal.prs ?? [];
        if (params.remove) {
          const dropped = step({ prs }, { type: "drop", ref });
          if (!dropped.accepted) throw new Error(`${ref} is not recorded on this goal`);
          const command = gateResult(ref, { verdict: "pending", pr: "", state: "open" }).command;
          runtime.activeGoal = {
            ...goal,
            prs: dropped.state.prs,
            checks: goal.checks?.filter((check) => check.command !== command),
          };
          runtime.persistGoal(runtime.activeGoal);
          return {
            content: [{ type: "text", text: `Removed ${ref} from the goal.` }],
            details: { prs: runtime.activeGoal.prs },
          };
        }
        if (prs.length >= MAX_GOAL_PRS && !prs.some((pr) => pr.ref === ref))
          throw new Error(`A goal can record at most ${MAX_GOAL_PRS} PRs`);
        const previous = prs.find((pr) => pr.ref === ref);
        // Run the merge gate right away, so its condition shows before completion is tried.
        const check = await checkPr(ref, true, signal);
        const pr = prFromCheck(ref, check, previous);
        const current = runtime.activeGoal;
        if (current?.id !== goal.id)
          throw new Error("The goal changed while the PR was being checked");
        const recorded = step({ prs }, { type: "record", ref, check, at: pr.checkedAt });
        if (!recorded.accepted) throw new Error(recorded.reason);
        const next = recorded.state.prs;
        const gate = gateResult(ref, check);
        const checks = [
          ...(current.checks ?? []).filter((item) => item.command !== gate.command),
          gate,
        ];
        runtime.activeGoal = { ...current, prs: next, checks };
        runtime.persistGoal(runtime.activeGoal);
        return {
          content: [
            {
              type: "text",
              text:
                `Recorded ${describe(pr)} (${pr.state}). The goal completes once its PRs are ` +
                `merged with green CI.`,
            },
          ],
          details: { prs: next },
        };
      },
    }),
  );
}
