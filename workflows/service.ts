import { randomUUID } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";
import { ownedWorktrees } from "../shared/subagent-worktrees.ts";
import { createReadRevision } from "../shared/read-revision.ts";
import { addFlow, removeFlow, pruneFlow } from "./worktree/command.js";
import { workspaceRepositories } from "./worktree/repositories.js";
import {
  currentWorktreePath,
  listWorktrees,
  pathsEqual,
  pathIdentity,
  stripTerminalControls,
} from "./worktree/git.js";
import type { WorktreeSettingsRuntime } from "./worktree/settings.js";
import type { GoalRuntime } from "./goal/runtime.js";
import type { GoalCommandController } from "./goal/commands.js";
import type { DelegatedGoalEntry } from "./delegated-goals.ts";
import { createWorkflowGoals, GOAL_ACTIONS, uuid } from "./service-goals.ts";
import { validateGoalManagement } from "./saved-goal-control.ts";
import { createWorkflowWorktrees } from "./service-worktrees.ts";

type Dialog = {
  id: string;
  operationId: string;
  kind: "input" | "select" | "confirm";
  title: string;
  message: string;
  options: string[];
};
export type Operation = {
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
const actions = [
  ...GOAL_ACTIONS,
  "worktree.add",
  "worktree.remove",
  "worktree.prune",
  "worktree.open",
  "worktree.complete",
  "worktree.cleanup",
];
const MAX_REQUESTS = 2048;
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

export async function createWorkflowService(
  pi: ExtensionAPI,
  initialContext: ExtensionContext,
  runtime: GoalRuntime,
  commands: GoalCommandController,
  settings: WorktreeSettingsRuntime,
  externalBusy: () => boolean = () => false,
) {
  const lifetime = runtime.lifetime;
  let ctx = initialContext,
    operation: Operation | undefined;
  const notice: { value: string | null } = { value: null };
  const sessionId = ctx.sessionManager.getSessionId(),
    serviceEpoch = randomUUID();
  const readRevision = createReadRevision(serviceEpoch);
  const requests = new Map<string, string>();
  function sessionCurrent(op?: Operation) {
    if (
      lifetime.closed ||
      ctx.sessionManager.getSessionId() !== sessionId ||
      (op && (operation !== op || op.controller.signal.aborted))
    )
      throw new Error("Workflow session changed or operation cancelled");
  }
  const catalog = await createWorkflowGoals(
    pi,
    () => ctx,
    runtime,
    commands,
    sessionId,
    serviceEpoch,
    sessionCurrent,
    () => !!operation,
    externalBusy,
    notice,
    readRevision,
  );
  const { current } = catalog;
  const inventory = createWorkflowWorktrees(
    pi,
    () => ctx,
    lifetime,
    sessionId,
    current,
    catalog.entries,
    readRevision,
  );
  function observeContext() {
    readRevision.observe("context", [
      ctx.sessionManager.getLeafId(),
      ctx.cwd,
      ctx.model?.provider,
      ctx.model?.id,
      !!operation || catalog.busy || externalBusy(),
      ctx.isIdle() && !ctx.hasPendingMessages(),
      notice.value,
      operation?.id,
      operation?.action,
      operation?.dialog?.id,
      runtime.activeGoal?.id,
      runtime.policyRevision,
      runtime.settings.continuationLimits.automaticTurns,
      runtime.settings.continuationLimits.noProgressTurns,
    ]);
  }
  async function snapshot(includeWorktrees = false) {
    current();
    if (includeWorktrees) inventory.schedule();
    const goals = catalog.snapshot();
    observeContext();
    return {
      ...goals,
      protocol: 1,
      revision: readRevision.current(),
      sessionId,
      serviceEpoch,
      cwd: ctx.cwd,
      model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null,
      capabilities: { ...goals.capabilities, ownedWorktreeCompletion: true },
      busy: !!operation || catalog.busy || externalBusy(),
      idle: ctx.isIdle() && !ctx.hasPendingMessages(),
      notice: notice.value ?? goals.notice,
      operationId: operation?.id ?? null,
      operationAction: operation?.action ?? null,
      protectedPaths: operation?.protectedPaths ?? [],
      dialog: operation?.dialog ?? null,
      worktreeRemovalPreview:
        operation?.dialog?.kind === "confirm" ? (operation.worktreeRemovalPreview ?? null) : null,
      ...inventory.snapshot(),
    };
  }
  function cancel() {
    const op = operation;
    if (
      !lifetime.closed &&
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
        if (!lifetime.closed && operation === op)
          notice.value = stripTerminalControls(message).slice(0, 6000);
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
        await catalog.runDelegatedGoalAction(op, r, commandCtx);
      } else if (["worktree.complete", "worktree.cleanup"].includes(r.action)) {
        await runWorktreeCompletion(op, r, commandCtx);
      } else if (r.action.startsWith("worktree.")) {
        if (!ctx.isIdle() || ctx.hasPendingMessages() || runtime.activeGoal?.status === "active")
          throw new Error("Pause Goal and wait until Pi is idle before changing worktrees");
        if (typeof r.path === "string")
          op.worktreeCwd = await inventory.repositoryFor(r.path, op.controller.signal);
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
              readRevision.observe("protectedPaths", [op.id, op.protectedPaths]);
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
        await catalog.runCurrentGoalAction(op, r, commandCtx);
      }
    } catch (error) {
      if (!lifetime.closed && !op.controller.signal.aborted)
        notice.value = stripTerminalControls(
          error instanceof Error ? error.message : "Workflow failed",
        ).slice(0, 6000);
    } finally {
      if (operation === op) operation = undefined;
      inventory.invalidate();
      op.controller.abort();
    }
  }
  async function handle(input: unknown): Promise<any> {
    current();
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new Error("Invalid workflow request");
    let r = input as any;
    if (r.sessionId !== sessionId || r.serviceEpoch !== serviceEpoch)
      throw new Error("Stale workflow identity");
    if (r.operation === "review") return catalog.reviewPreview(r);
    const allowed =
      r.operation === "snapshot"
        ? [
            "operation",
            "sessionId",
            "serviceEpoch",
            "inspectGoalId",
            "includeWorktrees",
            "previousRevision",
          ]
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
      if (r.includeWorktrees !== undefined && typeof r.includeWorktrees !== "boolean")
        throw new Error("Invalid worktree inventory request");
      observeContext();
      const unchanged = r.inspectGoalId === undefined && readRevision.unchanged(r.previousRevision);
      if (unchanged) {
        catalog.refresh();
        if (r.includeWorktrees === true) inventory.schedule();
        return unchanged;
      }
      await catalog.inspectGoal(r.inspectGoalId);
      return snapshot(r.includeWorktrees === true);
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
      notice.value =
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
    if (operation || catalog.busy || blockedByOutsideWork || !actions.includes(r.action))
      throw new Error("Workflow busy or invalid action");
    // This chat's goal can be paused, resumed, edited or cleared from the UI. Pi
    // asks for confirmation in the chat. New goals start as delegated goals.
    if (["goal.start", "goal.create_paused"].includes(r.action))
      throw new Error("Use dedicated delegated goals. Legacy parent goal execution is read-only");
    if (["worktree.complete", "worktree.cleanup"].includes(r.action)) {
      validateWorktreeCompletionRequest(r);
    }
    if (r.action === "goal.limits") {
      catalog.updateParentGoalLimits(r);
      requests.set(r.requestId, fingerprint);
      notice.value = null;
      return snapshot();
    }
    if (r.action.startsWith("goal.")) catalog.validateCurrentAction(r);
    if (r.action.startsWith("goals.")) {
      const metadata = catalog.mutateMetadata(r);
      if (metadata) {
        await metadata;
        requests.set(r.requestId, fingerprint);
        notice.value = null;
        return snapshot();
      }
    }
    requests.set(r.requestId, fingerprint);
    if (r.action === "goal.add_task") {
      catalog.addTask(r);
      notice.value = null;
      return snapshot();
    }
    if (r.action === "worktree.open") {
      if (typeof r.path !== "string" || r.path.length > 4096)
        throw new Error("Invalid worktree path");
      const repository = await inventory.repositoryFor(r.path, lifetime.signal);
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
    notice.value = null;
    void lifetime.run("workflow-action", () => run(op, r));
    return snapshot();
  }
  lifetime.defer("workflow-operation", cancel);
  return {
    protocol: 1,
    sessionId,
    reconcileVerifiedStoppedGoal: catalog.reconcileVerifiedStoppedGoal,
    serviceEpoch,
    refreshGoalView: catalog.refreshGoalView,
    handle(input: any, negotiated?: { goalManagementV1?: boolean }) {
      return lifetime.run("request", async () => {
        const { clientCapabilities, management, ...request } = input ?? {};
        const understands =
          negotiated?.goalManagementV1 === true || clientCapabilities?.goalManagementV1 === true;
        if (management !== undefined) {
          if (!understands || !["goals.create", "goals.edit"].includes(request.action))
            throw new Error("Goal management editing is unavailable");
          validateGoalManagement(management);
          catalog.stageManagement(request.requestId, {
            id: request.expectedGoalId ?? undefined,
            change: management,
          });
        }
        try {
          let result = await handle(request);
          if (result?.protocol !== 1) return result;
          if (understands) {
            const details = catalog.managementDetails();
            result = {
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
          }
          const { revision: started, ...view } = result;
          const first = request.operation === "snapshot" && request.inspectGoalId === undefined;
          return readRevision.stamp(
            understands ? "management" : "snapshot",
            view,
            view,
            started,
            first ? { previous: request.previousRevision, signature: "" } : undefined,
          );
        } finally {
          if (management !== undefined) catalog.releaseManagement(request.requestId);
        }
      });
    },
    manageSavedGoal: (...args: Parameters<typeof catalog.manageSavedGoal>) =>
      lifetime.run("saved-goal-control", () => catalog.manageSavedGoal(...args)),
    savedGoalPrCleanupRevision: catalog.savedGoalPrCleanupRevision,
    forgetLegacyGoalFromHumanUi: (
      ...args: Parameters<typeof catalog.forgetLegacyGoalFromHumanUi>
    ) => lifetime.run("forget-goal", () => catalog.forgetLegacyGoalFromHumanUi(...args)),
    piAutoCoordinatorEnabled: () => runtime.settings.experimental?.piAutoCoordinator === true,
    startReadyGoals: catalog.startReadyGoals,
    hasOperation: () => !!operation || catalog.busy,
    refreshContext(next: ExtensionContext) {
      if (!lifetime.closed && next.sessionManager.getSessionId() === sessionId) {
        if (next.cwd !== ctx.cwd) inventory.workspaceChanged();
        ctx = next;
        catalog.refreshCapabilities();
      }
    },
    dispose: () => lifetime.stop(),
  };
}
