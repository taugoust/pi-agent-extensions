import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { BackgroundJobManager, ReapReservation } from "../background-job/manager.ts";
import { JobStore } from "../background-job/store.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { TuiWorkerServer, type TuiWorkerAdapter } from "./tui-worker-server.ts";
import { callTuiWorker, workerRequest } from "./tui-worker-client.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";

async function fixture(
  adapter: Partial<TuiWorkerAdapter>,
  run: (
    server: TuiWorkerServer,
    store: TuiWorkerStore,
    manifest: TuiWorkerManifest,
    shutdowns: () => number,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "pi-reap-jobs-"));
  const store = new TuiWorkerStore(root);
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 1,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  let shutdowns = 0;
  const server = new TuiWorkerServer(store, {
    isIdle: () => true,
    send() {},
    abort() {},
    shutdown() {
      shutdowns++;
    },
    ...adapter,
  });
  try {
    await server.start();
    await run(server, store, manifest, () => shutdowns);
  } finally {
    await new Promise((resolve) => setTimeout(resolve, 40));
    await server.close();
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "pre-reap cleanup preserves bounded output before seal and deduplicates successful " + "cleanup",
  async () => {
    let cleanups = 0;
    await fixture(
      {
        async prepareJobReap(preserve) {
          cleanups++;
          await preserve({
            jobs: [{ job_id: "job-fixture", status: "completed", output: "useful result" }],
          });
          return () => {
            throw new Error("successful seal must retain job reservation");
          };
        },
      },
      async (server, store, manifest) => {
        const reapRequest = workerRequest(manifest, { operation: "prepare_reap" }, "same");
        const result = await callTuiWorker(
          manifest,
          { operation: "prepare_reap" },
          { requestId: reapRequest.requestId },
        );
        assert.equal(result.ok, true);
        assert.deepEqual(
          await callTuiWorker(
            manifest,
            { operation: "prepare_reap" },
            {
              requestId: reapRequest.requestId,
            },
          ),
          result,
        );
        assert.equal(cleanups, 1);
        assert.equal(server.sealed, true);
        assert.match(
          await readFile(store.readState().jobCleanup!.artifact, "utf8"),
          /useful result/,
        );
      },
    );
  },
);

test(
  "failed reap receipts retain live control until an adopted job is resolved and " +
    "explicitly retried",
  async () => {
    let jobs!: BackgroundJobManager;
    const reservation = new ReapReservation();
    await fixture(
      {
        prepareJobReap: (preserve) =>
          reservation.prepare(() => jobs.reapSession("worker", preserve)),
        jobs: () => jobs.listReadOnlyOwners([{ sessionId: "worker" }]),
      },
      async (server, store, manifest, shutdowns) => {
        const jobStore = new JobStore(join(store.directory, "jobs"), join(store.directory, "run"));
        await jobStore.initialize();
        jobs = new BackgroundJobManager(jobStore, {});
        const log = join(store.directory, "job.log");
        await writeFile(log, "retained output\n");
        const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
          cwd: store.directory,
          stdio: "pipe",
        });
        const exited = once(child, "exit");
        try {
          await once(child, "spawn");
          const job = await jobs.adopt({
            pid: child.pid!,
            logPath: log,
            cwd: store.directory,
            sessionId: "worker",
          });
          const request = { operation: "prepare_reap" as const };
          const firstRequestId = workerRequest(manifest, request, "repairable").requestId;
          const response = await callTuiWorker(manifest, request, { requestId: firstRequestId });
          assert.equal(response.ok, false);
          assert.equal(response.code, "cleanup_failed");
          assert.equal(response.receipt, "failed");
          assert.equal(server.sealed, false);
          assert.equal(server.preparingReap, false);
          assert.equal(store.readState().sealed, false);
          assert.equal(shutdowns(), 0);
          assert.equal(child.exitCode, null);
          assert.equal(child.signalCode, null);
          const inventory = await callTuiWorker(manifest, {
            operation: "jobs",
            params: { action: "list" },
          });
          assert.equal(inventory.ok, true);
          assert.deepEqual(
            (inventory.data as any[]).map((record) => record.metadata.id),
            [job.metadata.id],
          );
          child.stdin.end();
          await exited;
          await jobs.reap(job.metadata.id, "worker");
          assert.deepEqual(
            await callTuiWorker(manifest, request, { requestId: firstRequestId }),
            response,
          );
          const retryRequestId = workerRequest(manifest, request, "repairable-retry").requestId;
          assert.notEqual(retryRequestId, firstRequestId);
          const retried = await callTuiWorker(manifest, request, { requestId: retryRequestId });
          assert.equal(retried.ok, true);
          assert.equal(server.sealed, true);
        } finally {
          child.kill();
          await exited;
        }
      },
    );
  },
);

