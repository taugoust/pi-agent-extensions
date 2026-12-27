import { registerHooks } from "node:module";
import { createLifetime } from "../shared/runtime-lifetime.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const calls = [];
globalThis.__worktreeCompletionFixtureCalls = calls;
const seams = {
  "./worktree/completion.ts":
    "export async function " +
    "completionFlow(ctx,action,task,reason,guard){guard();" +
    "globalThis.__worktreeCompletionFixtureCalls.push(" +
    "{owner:ctx.sessionManager.getSessionId(),action,task,reason})}",
  "./worktree/repositories.js":
    "export async function workspaceRepositories(){return " +
    "{roots:[],active:process.cwd(),container:true}}",
  "../shared/subagent-worktrees.ts":
    "export async function ownedWorktrees(){return []};export async function " +
    "worktreeGit(){return ''};export function recordedWorktreeOwner(){return undefined}",
  "../shared/harness-readonly.ts": "export function harnessReadOnlyRegistry(){return {}}",
  "../shared/goal-progress.ts":
    "export function readGoalTasks(){return []};export function addGoalTask(){}",
  "./goal/history.js": "export function readGoalHistory(){return []}",
  "./worktree/command.js":
    "export function addFlow(){};export async function removeFlow(...args){" +
    "const phase=globalThis.__worktreeRemovalPhases;await phase.target.promise;" +
    "args[5]('/linked');phase.targeted.resolve();await phase.preview.promise;" +
    "const consent=args[7];const preview={path:'/linked',changedFiles:['tracked']," +
    "untrackedFiles:['note'],unpushedCommits:[{sha:'abc',subject:'local'}]," +
    "activeWorkers:['worker'],lossFingerprint:'fingerprint'};consent.onPreview(preview);" +
    "if(await args[1].ui.confirm('Remove','Losses'))" +
    "globalThis.__worktreeCompletionFixtureCalls.push({confirmedLoss:consent.confirmedLoss()})" +
    "};export function pruneFlow(){}",
  "./worktree/git.js":
    "export async function currentWorktreePath(){return process.cwd()};" +
    "export async function listWorktrees(){return " +
    "[]};export function runGit(){};export const pathsEqual=(a,b)=>a===b;export const " +
    "pathIdentity=x=>x;export const stripTerminalControls=x=>x",
  "./goal/runtime.js":
    "export function createGoal(){throw Error('Goal forbidden')};export function " +
    "transitionGoal(){throw Error('Goal forbidden')}",
  "./goal/accounting.js": "export function currentTokenTotal(){return 0}",
};
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/workflows/service.ts") && seams[specifier])
      return {
        shortCircuit: true,
        url: `data:text/javascript,${encodeURIComponent(seams[specifier])}`,
      };
    return next(specifier, context);
  },
});
const { createWorkflowService } = await import("./service.ts");
const { configureGoalBackend } = await import("../shared/goal-backend-settings.ts");
test(
  "owner-session service exposes task completion and cleanup, rejects forged " +
    "owner/path/profile fields",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "completion-service-fixture-"));
    configureGoalBackend({ taskData: join(root, "tasks") });
    const owner = randomUUID(),
      task = "subagent-task-" + "a".repeat(24);
    const ctx = {
      cwd: root,
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: { setStatus() {} },
      sessionManager: {
        getSessionId: () => owner,
        getLeafId: () => "leaf",
        getBranch: () => [],
        getEntries: () => [],
      },
    };
    const runtime = {
      lifetime: createLifetime(),
      activeGoal: null,
      snapshotSettingsApplicationState: () => ({}),
      settings: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
    };
    const service = await createWorkflowService({}, ctx, runtime, {}, { get: () => ({}) });
    const identity = { sessionId: owner, serviceEpoch: service.serviceEpoch };
    const read = (previousRevision) =>
      service.handle({ ...identity, operation: "snapshot", previousRevision });
    const request = (data) =>
      service.handle({ ...identity, requestId: randomUUID(), operation: "start", ...data });
    try {
      const snapshot = await read();
      assert.equal(snapshot.capabilities.ownedWorktreeCompletion, true);
      assert.deepEqual(snapshot.worktreeCompletions, []);
      assert.equal(snapshot.worktreeCompletionError, null);
      for (const extra of [
        { ownerSessionId: "forged" },
        { profile: "coordinator" },
        { path: root },
      ])
        await assert.rejects(
          request({ action: "worktree.complete", taskId: task, reason: "Reviewed", ...extra }),
        );
      await assert.rejects(request({ action: "worktree.complete", taskId: task }));
      await request({ action: "worktree.complete", taskId: task, reason: "Reviewed" });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls[0], { owner, action: "complete", task, reason: "Reviewed" });
      await request({ action: "worktree.cleanup", taskId: task });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(calls[1], { owner, action: "cleanup", task, reason: undefined });
      await assert.rejects(
        service.handle({
          sessionId: "foreign",
          serviceEpoch: service.serviceEpoch,
          operation: "snapshot",
        }),
      );
      assert.equal(runtime.activeGoal, null);
      assert.equal(snapshot.worktreeRemovalPreview, null);
      for (let attempt = 0; attempt < 2; attempt++) {
        const phase = (globalThis.__worktreeRemovalPhases = {
          target: Promise.withResolvers(),
          targeted: Promise.withResolvers(),
          preview: Promise.withResolvers(),
        });
        await request({ action: "worktree.remove" });
        const pending = await read();
        assert.deepEqual(pending.protectedPaths, []);
        phase.target.resolve();
        await phase.targeted.promise;
        const targeted = await read(pending.revision);
        assert.deepEqual(targeted.protectedPaths, ["/linked"]);
        assert.notEqual(targeted.revision, pending.revision);
        phase.preview.resolve();
        await new Promise((resolve) => setImmediate(resolve));
        const preview = await read();
        assert.equal(preview.worktreeRemovalPreview.lossFingerprint, "fingerprint");
        assert.deepEqual(preview.worktreeRemovalPreview.activeWorkers, ["worker"]);
        await request({
          operation: "send",
          operationId: preview.operationId,
          dialogId: preview.dialog.id,
          value: attempt === 1,
          confirmedLoss: preview.worktreeRemovalPreview.lossFingerprint,
        });
        await new Promise((resolve) => setImmediate(resolve));
      }
      assert.deepEqual(calls.at(-1), { confirmedLoss: "fingerprint" });
    } finally {
      service.dispose();
      configureGoalBackend(undefined);
      delete globalThis.__worktreeCompletionFixtureCalls;
      delete globalThis.__worktreeRemovalPhases;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
