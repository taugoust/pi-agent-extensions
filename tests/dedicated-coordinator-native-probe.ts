// Test-only actual dedicated-goal executor probe. All state belongs to the
// disposable native-profile fixture; all provider responses are synthetic.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { watch } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { currentDelegatedGoalExecutor } from "../workflows/goal-execution.ts";
import { workflowService } from "../workflows/service-contract.ts";

async function dispatchRows(childId: string) {
  return (await readFile(process.env.PROFILE_FIXTURE_LOG!, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.role === "child" && row.childId === childId);
}

async function retainedManagedChild(child: any, owner: string) {
  const root = process.env.PI_TUI_WORKER_STATE_ROOT!;
  const group = JSON.parse(await readFile(join(root, "groups", `${child.jobId}.json`), "utf8"));
  assert.equal(group.owner, owner);
  const record = group.children.find((value: any) => value.taskId === child.taskId);
  assert.equal(record?.childId, child.childId);
  assert.equal(record?.attempt, child.attempt);
  const manifest = JSON.parse(await readFile(join(record.directory, "manifest.json"), "utf8"));
  assert.equal(manifest.childId, child.childId);
  assert.equal(dirname(manifest.sessionFile), record.directory);
  const entries = (await readFile(manifest.sessionFile, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const checkpoint = entries.findLast((entry) => entry.customType === "goal-run-checkpoint");
  assert(checkpoint, "dedicated child must persist an actual Goal checkpoint");
  await stat(
    join(goalBackendSettings().taskData, "runs", `${encodeURIComponent(checkpoint.data.id)}.json`),
  );
  // Keep private manager/control credentials out of the fixture proof log.
  const { model, systemPrompt, tools, cleanupWorktreesOnReap } = record.spec;
  return { spec: { model, systemPrompt, tools, cleanupWorktreesOnReap } };
}

async function dispatched(childId: string, occurrence = 1) {
  const file = process.env.PROFILE_FIXTURE_LOG!;
  await new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      watcher.close();
      error ? reject(error) : resolve();
    };
    const check = async () => {
      try {
        if ((await dispatchRows(childId)).length >= occurrence) finish();
      } catch (error) {
        finish(error as Error);
      }
    };
    const watcher = watch(file, () => {
      void check();
    });
    const timer = setTimeout(
      () => finish(new Error(`No synthetic dedicated request for ${childId}`)),
      20000,
    );
    void check();
  });
}

export function registerDedicatedCoordinatorProbe(pi: any, append: (row: any) => Promise<void>) {
  pi.registerTool({
    name: "fixture_dedicated_probe",
    label: "Offline dedicated coordinator probe",
    description: "Test-owned dedicated coordinator launch and resume",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id: string, _params: unknown, _signal: unknown, _update: unknown, ctx: any) {
      const executor = currentDelegatedGoalExecutor() as any;
      assert(executor, "actual subagent session_start must install the dedicated executor");
      const entry = {
        id: randomUUID(),
        revision: 1,
        text: "Offline deterministic coordinator role fixture",
        status: "paused",
        tasks: [],
        child: null as any,
        tokenBudget: null,
        tokensUsed: 0,
        automaticTurns: 0,
        noProgressTurns: 0,
        summary: null,
        waiting: null,
        continuationLimits: { automaticTurns: null, noProgressTurns: null },
      };
      const owner = ctx.sessionManager.getSessionId();
      const taskData = goalBackendSettings().taskData;
      const fixtureRoot = dirname(process.env.PROFILE_FIXTURE_LOG!);
      assert.equal(taskData, join(fixtureRoot, "taskwarrior"));
      assert.equal(dirname(await realpath(taskData)), await realpath(fixtureRoot));
      assert.equal((await stat(taskData)).mode & 0o777, 0o700);
      assert.equal(workflowService?.sessionId, owner);
      await executor.preflight(entry, "goals.start");
      const startPreparation = await executor.prepareStart(entry);
      entry.child = await executor.start(entry, startPreparation);
      executor.activate(entry, "start");
      const started = await executor.observe(entry);
      assert(started?.goalId, JSON.stringify(started));
      await dispatched(entry.child.childId);
      const firstChild = structuredClone(entry.child);
      const first = await retainedManagedChild(firstChild, owner);
      const routing = (globalThis as any).__paeSubagentRoutingV1;
      const selected = await routing.getSnapshot({ sessionId: owner });
      const provider = selected.selection?.providerId ?? "offline-profile-fixture";
      assert.equal(first.spec.model, `${provider}/gpt-6.1-sol:high`);
      assert.equal(first.spec.cleanupWorktreesOnReap, true);
      await executor.pause(entry);
      await executor.verifyStopped(entry);
      const paused = await executor.observe(entry);
      assert.equal(paused.status, "paused");
      assert.equal(paused.executionStopped, true);
      // This edit must affect NEW launches, never this retained coordinator.
      await writeFile(
        join(getAgentDir(), "agents", "coordinator.md"),
        "---\nname: coordinator\ndescription: Changed offline fixture\nmodel: " +
          "gpt-6-astra\nthinking: low\n---\nCHANGED_COORDINATOR_MUST_NOT_REPLACE_RETAINED\n",
      );
      // A setting change must not move this retained coordinator either.
      if (selected.selection) {
        await routing.set({
          expectedSessionId: owner,
          expectedServiceEpoch: selected.serviceEpoch,
          expectedRevision: selected.revision,
          selection: null,
        });
      }
      await executor.preflight(entry, "goals.resume");
      const resumePreparation = await executor.prepareResume(entry);
      entry.child = await executor.resume(entry, resumePreparation);
      executor.activate(entry, "resume");
      await executor.observe(entry);
      assert.equal(goalBackendSettings().taskData, taskData);
      // Pause ends the coordinator, so resume runs the same task as a later attempt
      // in a fresh worker. The task, model and spec stay; the goal activation changes.
      assert.equal(entry.child.taskId, firstChild.taskId);
      assert.equal(entry.child.model, firstChild.model);
      assert.ok(entry.child.attempt > firstChild.attempt, "resume starts a later attempt");
      assert.notEqual(entry.child.childId, firstChild.childId);
      await dispatched(entry.child.childId);
      const active = await executor.observe(entry);
      assert.equal(active.goalId, paused.goalId);
      assert.notEqual(active.activationId, paused.activationId);
      assert.equal(typeof active.activationId, "string");
      const resumed = await retainedManagedChild(entry.child, owner);
      assert.deepEqual(resumed.spec, first.spec);
      for (const field of ["taskId", "childId", "jobId", "attempt"]) {
        const stale = structuredClone(entry);
        const value = stale.child[field];
        stale.child[field] =
          field === "attempt" ? value + 1 : value.slice(0, -1) + (value.endsWith("0") ? "1" : "0");
        await assert.rejects(executor.observe(stale));
      }
      await assert.rejects(executor.start(entry));
      await executor.pause(entry);
      await executor.verifyStopped(entry);
      await append({
        event: "dedicated_probe",
        first: { child: firstChild, spec: first.spec, dispatchIndex: 0 },
        resumed: { child: entry.child, spec: resumed.spec, dispatchIndex: 0 },
        sameTask: true,
        activationChanged: true,
        exactChildFencing: true,
        verifiedStopped: true,
        network: false,
      });
      return {
        content: [
          {
            type: "text",
            text: "Actual dedicated coordinator launch/resume and exact-child fencing passed",
          },
        ],
        details: {},
      };
    },
  });
}