test(
  "human-start race during asynchronous cleanup aborts reservation, never seals or shuts " + "down",
  async () => {
    let enter!: () => void,
      finish!: () => void,
      releases = 0;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    await fixture(
      {
        async prepareJobReap(preserve) {
          enter();
          await pending;
          await preserve({ jobs: [] });
          return () => {
            releases++;
          };
        },
      },
      async (server, store, manifest, shutdowns) => {
        const reap = callTuiWorker(manifest, { operation: "prepare_reap" });
        await entered;
        assert.equal(server.preparingReap, true);
        assert.equal(
          store.readState().sealed,
          false,
          "temporary reservation must not be persisted as shutdown seal",
        );
        assert.equal(server.running(true), false);
        finish();
        const result = await reap;
        assert.equal(result.ok, false);
        assert.equal(releases, 1);
        assert.equal(shutdowns(), 0);
        assert.equal(
          server.running(true),
          true,
          "failed cleanup must not disable later human work",
        );
      },
    );
  },
);

test("idle decision opened during cleanup refuses reap and stays answerable", async () => {
  let worker!: TuiWorkerServer;
  let decision: Promise<string> | undefined;
  let releases = 0;
  await fixture(
    {
      async prepareJobReap(preserve) {
        decision = worker.requestIdleDecision({
          model: "m",
          idleMinutes: 5,
          contextPercent: 50,
        });
        // The fixture closes the worker, which rejects a decision the test never answered.
        decision.catch(() => undefined);
        await preserve({ jobs: [] });
        return () => {
          releases++;
        };
      },
    },
    async (server, store, manifest, shutdowns) => {
      worker = server;
      const reap = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(reap.ok, false);
      assert.equal(server.sealed, false);
      assert.equal(store.readState().sealed, false);
      assert.equal(releases, 1);
      assert.equal(shutdowns(), 0);
      const requestId = [...(server as any).idleDecisions.keys()][0];
      const answer = await callTuiWorker(manifest, {
        operation: "idle_decision",
        decisionRequestId: requestId,
        choice: "ignore",
      });
      assert.equal(answer.ok, true);
      assert.equal(await decision, "ignore");
    },
  );
});

test("missing controller and absent preservation verification refuse safely", async () => {
  for (const adapter of [
    {},
    {
      async prepareJobReap() {
        return () => {};
      },
    },
  ]) {
    await fixture(adapter, async (server, store, manifest, shutdowns) => {
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, false);
      assert.equal(store.readState().sealed, false);
      assert.equal(server.preparingReap, false);
      assert.equal(shutdowns(), 0);
    });
  }
});

test("idle-only cancellation refuses active work and accepts idle workers", async () => {
  let aborts = 0;
  await fixture(
    {
      abort() {
        aborts++;
      },
    },
    async (server, _store, manifest) => {
      server.running(true);
      const busy = await callTuiWorker(manifest, {
        operation: "cancel",
        idleOnly: true,
      });
      assert.equal(busy.ok, false);
      if (!busy.ok) assert.equal(busy.code, "busy");
      server.settled({ assistant: { stopReason: "stop", content: "done" } });
      const idle = await callTuiWorker(manifest, {
        operation: "cancel",
        idleOnly: true,
      });
      assert.equal(idle.ok, true, JSON.stringify(idle));
      assert.equal(aborts, 0);
    },
  );
});

