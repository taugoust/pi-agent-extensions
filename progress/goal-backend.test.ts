import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureGoalBackend, goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { goalSessionBranch } from "../shared/goal-session-state.ts";

// Exercise the real factory and checkpoint reader without loading interactive rendering.
// This models an extension graph that has not run the workflows factory.
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === new URL("./index.ts", import.meta.url).href) {
      if (["./progress-widget.js", "./progress-widget.ts"].includes(specifier))
        return { url: "data:text/javascript,export default function(){}", shortCircuit: true };
      if (["./progress-state.js", "./progress-state.ts"].includes(specifier))
        return {
          url: "data:text/javascript,export const reconstructProgress=()=>[]",
          shortCircuit: true,
        };
    }
    return next(specifier, context);
  },
});
const { default: progress } = await import("./index.ts");
hook.deregister();

test("progress reads configured checkpoints without workflows initialization", async () => {
  const root = await mkdtemp(join(tmpdir(), "progress-backend-"));
  const agentDir = join(root, "agent");
  const taskData = join(root, "configured-tasks");
  const previous = goalBackendSettings();
  const previousAgent = process.env.PI_CODING_AGENT_DIR;
  try {
    await mkdir(join(agentDir, "defaults"), { recursive: true });
    await mkdir(join(taskData, "runs"), { recursive: true });
    await writeFile(
      join(agentDir, "defaults", "workflows.json"),
      JSON.stringify({ goals: { taskData } }),
    );
    await writeFile(
      join(taskData, "runs", "fixture.json"),
      JSON.stringify({ customType: "progress-scoped-state", data: { marker: "configured" } }),
    );
    process.env.PI_CODING_AGENT_DIR = agentDir;
    configureGoalBackend(undefined);
    progress({ on() {} } as any);
    assert.equal(goalBackendSettings().taskData, taskData);
    const entries = goalSessionBranch({
      getBranch: () => [
        { type: "custom", customType: "goal-run-checkpoint", data: { id: "fixture" } },
      ],
    });
    assert.equal(entries[0].customType, "progress-scoped-state");
    assert.deepEqual(entries[0].data, { marker: "configured" });
  } finally {
    configureGoalBackend(previous);
    if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgent;
    await rm(root, { recursive: true, force: true });
  }
});
