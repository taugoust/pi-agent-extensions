import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { GoalRuntime } from "./goal/runtime.js";
import { goalSessionBranch } from "../shared/goal-session-state.ts";
import type { GoalCommandController } from "./goal/commands.js";
import type { DelegatedGoalEntry } from "./delegated-goal-contract.ts";
import type { PrEvent } from "../shared/goal-state.ts";
import { readGoalTasks, writeProgress } from "../shared/goal-progress.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { TaskwarriorGoalBackend } from "./taskwarrior-goal-backend.ts";
import { createGoalStoryRecorder, GOAL_STORY_ENTRY } from "./goal-story-recorder.ts";
import type { SubGoal } from "./goal-subgoals.ts";
import {
  BINDING,
  initialState,
  step,
  type Event,
  type Observation,
  type Result,
  type ResumeResult,
} from "./delegated-child-machine.ts";
export { retainedGoalCompletion } from "./delegated-child-machine.ts";

export let delegatedChildGoal: ReturnType<typeof createDelegatedChildGoalService> | undefined;
export function installDelegatedChildGoal(
  service: ReturnType<typeof createDelegatedChildGoalService>,
): () => void {
  delegatedChildGoal = service;
  Object.assign(globalThis, { __paeDelegatedChildGoalV1: service });
  return () => {
    if (delegatedChildGoal !== service) return;
    delegatedChildGoal = undefined;
    if (Object.getOwnPropertyDescriptor(globalThis, "__paeDelegatedChildGoalV1")?.value === service)
      Reflect.deleteProperty(globalThis, "__paeDelegatedChildGoalV1");
  };
}