test("finished Goal cleanup passes its narrow waiting-worker allowance", async () => {
  let received: unknown;
  await fixture(
    {
      goalState: () => ({ entryId: "goal-entry", status: "complete" }),
      async prepareJobReap(preserve, options) {
        received = options;
        await preserve({ jobs: [] });
        return () => {};
      },
    },
    async (server, _store, manifest) => {
      server.manifest.assignedGoal = {
        entryId: "goal-entry",
        policy: {},
        goalTools: [],
      } as any;
      const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(result.ok, true);
      assert.deepEqual(received, { allowFinishedWaiters: true });
    },
  );
});

test("authentication rejects foreign sessions and sibling epochs before cleanup", async () => {
  let invoked = 0;
  await fixture(
    {
      async prepareJobReap(preserve) {
        invoked++;
        await preserve({ jobs: [] });
        return () => {};
      },
    },
    async (_server, _store, manifest) => {
      for (const foreign of [
        { ...manifest, ownerSessionId: "other-session" },
        { ...manifest, workerEpoch: "0".repeat(32) },
        { ...manifest, controlToken: "0".repeat(64) },
      ]) {
        assert.equal((await callTuiWorker(foreign, { operation: "prepare_reap" })).ok, false);
      }
      assert.equal(invoked, 0);
    },
  );
});

test("oversized cleanup errors remain bounded authenticated responses", async () => {
  await fixture(
    {
      async prepareJobReap() {
        throw new Error("界".repeat(100000));
      },
    },
    async (_server, _store, manifest) => {
      const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.ok(Buffer.byteLength(result.message) < 9000);
        assert.ok(!result.message.includes("\ufffd"));
      }
    },
  );
});

test("artifact write failure prevents successful cleanup and keeps worker usable", async () => {
  let deleted = false;
  await fixture(
    {
      async prepareJobReap(preserve) {
        await preserve({ jobs: [] });
        deleted = true;
        return () => {};
      },
    },
    async (server, store, manifest) => {
      store.artifact = () => {
        throw new Error("disk full");
      };
      const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
      assert.equal(result.ok, false);
      assert.equal(deleted, false);
      assert.equal(server.sealed, false);
      assert.equal(server.running(), true);
    },
  );
});

test("opted coordinator cleans worktrees after jobs and before seal/shutdown", async () => {
  const calls: string[] = [];
  await fixture(
    {
      async prepareJobReap(preserve) {
        calls.push("jobs");
        await preserve({ jobs: [] });
        return () => calls.push("release");
      },
      async prepareWorktreeReap(options) {
        calls.push("worktrees");
        assert.deepEqual(options, {});
        return { removed: ["registered-worktree"] };
      },
      shutdown() {
        calls.push("shutdown");
      },
    },
    async (server, store, manifest) => {
      (server as any).manifest.cleanupWorktreesOnReap = true;
      assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, true);
      assert.deepEqual(calls.slice(0, 2), ["jobs", "worktrees"]);
      assert.equal(server.sealed, true);
      assert.match(
        await readFile(store.readState().jobCleanup!.artifact, "utf8"),
        /registered-worktree/,
      );
    },
  );
});

test(
  "worktree cleanup failure retains an opted-in coordinator for same-request " + "repair",
  async () => {
    let fail = true,
      cleanups = 0,
      shutdowns = 0;
    await fixture(
      {
        async prepareJobReap(preserve) {
          await preserve({ jobs: [] });
          return () => {};
        },
        async prepareWorktreeReap(options) {
          cleanups++;
          assert.deepEqual(options, {});
          if (fail) throw new Error("registry busy");
          return { removed: [] };
        },
        shutdown() {
          shutdowns++;
        },
      },
      async (server, store, manifest) => {
        // Install the policy in the server's already loaded manifest too, matching a
        // profile-created launch.
        (server as any).manifest.cleanupWorktreesOnReap = true;
        const request = { operation: "prepare_reap" as const };
        const firstRequestId = workerRequest(manifest, request, "worktree-retry").requestId;
        const first = await callTuiWorker(manifest, request, { requestId: firstRequestId });
        assert.equal(first.ok, false);
        assert.equal(server.sealed, false);
        assert.equal(server.preparingReap, false);
        assert.equal(store.readState().sealed, false);
        assert.equal(shutdowns, 0);
        fail = false;
        const retryRequestId = workerRequest(manifest, request, "worktree-retry-next").requestId;
        assert.equal(
          (await callTuiWorker(manifest, request, { requestId: retryRequestId })).ok,
          true,
        );
        assert.equal(cleanups, 2);
      },
    );
  },
);

