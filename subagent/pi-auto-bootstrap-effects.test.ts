import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";
import { DelegatedGoalRegistry, type DelegatedGoalExecutor } from "../workflows/delegated-goals.ts";
import { goalRegistryFixture } from "../tests/goal-registry-fixture.ts";
import {
  DelegatedGoalNoEffectError,
  isDelegatedGoalLaunchFailure,
  isDelegatedGoalNoEffectError,
} from "../shared/delegated-goal-errors.ts";

test("helper allocated before RPC failure fences Start retries", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-bootstrap-effects-"));
  const lease = join(root, "fixture-helper-lease");
  const owner = "owner";
  const repository = "/workspace/project";
  const store = goalRegistryFixture();
  let helpers = 0;
  let activeHelper = false;
  let succeed = false;
  let assignment: any;
  let group: any;
  let lastLaunchError: unknown;
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.ready = () => true;
  manager.disposition = () => "native";
  manager.save = () => {};
  manager.refresh = async () => {};
  manager.owned = (_owner: string, id: string) => (group?.id === id ? group : undefined);
  manager.manifest = () => ({});
  manager.tmux = { resolveCaller: async () => {}, waitReady: async () => {} };
  manager.launch = async (
    spec: any,
    _owner: string,
    _cwd: string,
    _signal: unknown,
    update: any,
  ) => {
    assert.equal(activeHelper, false, "never allocate beside a retained helper");
    await mkdir(lease, { mode: 0o700 });
    await writeFile(
      join(lease, "owner.json"),
      JSON.stringify({ owner, goal: assignment.entryId }),
      { mode: 0o600 },
    );
    activeHelper = true;
    helpers++;
    group = {
      id: `job-${helpers}`,
      owner,
      children: [
        {
          taskId: "task",
          childId: `child-${helpers}`,
          attempt: helpers,
          state: succeed ? "waiting" : "failed",
          error: succeed ? undefined : "configuration failed after helper allocation",
          // Native model delivery did nothing. VM bootstrap allocated a helper.
          launch: { rec: "failed", started: false, noEffect: true },
          spec: { ...spec, assignedGoal: assignment },
        },
      ],
    };
    update({ details: { job_id: group.id } });
    if (!succeed) throw new Error("configuration failed after helper allocation");
    return { details: { job_id: group.id } };
  };
  const executor: DelegatedGoalExecutor = {
    async start(entry) {
      assignment = {
        entryId: entry.id,
        backend: "pi-auto",
        piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
        repos: [repository],
        policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
        goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
      };
      try {
        return await manager.launchGoal(
          owner,
          repository,
          { task: entry.text, model: "fixture/model" },
          assignment,
          undefined,
          undefined,
          undefined,
          [
            {
              name: "project",
              repository,
              assigned_branch: "feature",
              baseline_commit: "a".repeat(40),
            },
          ],
        );
      } catch (error) {
        lastLaunchError = error;
        throw error;
      }
    },
    async resume() {
      throw new Error("not used");
    },
    async pause() {
      throw new Error("not used");
    },
    async observe() {
      if (activeHelper) throw new Error("guarded helper cleanup is still required");
      return { status: "paused", executionStopped: true, waiting: null };
    },
    async verifyStopped() {
      if (activeHelper) throw new Error("helper remains allocated");
    },
  };
  const restore = () =>
    new DelegatedGoalRegistry(owner, executor, (state) => store.save(state), store.load(), {
      initial: store.loadIntent(),
      save: (intents) => store.saveIntent(intents),
    });
  const start = (registry: DelegatedGoalRegistry, requestId: string) => {
    const entry = registry.snapshot().entries[0];
    return registry.mutate(owner, {
      action: "goals.start",
      requestId,
      expectedGoalId: entry.id,
      expectedEntryRevision: entry.revision,
    });
  };
  try {
    const registry = restore();
    await registry.mutate(owner, {
      action: "goals.create",
      requestId: "create",
      expectedGoalId: null,
      objective: "bootstrap with a retained helper",
      repos: [repository],
    });
    await assert.rejects(start(registry, "start"), /failed after helper allocation/);
    assert.ok(isDelegatedGoalLaunchFailure(lastLaunchError));
    assert.equal(isDelegatedGoalNoEffectError(lastLaunchError), false);
    assert.equal(helpers, 1);
    assert.equal(group.children[0].launchNoEffect, undefined);
    assert.equal(store.loadIntent().length, 1, "retain the durable allocation-failure intent");
    assert.equal(store.load().entries[0].child?.childId, "child-1");
    const restarted = restore();
    await assert.rejects(
      start(restarted, "retry-before-cleanup"),
      /recovery|reconciliation|cleanup/i,
    );
    assert.equal(helpers, 1, "restarting main must not permit a second helper");
    assert.equal(store.loadIntent().length, 1);
    const entry = restarted.snapshot().entries[0];
    // The fixture's normal guarded cleanup checks exact retained ownership first.
    assert.deepEqual(JSON.parse(await readFile(join(lease, "owner.json"), "utf8")), {
      owner,
      goal: entry.id,
    });
    await rm(lease, { recursive: true });
    activeHelper = false;
    await restarted.refresh();
    assert.equal(store.loadIntent().length, 1, "refresh alone must retain the allocation fence");
    succeed = true;
    // The explicit owner retry reconciles the exact stopped attempt before launching.
    await start(restarted, "retry-after-cleanup");
    assert.equal(store.loadIntent().length, 0, "guarded reconciliation permits the owner retry");
    assert.equal(helpers, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("missing job identity cannot turn allocated bootstrap failure into no effect", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-missing-bootstrap-identity-"));
  const lease = join(root, "fixture-helper-lease");
  const manager: any = Object.create(TuiNativeManager.prototype);
  manager.ready = () => true;
  manager.disposition = () => "native";
  manager.tmux = { resolveCaller: async () => {} };
  manager.launch = async (...args: any[]) => {
    // Real launch marks the effect boundary before allocating a helper.
    args[10]();
    await writeFile(lease, "allocated", { mode: 0o600 });
    throw new DelegatedGoalNoEffectError("failure after helper allocation");
  };
  try {
    await assert.rejects(
      manager.launchGoal(
        "owner",
        root,
        { task: "test", model: "fixture/model" },
        {
          entryId: "12345678-1234-4234-9234-123456789abc",
          backend: "pi-auto",
          piAutoWorkerBin: "/nix/store/pi-auto-worker/bin/pi-auto-worker",
          repos: [root],
          policy: { continuationLimits: { automaticTurns: null, noProgressTurns: null } },
          goalTools: ["goal_complete", "goal_blocked", "goal_wait", "update_progress"],
        },
        undefined,
        undefined,
        undefined,
        [
          {
            name: "project",
            repository: root,
            assigned_branch: "feature",
            baseline_commit: "a".repeat(40),
          },
        ],
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.ok(error.cause instanceof DelegatedGoalNoEffectError);
        assert.equal(isDelegatedGoalNoEffectError(error), false);
        return true;
      },
    );
    assert.equal(await readFile(lease, "utf8"), "allocated");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
