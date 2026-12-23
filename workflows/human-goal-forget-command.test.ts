import assert from "node:assert/strict";
import { test } from "node:test";
import { registerGoalCommand } from "./goal/command-registration.ts";
import { SAVED_GOAL_ACTIONS, validateSavedGoalControl } from "./saved-goal-control.ts";

function fixture(available = true) {
  let definition: any;
  const calls: string[] = [];
  registerGoalCommand(
    {
      registerCommand: (_name: string, value: any) => {
        definition = value;
      },
    } as any,
    {} as any,
    {} as any,
    available
      ? {
          forgetLegacy: async (id) => {
            calls.push(id);
          },
        }
      : {},
  );
  const ctx = { hasUI: true, isIdle: () => true };
  return { definition, calls, ctx };
}

test("legacy Forget is a UI command route, never a saved model control", async () => {
  const f = fixture();
  await f.definition.handler("forget legacy-id", f.ctx);
  assert.deepEqual(f.calls, ["legacy-id"]);
  assert.equal((SAVED_GOAL_ACTIONS as readonly string[]).includes("forget"), false);
  assert.throws(
    () =>
      validateSavedGoalControl({
        scope: "saved",
        action: "forget",
        goal_id: "legacy-id",
        request_id: "model-call",
      }),
    /Unsupported saved-Goal action/,
  );
});

test("legacy Forget command denies non-UI and active-model contexts", async () => {
  for (const kind of ["no-ui", "busy"]) {
    const f = fixture();
    if (kind === "no-ui") f.ctx.hasUI = false;
    if (kind === "busy") f.ctx.isIdle = () => false;
    await assert.rejects(f.definition.handler("forget legacy-id", f.ctx), /owning human UI/);
    assert.deepEqual(f.calls, []);
  }
});

test("legacy Forget command rejects extra parameters or missing handler", async () => {
  for (const args of ["forget", "forget legacy-id yes", "forget legacy-id FORGET legacy-id"]) {
    const f = fixture();
    await assert.rejects(f.definition.handler(args, f.ctx), /Use \/goal forget/);
    assert.deepEqual(f.calls, []);
  }
  const f = fixture(false);
  await assert.rejects(f.definition.handler("forget legacy-id", f.ctx), /owning human UI/);
});