/** Trusted worker-only seam into the existing per-child engine. No parent registry. */
export function createDelegatedChildGoalService(
  pi: ExtensionAPI,
  initial: ExtensionContext,
  runtime: GoalRuntime,
  commands: GoalCommandController,
  options: { hostOwnedPublication?: boolean } = {},
) {
  const lifetime = runtime.lifetime;
  let ctx = initial;
  const sessionId = ctx.sessionManager.getSessionId();
  // The authenticated launcher seeds these from the parent's confirmed policy.
  let state = initialState(sessionId, runtime.settings.continuationLimits);
  let recorder: ReturnType<typeof createGoalStoryRecorder> | undefined;
  lifetime.defer("child-goal", () => {
    state = step(state, { type: "shutdown" }).state;
  });
  const observation = (): Observation => ({
    sessionId: ctx.sessionManager.getSessionId(),
    activeGoal: runtime.activeGoal,
    branch: goalSessionBranch(ctx.sessionManager),
  });
  type DispatchResult = Exclude<Result, { rejection: string }> & {
    tasks: ReturnType<typeof readGoalTasks>;
  };
  function send(
    event: Extract<Event, { type: "resume" }>,
  ): ResumeResult & Pick<DispatchResult, "tasks">;
  function send(event: Event): DispatchResult;
  function send(event: Event): DispatchResult {
    const result = step(state, event);
    state = result.state;
    if ("rejection" in result) throw new Error(result.message);
    let tasks: ReturnType<typeof readGoalTasks> = [];
    for (const effect of result.effects) {
      switch (effect.type) {
        case "recorder":
          recorder = createGoalStoryRecorder(
            effect.goalId,
            goalSessionBranch(ctx.sessionManager),
            (data) => pi.appendEntry(GOAL_STORY_ENTRY, data),
          );
          break;
        case "binding":
          pi.appendEntry(BINDING, { goalId: effect.goalId, progressId: effect.progressId });
          break;
        case "limits":
          runtime.settings = { ...runtime.settings, continuationLimits: { ...effect.limits } };
          break;
        case "pause":
          commands.pauseGoal(commandContext());
          break;
        case "record":
          recordState(effect.at);
          break;
        case "observe":
          recorder?.observe(
            { status: effect.goal.status, tasks: readGoalTasks(ctx, effect.goal) },
            effect.at,
          );
          break;
        case "tasks":
          tasks = readGoalTasks(ctx, effect.goal);
          break;
      }
    }
    return { ...result, tasks };
  }
  function recordState(at?: number) {
    send({ type: "story", observation: observation(), at });
  }
  // Upgrade an existing paused binding before any authenticated Resume can run.
  send({ type: "restore", observation: observation() });

  function snapshot() {
    const { goal, completed, tasks } = send({ type: "snapshot", observation: observation() });
    const { view } = send({
      type: "view",
      goal,
      completed,
      tasks,
      terminal: runtime.snapshotSettingsApplicationState().terminalDetails,
    });
    return {
      entryId: state.binding ?? null,
      childGoalId: goal?.id ?? null,
      childActivationId: goal?.activationId ?? goal?.id ?? null,
      revision: goal?.revision ?? null,
      story: recorder?.snapshot(),
      limits: { ...runtime.continuationLimits },
      tokenBudget: goal?.tokenBudget ?? null,
      goal: view!,
    };
  }
  let lane: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T> | T): Promise<T> {
    return lifetime.run("child-control", () => {
      const result = lane.then(fn);
      lane = result.catch(() => {});
      return result;
    });
  }
  const commandContext = () =>
    new Proxy(ctx, {
      get(target, key) {
        if (key === "hasUI") return true;
        if (key === "ui") return { ...target.ui, confirm: async () => false };
        return Reflect.get(target, key, target);
      },
    });

  async function bootstrap(entry: Readonly<DelegatedGoalEntry>) {
    send({
      type: "bootstrap",
      observation: observation(),
      entryId: entry.id,
      idle: ctx.isIdle(),
      pending: ctx.hasPendingMessages(),
    });
    pi.appendEntry(BINDING, { goalId: entry.id });
    send({ type: "bound", entryId: entry.id });
    const prepare = (goal: NonNullable<GoalRuntime["activeGoal"]>) => {
      // Bind the stable lineage before dispatch. Only activation tokens rotate.
      const prepared = send({ type: "prepare", goal, entry });
      Object.assign(goal, prepared.goal);
      recorder?.baseline({ status: goal.status, tasks: readGoalTasks(ctx, goal) });
    };
    const stillOpen = () => send({ type: "still-open" }).allowed!;
    try {
      await commands.startGoal(
        entry.text,
        entry.tokenBudget ?? undefined,
        commandContext(),
        prepare,
        undefined,
        stillOpen,
      );
    } catch (error) {
      send({ type: "operation-failed", observation: observation() });
      throw error;
    }
    const observed = snapshot();
    send({ type: "activation-result", observation: observation() });
    return observed;
  }

  function pause(entryId: string, childGoalId: string, activationId: string) {
    send({
      type: "pause",
      observation: observation(),
      expected: { entryId, childGoalId, activationId },
    });
    send({ type: "pause-result", observation: observation() });
    recordState();
    return snapshot();
  }

  function updateLimits(
    entryId: string,
    childGoalId: string,
    entry: Readonly<DelegatedGoalEntry>,
    activationId: string,
  ) {
    const previousSettings = runtime.settings;
    send({
      type: "limits",
      observation: observation(),
      entry,
      expected: { entryId, childGoalId, activationId },
    });
    try {
      runtime.updateGoalLimits(ctx, childGoalId, entry.tokenBudget, entry.continuationLimits!);
    } catch (error) {
      runtime.settings = previousSettings;
      send({ type: "operation-failed", observation: observation() });
      throw error;
    }
    send({ type: "limits-result", limits: runtime.continuationLimits });
    recordState();
    return snapshot();
  }

  async function resume(
    entryId: string,
    childGoalId: string,
    entry: Readonly<DelegatedGoalEntry> | undefined,
    activationId: string,
  ) {
    const active = runtime.activeGoal;
    const durableTasks = active
      ? readGoalTasks(ctx, { id: active.id, progressId: active.progressId })
      : [];
    const prepared = send({
      type: "resume",
      observation: {
        ...observation(),
        activeGoal: active && { ...active, tasks: durableTasks },
      },
      entry,
      expected: { entryId, childGoalId, activationId },
      idle: ctx.isIdle(),
      pending: ctx.hasPendingMessages(),
    });
    // Synchronize metadata into the existing paused engine before activation.
    runtime.activeGoal = prepared.goal;
    // The host tracks a Pi Auto Goal's PRs. Resume hands the worker the host's view.
    if (options.hostOwnedPublication && runtime.activeGoal) {
      runtime.activeGoal.prs = structuredClone(entry!.hostPrs ?? entry!.prs ?? []);
      runtime.activeGoal.checks = structuredClone(entry!.hostChecks ?? entry!.checks ?? []);
    }
    runtime.persistGoal(runtime.activeGoal);
    writeProgress(pi, ctx, prepared.goal!.tasks!, childGoalId, true);
    send({ type: "confirmed-limits" });
    try {
      await commands.resumeGoal(commandContext());
    } catch (error) {
      send({ type: "operation-failed", observation: observation() });
      throw error;
    }
    recordState();
    const observed = snapshot();
    send({ type: "resume-result", observation: observation() });
    return observed;
  }

  let overview: { parent?: string; subGoals?: SubGoal[] } = {};
  let overviewGoalId: string | undefined;

  /** Takes the saved Goal's objective and brief so the next contract and status show edits.
   * Its parent and subGoals stay for the bridge snapshot. */
  async function refreshSavedGoal(caller: ExtensionContext) {
    const goal = runtime.activeGoal;
    if (caller.sessionManager.getSessionId() !== sessionId || !goal || goal.id !== state.binding)
      return;
    const saved = await new TaskwarriorGoalBackend("", goalBackendSettings()).savedGoal(goal.id);
    if (!saved || runtime.activeGoal !== goal) return;
    overviewGoalId = goal.id;
    overview = {
      ...(saved.parent ? { parent: saved.parent } : {}),
      ...(saved.subGoals.length ? { subGoals: saved.subGoals } : {}),
    };
    if (saved.text !== goal.text || saved.brief !== goal.brief) {
      goal.text = saved.text;
      if (saved.brief === undefined) delete goal.brief;
      else goal.brief = saved.brief;
      runtime.persistGoal(goal);
    }
    return overview;
  }

  return {
    protocol: 1 as const,
    refreshSavedGoal,
    savedOverview: (goalId: string) => (overviewGoalId === goalId ? overview : {}),
    sessionId,
    snapshot,
    recordState,
    recordActivity(id: string, text: string) {
      send({ type: "activity", observation: observation() });
      recorder?.activity(id, text);
    },
    bootstrap: (entry: Readonly<DelegatedGoalEntry>) => serial(() => bootstrap(entry)),
    pause: (entryId: string, childGoalId: string, activationId: string) =>
      serial(() => pause(entryId, childGoalId, activationId)),
    recordHostPrEvent(
      entryId: string,
      childGoalId: string,
      activationId: string,
      ref: string,
      event: PrEvent,
    ) {
      return serial(() => {
        send({
          type: "current",
          observation: observation(),
          expected: { entryId, childGoalId, activationId },
        });
        runtime.applyHostPrEvent(ctx, ref, event);
        recordState();
        return snapshot();
      });
    },
    updateLimits: (
      entryId: string,
      childGoalId: string,
      entry: Readonly<DelegatedGoalEntry>,
      activationId: string,
    ) => serial(() => updateLimits(entryId, childGoalId, entry, activationId)),
    resume: (
      entryId: string,
      childGoalId: string,
      entry: Readonly<DelegatedGoalEntry> | undefined,
      activationId: string,
    ) => serial(() => resume(entryId, childGoalId, entry, activationId)),
    refreshContext(next: ExtensionContext) {
      if (send({ type: "context", sessionId: next.sessionManager.getSessionId() }).allowed)
        ctx = next;
    },
    dispose: () => lifetime.stop(),
  };
}