test("force options reach policy cleanup without fabricating verification acceptance", async () => {
  let received: unknown;
  await fixture(
    {
      async prepareJobReap(preserve) {
        await preserve({ jobs: [] });
        return () => {};
      },
      async prepareWorktreeReap(options) {
        received = options;
        return { removed: [] };
      },
    },
    async (server, _store, manifest) => {
      (server as any).manifest.cleanupWorktreesOnReap = true;
      const result = await callTuiWorker(manifest, {
        operation: "prepare_reap",
        force: true,
        reason: "explicit cleanup",
      });
      assert.equal(result.ok, true);
      assert.deepEqual(received, { force: true, reason: "explicit cleanup" });
      assert.equal((server.state as any).verification?.status, undefined);
      assert.equal((server.state as any).verificationBypasses, undefined);
    },
  );
});

test("activity racing asynchronous worktree cleanup prevents seal and shutdown", async () => {
  let entered!: () => void,
    finish!: () => void,
    shutdowns = 0;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  await fixture(
    {
      async prepareJobReap(preserve) {
        await preserve({ jobs: [] });
        return () => {};
      },
      async prepareWorktreeReap() {
        entered();
        await gate;
        return { removed: [] };
      },
      shutdown() {
        shutdowns++;
      },
    },
    async (server, store, manifest) => {
      (server as any).manifest.cleanupWorktreesOnReap = true;
      const reap = callTuiWorker(manifest, { operation: "prepare_reap" });
      await started;
      server.running(true);
      finish();
      const result = await reap;
      assert.equal(result.ok, false);
      assert.equal(server.sealed, false);
      assert.equal(store.readState().sealed, false);
      assert.equal(shutdowns, 0);
    },
  );
});

test(
  "blocked policy cleanup preserves its full exact report without publishing a cleanup " + "seal",
  async () => {
    const report = {
      remainingWorktrees: Array.from({ length: 120 }, (_, i) => ({
        ownerSessionId: "nested-owner",
        taskId: `task-${i}`,
        childId: `child-${i}`,
        path: `/fixture/${i}/${"x".repeat(80)}`,
      })),
    };
    await fixture(
      {
        async prepareJobReap(preserve) {
          await preserve({ jobs: [] });
          return () => {};
        },
        async prepareWorktreeReap() {
          throw Object.assign(new Error("blocked: " + "x".repeat(12000)), { report });
        },
      },
      async (server, store, manifest, shutdowns) => {
        server.manifest.cleanupWorktreesOnReap = true;
        const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
        assert.equal(result.ok, false);
        const path = (result.data as any)?.worktreeCleanupFailure;
        assert.equal(typeof path, "string");
        const retained = JSON.parse(await readFile(path, "utf8"));
        assert.deepEqual(retained.report, report);
        assert.equal(retained.worktreeCleanupFailed, true);
        assert.equal(store.readState().jobCleanup, undefined);
        assert.equal(server.sealed, false);
        assert.equal(shutdowns(), 0);
      },
    );
  },
);

test(
  "no-policy worker ignores optional worktree cleanup and true policy requires its " + "callback",
  async () => {
    let calls = 0;
    await fixture(
      {
        async prepareJobReap(preserve) {
          await preserve({ jobs: [] });
          return () => {};
        },
        async prepareWorktreeReap() {
          calls++;
          return {};
        },
      },
      async (_server, _store, manifest) => {
        assert.equal((await callTuiWorker(manifest, { operation: "prepare_reap" })).ok, true);
        assert.equal(calls, 0);
      },
    );
    await fixture(
      {
        async prepareJobReap(preserve) {
          await preserve({ jobs: [] });
          return () => {};
        },
      },
      async (server, store, manifest) => {
        (server as any).manifest.cleanupWorktreesOnReap = true;
        const result = await callTuiWorker(manifest, { operation: "prepare_reap" });
        assert.equal(result.ok, false);
        assert.equal(server.sealed, false);
        assert.equal(store.readState().sealed, false);
      },
    );
  },
);
