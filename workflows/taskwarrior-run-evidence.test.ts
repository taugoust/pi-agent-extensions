import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { configureGoalBackend, type GoalBackendSettings } from "../shared/goal-backend-settings.ts";
import { TaskwarriorGoalBackend } from "./taskwarrior-goal-backend.ts";
import type { DelegatedGoals } from "./delegated-goals.ts";

// The manager's real persistence/policy code runs here. No SDK session or tmux is launched.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent")
      return {
        url:
          "data:text/javascript,export const getAgentDir=()=>process.env.PI_CODING_AGENT_DIR;" +
          "export class SessionManager{}",
        shortCircuit: true,
      };
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const target = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(target)) return { url: target.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith("/extension-config-manifest.json"))
      return {
        format: "module",
        source: `export default ${readFileSync(new URL(url), "utf8")}`,
        shortCircuit: true,
      };
    return next(url, context);
  },
});
const { TuiNativeManager } = await import("../subagent/tui-native.ts");

test("Taskwarrior run cleanup reads the same backend as Goal tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-taskwarrior-evidence-"));
  const settings: GoalBackendSettings = {
    taskData: join(root, "tasks"),
    taskBinary: process.env.TASK_BINARY!,
    flockBinary: process.env.FLOCK_BINARY!,
    nodeBinary: process.execPath,
  };
  configureGoalBackend(settings);
  try {
    const owner = randomUUID(),
      id = randomUUID();
    const child = {
      taskId: `subagent-task-${"a".repeat(24)}`,
      childId: `subagent-child-${"b".repeat(24)}`,
      attempt: 1,
      directory: join(root, "worker"),
      assignedGoalStatus: "complete",
      spec: { assignedGoal: { entryId: id } },
    };
    const group = { id: `subagent-job-${"c".repeat(24)}`, owner, children: [child] };
    const state: DelegatedGoals = {
      version: 1,
      revision: 1,
      entries: [
        {
          id,
          revision: 1,
          text: "Goal",
          status: "active",
          tasks: [],
          child: { taskId: child.taskId, childId: child.childId, jobId: group.id, attempt: 1 },
          tokenBudget: null,
          tokensUsed: 0,
          automaticTurns: 0,
          noProgressTurns: 0,
          summary: null,
          waiting: null,
        },
      ],
    };
    const backend = new TaskwarriorGoalBackend(owner, settings);
    await backend.load();
    await backend.save(state);
    const manager: any = new TuiNativeManager(
      join(root, "workers"),
      () => "native",
      () => true,
      16,
    );
    assert.equal(await manager.goalRecordsAttempt(group, child, id), true);
    assert.equal(await manager.goalLeftAttempt(group, child), false);
    assert.equal(await manager.hasGoalDependency(group), true);
    state.revision++;
    state.entries[0].revision++;
    state.entries[0].status = "paused";
    await backend.save(state);
    assert.equal(await manager.goalLeftAttempt(group, child), true);
    state.revision++;
    state.entries[0].revision++;
    state.entries[0].status = "complete";
    state.entries[0].child = null;
    await backend.save(state);
    assert.equal(await manager.hasGoalDependency(group), false);
  } finally {
    configureGoalBackend(undefined);
    rmSync(root, { recursive: true, force: true });
  }
});
