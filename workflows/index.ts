import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sessionLifetime } from "../shared/runtime-lifetime.ts";
import goal from "./goal/goal.js";
import worktree from "./worktree/worktree.js";
import {
  createWorktreeSettingsRuntime,
  settingsFilePath,
  type WorktreeSettingsRuntime,
} from "./worktree/settings.js";
import { createWorkflowService } from "./service.js";
import { createDelegatedChildGoalService } from "./delegated-child.ts";
import { bindGoalMutations } from "./goal/mutations.ts";
import { registerGoalReferenceTool } from "./goal-reference-tool.ts";
import { readExtensionDefaults } from "../shared/extension-defaults.ts";
import { configureGoalBackend, type GoalBackendSettings } from "../shared/goal-backend-settings.ts";

export default function workflows(
  pi: ExtensionAPI,
  options: {
    goalSettingsPath?: string;
    /** Trusted native worker bootstrap only: installs the existing child engine. */
    delegatedChild?: boolean;
    /** Pi Auto workers: the host applies, publishes and completes the Goal. */
    hostOwnedPublication?: boolean;
    worktreeSettings?: WorktreeSettingsRuntime;
  } = {},
) {
  configureGoalBackend(readExtensionDefaults("workflows").goals as GoalBackendSettings | undefined);
  // An assigned Goal installs this same engine once through its trusted worker
  // bootstrap. Do not also create a second default registry/runtime in it.
  if (process.env.PI_DEDICATED_GOAL_CHILD === "1" && !options.delegatedChild) return;
  let service: Awaited<ReturnType<typeof createWorkflowService>> | undefined,
    childService: ReturnType<typeof createDelegatedChildGoalService> | undefined,
    commandBusy = false;
  const global = globalThis as typeof globalThis & {
    __paeWorkflowsV1?: Awaited<ReturnType<typeof createWorkflowService>>;
    __paeDelegatedChildGoalV1?: ReturnType<typeof createDelegatedChildGoalService>;
  };
  let goalState: ReturnType<typeof goal>;
  let pendingPermissions = 0;
  pi.events.on("pi:goal-progress", () => service?.refreshGoalView());
  pi.events.on("permission-gate:waiting", () => {
    pendingPermissions++;
  });
  pi.events.on("permission-gate:resolved", () => {
    pendingPermissions = Math.max(0, pendingPermissions - 1);
  });
  const api = new Proxy(pi, {
    get(target, key) {
      if (key === "registerTool")
        return (definition: any) => {
          const tool =
            definition.name !== "goal_manage"
              ? definition
              : {
                  ...definition,
                  ...(options.delegatedChild
                    ? {
                        description:
                          "Inspect this dedicated child's parent-owned goal with action=status. " +
                          "Creating, updating, pausing, resuming or clearing it is restricted " +
                          "to the authenticated parent control path.",
                      }
                    : {}),
                  execute: async (...args: any[]) => {
                    if (
                      options.delegatedChild &&
                      (args[1]?.action !== "status" || args[1]?.scope === "saved")
                    )
                      throw new Error(
                        "Dedicated child goal management is owned by its authenticated parent. " +
                          "Only goal_manage status is available",
                      );
                    if (
                      !["status", "list"].includes(args[1]?.action) &&
                      (commandBusy || service?.hasOperation() || pendingPermissions > 0)
                    )
                      throw new Error(
                        "Finish pending permission/workflow operations before changing the goal",
                      );
                    return definition.execute(...args);
                  },
                };
          return target.registerTool({
            ...tool,
            execute: (
              id: string,
              params: unknown,
              signal: AbortSignal | undefined,
              ...rest: any[]
            ) =>
              goalState.runtime.lifetime.run(`tool/${tool.name}`, (stopped) =>
                tool.execute(
                  id,
                  params,
                  signal ? AbortSignal.any([signal, stopped]) : stopped,
                  ...rest,
                ),
              ),
          });
        };
      if (key === "registerCommand")
        return (name: string, definition: any) =>
          target.registerCommand(name, {
            ...definition,
            handler: async (args: string, ctx: any) => {
              if (options.delegatedChild && name === "goal" && args.trim() !== "status") {
                if (ctx.hasUI)
                  ctx.ui.notify(
                    "Dedicated child goal management is owned by its authenticated parent. Use " +
                      "/goal status for inspection.",
                    "warning",
                  );
                return;
              }
              if (
                commandBusy ||
                service?.hasOperation() ||
                (name === "worktree" && goalState?.runtime.activeGoal?.status === "active")
              ) {
                if (ctx.hasUI)
                  ctx.ui.notify(
                    "Finish the current workflow operation, or pause Goal before managing " +
                      "worktrees.",
                    "warning",
                  );
                return;
              }
              commandBusy = true;
              try {
                return await goalState.runtime.lifetime.run(`command/${name}`, () =>
                  definition.handler(args, ctx),
                );
              } finally {
                commandBusy = false;
              }
            },
          });
      return Reflect.get(target, key, target);
    },
  });
  goalState = goal(api, {
    settingsPath: options.goalSettingsPath,
    restorePaused: options.delegatedChild === true,
    hostOwnedPublication: options.hostOwnedPublication === true,
    forgetLegacy: options.delegatedChild
      ? undefined
      : async (id, ctx) => {
          if (!service) throw new Error("Legacy recovery UI is unavailable for this session");
          await service.forgetLegacyGoalFromHumanUi(id, ctx);
        },
  });
  registerGoalReferenceTool(api);
  const settings =
    options.worktreeSettings ?? createWorktreeSettingsRuntime({ path: settingsFilePath });
  if (!options.delegatedChild) worktree(api, { settings });
  pi.on("session_start", async (event, ctx) => {
    const owner = sessionLifetime(event);
    owner.defer("workflows-bindings", async (workSettled) => {
      await workSettled;
      pendingPermissions = 0;
      if (global.__paeDelegatedChildGoalV1 === childService)
        delete global.__paeDelegatedChildGoalV1;
      childService = undefined;
      if (global.__paeWorkflowsV1 === service) delete global.__paeWorkflowsV1;
      service = undefined;
    });
    owner.defer(
      "workflows-mutations",
      bindGoalMutations(pi, ctx, goalState.runtime, {
        child: options.delegatedChild === true,
        busy: () => commandBusy || !!service?.hasOperation() || pendingPermissions > 0,
      }),
    );
    if (options.delegatedChild) {
      childService = createDelegatedChildGoalService(
        pi,
        ctx,
        goalState.runtime,
        goalState.commands,
        { hostOwnedPublication: options.hostOwnedPublication === true },
      );
      global.__paeDelegatedChildGoalV1 = childService;
      return;
    }
    await owner.run("workflows-service", async () => {
      service = await createWorkflowService(
        pi,
        ctx,
        goalState.runtime,
        goalState.commands,
        settings,
        () => commandBusy,
      );
      global.__paeWorkflowsV1 = service;
    });
  });
  pi.on("model_select", async (_event, ctx) => {
    service?.refreshContext(ctx);
    childService?.refreshContext(ctx);
  });
}
