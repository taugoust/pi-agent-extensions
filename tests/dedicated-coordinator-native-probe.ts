// Test-only actual dedicated-goal executor probe. All state belongs to the
// disposable native-profile fixture; all provider responses are synthetic.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, watch } from "node:fs";
import { readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import workflows from "../workflows/index.ts";
import progress from "../progress/index.ts";
import { goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { delegatedGoalExecutor } from "../workflows/goal-execution.ts";

function waitForPrivateRelease(file: string): Promise<void> {
  const releaseAll = join(dirname(file), "ALL");
  const released = () => existsSync(file) || existsSync(releaseAll);
  return new Promise((resolve) => {
    if (released()) return resolve();
    const watcher = watch(dirname(file), (_event, name) => {
      if ((name === null || name === basename(file) || name === "ALL") && released()) {
        watcher.close();
        resolve();
      }
    });
    if (released()) {
      watcher.close();
      resolve();
    }
  });
}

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

async function projectActualChild(child: any, owner: string) {
  const service = (globalThis as any).__paeHarnessReadOnlyV1?.subagents;
  assert.equal(service?.sessionId, owner);
  const inventory = await service.list({ sessionId: owner, limit: 50 });
  const task = inventory.items.find(
    (value: any) =>
      value.taskId === child.taskId &&
      value.childId === child.childId &&
      value.attempt === child.attempt,
  );
  assert(task, "actual dedicated worker must appear in read-only inventory");
  assert(
    task.status === "running" || task.status === "waiting",
    `live coordinator has unexpected native status ${task.status}`,
  );
  const source = await service.sessionSource({
    sessionId: owner,
    taskId: task.taskId,
    childId: task.childId,
    attempt: task.attempt,
    runtimeId: task.runtimeId,
  });
  assert.equal(source.taskId, task.taskId);
  assert.equal(source.childId, task.childId);
  assert.equal(source.attempt, task.attempt);
  assert.equal(source.status, "running");
  assert(source.sessionFile, "read-only source must expose the actual child session file");
  const entries = (await readFile(source.sessionFile, "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert(entries.length > 1, "read-only source must open the actual child transcript");
  return source;
}

async function readonlyTaskObservation(child: any, owner: string) {
  const service = (globalThis as any).__paeHarnessReadOnlyV1?.subagents;
  const page = await service.list({ sessionId: owner, limit: 50 });
  const row = page.items.find(
    (value: any) =>
      value.taskId === child.taskId &&
      value.childId === child.childId &&
      value.attempt === child.attempt,
  );
  if (!row) return { revision: page.revision, found: false };
  try {
    const source = await service.sessionSource({
      sessionId: owner,
      taskId: row.taskId,
      childId: row.childId,
      attempt: row.attempt,
      runtimeId: row.runtimeId,
    });
    return {
      revision: page.revision,
      found: true,
      rowStatus: row.status,
      rowReaped: row.reaped === true,
      sourceStatus: source.status,
      sourceReaped: source.reaped === true,
    };
  } catch (error) {
    return {
      revision: page.revision,
      found: true,
      rowStatus: row.status,
      rowReaped: row.reaped === true,
      sourceError: String(error),
    };
  }
}

export function registerDedicatedCoordinatorProbe(pi: any, append: (row: any) => Promise<void>) {
  progress(pi);
  workflows(pi);
  pi.registerTool({
    name: "fixture_dedicated_probe",
    label: "Offline dedicated coordinator probe",
    description: "Test-owned dedicated coordinator launch and resume",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute(_id: string, _params: unknown, _signal: unknown, _update: unknown, ctx: any) {
      const tmux = spawnSync("tmux", ["-V"], { encoding: "utf8" });
      await append({
        event: "tmux_path_probe",
        path: process.env.PATH,
        status: tmux.status,
        error: tmux.error?.message,
        output: tmux.stdout,
        network: false,
      });
      const executor = delegatedGoalExecutor as any;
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
      await executor.preflight(entry, "goals.start");
      const startPreparation = await executor.prepareStart(entry);
      entry.child = await executor.start(entry, startPreparation);
      executor.activate(entry, "start");
      await dispatched(entry.child.childId);
      const firstChild = structuredClone(entry.child);
      const first = await retainedManagedChild(firstChild, owner);
      const firstNative = await projectActualChild(firstChild, owner);
      const firstBeforeStop = await readonlyTaskObservation(firstChild, owner);
      const releaseRoot = process.env.PASEO_E2E_RELEASE_ROOT;
      const releaseFile = releaseRoot
        ? join(releaseRoot, `${firstChild.taskId}-${firstChild.childId}`)
        : undefined;
      if (process.env.PASEO_E2E_HOLD_CHILD === "1" && releaseFile)
        await waitForPrivateRelease(releaseFile);
      const routing = (globalThis as any).__paeSubagentRoutingV1;
      const selected = await routing.getSnapshot({ sessionId: owner });
      const provider = selected.selection?.providerId ?? "offline-profile-fixture";
      assert.equal(first.spec.model, `${provider}/gpt-6.1-sol:high`);
      assert.equal(first.spec.cleanupWorktreesOnReap, true);
      await executor.pause(entry);
      await executor.verifyStopped(entry);
      const firstAfterStop = await readonlyTaskObservation(firstChild, owner);
      await append({
        event: "readonly_reap_observation",
        taskId: firstChild.taskId,
        attempt: firstChild.attempt,
        before: firstBeforeStop,
        after: firstAfterStop,
        revisionBumped: firstBeforeStop.revision !== firstAfterStop.revision,
        network: false,
      });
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
      const resumedNative = await projectActualChild(entry.child, owner);
      const resumedBeforeStop = await readonlyTaskObservation(entry.child, owner);
      if (process.env.PASEO_E2E_HOLD_CHILD === "1" && releaseRoot)
        await waitForPrivateRelease(
          join(releaseRoot, `${entry.child.taskId}-${entry.child.childId}`),
        );
      assert.equal(firstNative.taskId, resumedNative.taskId);
      assert.equal(firstNative.attempt + 1, resumedNative.attempt);
      assert.notEqual(firstNative.childId, resumedNative.childId);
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
      const resumedAfterStop = await readonlyTaskObservation(entry.child, owner);
      await append({
        event: "readonly_reap_observation",
        taskId: entry.child.taskId,
        attempt: entry.child.attempt,
        before: resumedBeforeStop,
        after: resumedAfterStop,
        revisionBumped: resumedBeforeStop.revision !== resumedAfterStop.revision,
        network: false,
      });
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
