import { registerHooks } from "node:module";
import { createLifetime } from "../shared/runtime-lifetime.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
const seams = {
  "./goal/goal.js":
    `export default function goal(pi){
    const fixture=globalThis.__ownershipFixture;
    pi.registerTool({name:'goal_manage',async execute(id,params){
      if(params.action==='status') return structuredClone(fixture.state);
      fixture.state={...fixture.state,id:'rotated',text:params.objective??'mutated',` +
    `status:params.action};
      return structuredClone(fixture.state);
    }});
    pi.registerCommand('goal',{async handler(args){if(args.trim()!=='status')` +
    `fixture.state={...fixture.state,id:'command-rotated',text:args}}});
    return {runtime:{lifetime:fixture.lifetime,get activeGoal(){return fixture.state}},commands:{}};
  }`,
  "./goal/mutations.ts": "export function bindGoalMutations(){return ()=>{}}",
  "./goal-reference-tool.ts": "export function registerGoalReferenceTool(){}",
  "../shared/extension-defaults.ts": "export function readExtensionDefaults(){return {}}",
  "./worktree/worktree.js": "export default function worktree(){}",
  "./worktree/settings.js":
    "export function createWorktreeSettingsRuntime(){return {}};" +
    "export const settingsFilePath='unused'",
  "./service.js":
    "export function createWorkflowService(){" +
    "throw Error('not started in isolated registration test')}",
  "./delegated-child.ts":
    "export function installDelegatedChildGoal(){};" +
    "export function createDelegatedChildGoalService(){" +
    "throw Error('not started in isolated registration test')}",
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/workflows/index.ts") && seams[specifier])
      return {
        url: `data:text/javascript,${encodeURIComponent(seams[specifier])}`,
        shortCircuit: true,
      };
    return next(specifier, context);
  },
});
const { default: workflows } = await import("./index.ts");
function fixture(delegatedChild) {
  const tools = new Map(),
    commands = new Map();
  const state = {
    id: "owned-goal",
    progressId: "stable-lineage",
    text: "owned scope",
    status: "active",
    tokensUsed: 23,
  };
  const data = { lifetime: createLifetime(), state: structuredClone(state) };
  globalThis.__ownershipFixture = data;
  workflows(
    {
      events: { on() {} },
      registerTool: (d) => tools.set(d.name, d),
      registerCommand: (name, d) => commands.set(name, d),
      on() {},
    },
    { delegatedChild },
  );
  return {
    data,
    state,
    tools,
    commands,
    ctx: { hasUI: true, ui: { notify() {} } },
  };
}

test(
  "dedicated registration rejects every model management mutation before goal state or " +
    "lineage changes",
  async () => {
    const f = fixture(true);
    try {
      const manage = f.tools.get("goal_manage");
      const owner_override_reason = "The owner asked to close it.";
      assert.deepEqual(await manage.execute("status", { action: "status" }), f.state);
      for (const scope of [undefined, "saved"])
        for (const action of ["create", "update", "pause", "resume", "clear", "complete"]) {
          await assert.rejects(manage.execute("mutate", { action, scope, owner_override_reason }));
          assert.deepEqual(f.data.state, f.state);
        }
      for (const args of [
        "",
        "new objective",
        "edit replacement",
        "pause",
        "resume",
        "clear",
        "limits",
      ]) {
        await f.commands.get("goal").handler(args, f.ctx);
        assert.deepEqual(f.data.state, f.state);
      }
      await f.commands.get("goal").handler("status", f.ctx);
      assert.deepEqual(f.data.state, f.state);
    } finally {
      await f.data.lifetime.stop();
      delete globalThis.__ownershipFixture;
    }
  },
);
