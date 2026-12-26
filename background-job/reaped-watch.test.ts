import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";
import { WatchManager } from "./watch.ts";
import { readWatch, saveWatch, scanSupervisedWatch, scanWatch } from "./watch-runner.mjs";
import { step as watchStep } from "./watch-machine.mjs";
import { processStartToken } from "./tmux.ts";

for (const cleanup of [
  "scan",
  "receipt",
  "unwatch",
  "startup",
  "reap",
  "multiple",
  "legacy-owner",
  "owner-stop",
  "owner-retry",
  "owner-create-retry",
  "live-startup",
  "live-pane",
  "bounded",
]) {
  const receipt = cleanup === "receipt";
  test(`reaped watch output is released by ${cleanup}`, async () => {
    const root = await mkdtemp(join(tmpdir(), "reaped-watch-"));
    try {
      const store = new JobStore(root);
      await store.initialize();
      const manager = new BackgroundJobManager(store, { async reap() {} });
      const id = `job-${"b".repeat(24)}`;
      await store.create(
        {
          schemaVersion: 1,
          id,
          sessionId: "owner",
          command: ":",
          cwd: root,
          shell: "/bin/sh",
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
        },
        ":",
        Buffer.alloc(0),
      );
      if (cleanup === "legacy-owner")
        await store.writeLaunch(id, {
          schemaVersion: 1,
          windowId: "@0",
          paneId: "%0",
          panePid: process.pid,
          paneStartToken: await processStartToken(process.pid),
          launchedAt: new Date().toISOString(),
        });
      await writeFile(store.path(id, "output.log"), "last line\n");
      {
        const info = await stat(store.path(id, "output.log"));
        await writeFile(
          store.path(id, "output-position.json"),
          JSON.stringify({
            schemaVersion: 1,
            start: cleanup === "bounded" ? 100 : 0,
            inode: info.ino,
            size: info.size,
          }),
          { mode: 0o600 },
        );
      }
      await store.publishResult(id, {
        schemaVersion: 1,
        status: "completed",
        exitCode: 0,
        finishedAt: new Date().toISOString(),
      });
      const watches = new WatchManager(
        {
          store,
          get: manager.get.bind(manager),
          async start() {
            return { metadata: { id: `job-${"c".repeat(24)}` } };
          },
        },
        "owner",
      );
      const watch = await watches.create(root, {
        job_id: id,
        from: "start",
        patterns: [{ name: "line", match: "line" }],
      });
      // Legacy native panes can be adopted by a new session without changing their job ID.
      // A watch belonging to the former owner must retain its unread bytes across that transfer.
      const nextOwner =
        cleanup === "legacy-owner" ? new WatchManager(watches.jobs, "next-owner") : watches;
      if (cleanup === "legacy-owner")
        await store.replaceMetadata({ ...(await store.readMetadata(id)), sessionId: "next-owner" });
      const second =
        cleanup === "multiple" || cleanup === "legacy-owner"
          ? await nextOwner.create(root, {
              job_id: id,
              from: "start",
              patterns: [{ name: "line", match: "line" }],
            })
          : undefined;
      if (["live-startup", "live-pane"].includes(cleanup)) {
        const serviceId = `job-${"c".repeat(24)}`;
        await store.create(
          {
            ...(await store.readMetadata(id)),
            id: serviceId,
          },
          ":",
          Buffer.alloc(0),
        );
        if (cleanup === "live-pane") {
          await store.writeLaunch(serviceId, {
            schemaVersion: 1,
            windowId: "@0",
            paneId: "%0",
            panePid: process.pid,
            paneStartToken: await processStartToken(process.pid),
            launchedAt: new Date().toISOString(),
          });
        } else
          await writeFile(
            store.path(serviceId, "process.json"),
            JSON.stringify({
              schemaVersion: 1,
              pid: process.pid,
              startToken: await processStartToken(process.pid),
              startedAt: new Date().toISOString(),
            }),
            { mode: 0o600 },
          );
      }
      if (receipt) {
        store.removeOnce = async () => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        };
      }
      await manager.reap(id);
      const retained = join(root, "watch-output", id);
      assert.ok(await stat(retained));
      if (["live-startup", "live-pane"].includes(cleanup)) {
        await store.initialize();
        assert.ok(await stat(retained));
      }
      if (
        ["unwatch", "startup", "reap", "owner-stop", "owner-retry", "owner-create-retry"].includes(
          cleanup,
        )
      ) {
        if (["owner-retry", "owner-create-retry"].includes(cleanup)) {
          const reason = cleanup === "owner-retry" ? "dead-owner-reap" : "session-shutdown";
          await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
            await watches.beginOwnerSettlementLocked(reason, assertOwned);
            await assert.rejects(
              watches.settleOwnerLocked(reason, async () => {
                throw new Error("interrupted settlement");
              }),
            );
          });
          assert.ok(await stat(join(watches.root, "owner-settling")));
          if (cleanup === "owner-retry") await watches.recover();
          else {
            const retryLog = join(root, "retry.log");
            await writeFile(retryLog, "line\n");
            const retried = await watches.create(root, {
              log_path: retryLog,
              patterns: [{ name: "retry", match: "line" }],
            });
            assert.equal(retried.status, "running");
          }
          const settled = await watches.events(watch.watch_id, 0);
          assert.equal(settled.status, "stopped");
          assert.equal(settled.events.at(-1).reason, reason);
          await assert.rejects(stat(join(watches.root, "owner-settling")), { code: "ENOENT" });
        }
        if (cleanup === "owner-stop")
          await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
            await watches.beginOwnerSettlementLocked("dead-owner-reap", assertOwned);
            await watches.settleOwnerLocked("dead-owner-reap", assertOwned);
            assert.equal(
              saveWatch(join(watches.root, `${watch.watch_id}.json`), {
                ...readWatch(join(watches.root, `${watch.watch_id}.json`)),
                status: "running",
              }),
              false,
              "an in-flight runner cannot overwrite the settled state",
            );
            await watches.finishOwnerSettlementLocked(assertOwned);
          });
        if (cleanup === "unwatch") await watches.stop(watch.watch_id);
        if (cleanup === "startup") await store.initialize();
        if (cleanup === "reap")
          await manager.reap(id).catch((error) => {
            assert.equal(error.code, "BACKGROUND_JOB_NOT_FOUND");
          });
        if (["owner-stop", "owner-retry", "owner-create-retry"].includes(cleanup)) {
          await store.sweepWatchedOutput();
          const stopped = await watches.events(watch.watch_id, 0);
          assert.equal(stopped.status, "stopped");
          assert.equal(stopped.events.at(-1).kind, "stopped");
          assert.equal(
            stopped.events.at(-1).reason,
            cleanup === "owner-create-retry" ? "session-shutdown" : "dead-owner-reap",
          );
          assert.ok(await stat(retained), "unread job output remains available after settlement");
          if (cleanup === "owner-stop") {
            await watches.stop(watch.watch_id);
            await assert.rejects(stat(retained), { code: "ENOENT" });
          }
          return;
        }
        await assert.rejects(stat(retained), { code: "ENOENT" });
        return;
      }
      if (cleanup === "legacy-owner") {
        const scannedNext = scanWatch(
          join(nextOwner.root, `${second!.watch_id}.json`),
          Date.now() + 10_000,
        );
        assert.equal(scannedNext.status, "completed");
        assert.ok(await stat(retained), "the former owner's unread watch still needs the bytes");
      }
      const file = join(watches.root, `${watch.watch_id}.json`);
      const scanned = scanWatch(file, Date.now() + 10_000);
      assert.equal(scanned.status, "completed");
      const events = await watches.events(watch.watch_id, 0);
      assert.deepEqual(
        events.events.filter((e) => e.kind === "match").map((e) => e.text),
        ["last line"],
      );
      assert.equal(events.events.at(-1).kind, "terminal");
      if (second && cleanup !== "legacy-owner") {
        assert.ok(await stat(retained));
        const scannedSecond = scanWatch(
          join(watches.root, `${second.watch_id}.json`),
          Date.now() + 10_000,
        );
        assert.equal(scannedSecond.status, "completed");
      }
      await assert.rejects(stat(retained), { code: "ENOENT" });
      assert.equal(events.events.at(-1).status, "reaped");
      assert.equal(
        (await watches.list(undefined, true)).filter((w) => w.status === "running").length,
        0,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

const replacementWatchTitle =
  "replacement watches follow live output after owner cleanup and report unreadable sources";
test(replacementWatchTitle, async () => {
  const root = await mkdtemp(join(tmpdir(), "watch-restart-"));
  try {
    const store = new JobStore(root);
    await store.initialize();
    const id = `job-${"d".repeat(24)}`;
    const metadata = {
      schemaVersion: 1,
      id,
      sessionId: "owner",
      command: ":",
      cwd: root,
      shell: "/bin/sh",
      createdAt: new Date().toISOString(),
      ownerPid: process.pid,
      supervised: { sessionId: "agentsh", requestId: "request", cwd: root },
    };
    await store.create(metadata, ":", Buffer.alloc(0));
    const log = store.path(id, "output.log");
    const position = store.path(id, "output-position.json");
    const publishPosition = async () => {
      const info = await stat(log);
      await writeFile(
        position,
        JSON.stringify({ schemaVersion: 1, start: 0, inode: info.ino, size: info.size }),
      );
    };
    await writeFile(log, "");
    await publishPosition();
    const service = {
      store,
      async get() {
        return { metadata, status: "running" };
      },
      async start() {
        return { metadata: { id: `job-${"e".repeat(24)}` } };
      },
    };
    const watches = new WatchManager(service, "owner");
    const request = {
      job_id: id,
      from: "start" as const,
      patterns: [{ name: "alert", match: "ALERT" }],
      poll_ms: 250,
    };
    const original = await watches.create(root, request);
    // Crash recovery preserves unread output and stops the old watch, not the live job.
    await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
      await watches.beginOwnerSettlementLocked("dead-owner-reap", assertOwned);
      await watches.reconcileOwnerSettlementLocked(assertOwned);
    });
    assert.equal((await watches.events(original.watch_id)).status, "stopped");
    const retained = join(root, "watch-output", id);
    assert.equal(await readFile(join(retained, "output.log"), "utf8"), "");
    const restarted = new WatchManager({ ...service, store: new JobStore(root) }, "owner");
    const replacement = await restarted.create(root, request, undefined, () => {
      throw new Error("Owned output must not acquire an external log lease");
    });
    const file = join(restarted.root, `${replacement.watch_id}.json`);
    assert.equal(readWatch(file).path, log);
    assert.equal(readWatch(file).jobOutput.position, position);
    assert.equal(readWatch(file).supervised, undefined);
    await appendFile(log, "ALERT after restart\n");
    await publishPosition();
    let scanned = scanWatch(file, 1000);
    assert.equal(scanned.status, "running");
    assert.deepEqual(
      scanned.events.filter((event) => event.kind === "match").map((event) => event.text),
      ["ALERT after restart"],
    );

    // An old retained snapshot must not mask a missing current position or log.
    for (const missing of [position, log]) {
      await rm(missing);
      scanned = scanWatch(file, scanned.nextPoll);
      assert.equal(scanned.events.at(-1).kind, "read-error");
      assert.equal(scanned.status, "running");
      if (missing === position) await publishPosition();
      else await writeFile(log, "ALERT after restart\nALERT recovered\n");
    }
    await publishPosition();
    scanned = scanWatch(file, scanned.nextPoll);
    assert.ok(scanned.events.some((event) => event.kind === "recovered"));

    // Reaping must refresh the earlier owner-cleanup snapshot before switching to it.
    await appendFile(log, "ALERT final output after restart\n");
    await publishPosition();
    await store.publishResult(id, {
      schemaVersion: 1,
      status: "completed",
      exitCode: 0,
      finishedAt: new Date().toISOString(),
    });
    await new BackgroundJobManager(store, {}).reap(id);
    scanned = scanWatch(file, scanned.nextPoll);
    assert.equal(scanned.status, "completed");
    assert.ok(scanned.events.some((event) => event.text === "ALERT final output after restart"));

    // A readable but mismatched position is also an unreadable output snapshot.
    await mkdir(store.jobDir(id), { recursive: true });
    await writeFile(store.path(id, "metadata.json"), JSON.stringify(metadata));
    await writeFile(log, "ALERT mismatched\n");
    saveWatch(file, { ...readWatch(file), status: "running", offset: 0 });
    await writeFile(position, JSON.stringify({ schemaVersion: 1, start: 0, inode: -1, size: 0 }));
    scanned = scanWatch(file, scanned.nextPoll);
    assert.equal(scanned.events.at(-1).kind, "read-error");

    // External supervised logs keep their lease path and surface a missing file or refused lease.
    for (const failure of ["ENOENT", "read_lease_invalid", "conflict", "empty"]) {
      const supervisedFile = join(restarted.root, `${failure}.json`);
      saveWatch(supervisedFile, {
        ...readWatch(file),
        events: [],
        sequence: 0,
        offset: 0,
        nextPoll: 0,
        lastError: undefined,
        jobOutput: undefined,
        resultPath: undefined,
        supervised: { path: log },
        leasing: true,
        lease: { token: "fixture-token" },
      });
      const result = await scanSupervisedWatch(supervisedFile, 1000, async () => {
        if (failure === "empty")
          return { device: 1, inode: 2, size: 10, byteOffset: 0, content: Buffer.alloc(0) };
        throw Object.assign(new Error(failure), {
          code: failure,
          ...(failure === "conflict" ? { status: 409 } : {}),
        });
      });
      assert.ok(
        result.events.some((event) => event.kind === "read-error"),
        failure,
      );
      assert.equal(result.status, "running");
      assert.equal(result.offset, 0);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const ownerSettlementRaceTitle =
  "owner settlement prevents an in-flight supervised scan from restoring running state";
test(ownerSettlementRaceTitle, async () => {
  const root = await mkdtemp(join(tmpdir(), "watch-settlement-race-"));
  try {
    const store = new JobStore(root);
    await store.initialize();
    const watches = new WatchManager({ store }, "race-owner");
    const id = `watch-${"9".repeat(24)}`;
    await mkdir(watches.root, { recursive: true, mode: 0o700 });
    const file = join(watches.root, `${id}.json`);
    saveWatch(
      file,
      watchStep(
        {},
        {
          type: "create-record",
          now: Date.now(),
          from: "start",
          info: { size: 0 },
          record: {
            version: 1,
            id,
            owner: "race-owner",
            path: join(root, "supervised.log"),
            cwd: root,
            patterns: [{ name: "line", match: "line" }],
            pollMs: 250,
            supervised: { sessionId: "supervised-session", socketPath: "/fixture.sock" },
          },
        },
      ).state,
    );
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let finishRead!: () => void;
    const blockedRead = new Promise<void>((resolve) => (finishRead = resolve));
    const pending = scanSupervisedWatch(file, Date.now(), async () => {
      markStarted();
      await blockedRead;
      return {
        device: 1,
        inode: 2,
        size: 4,
        byteOffset: 0,
        nextByteOffset: 4,
        eof: true,
        content: Buffer.from("line"),
      };
    });
    await started;
    await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
      await watches.beginOwnerSettlementLocked("session-shutdown", assertOwned);
      await watches.settleOwnerLocked("session-shutdown", assertOwned);
    });
    finishRead();
    assert.equal((await pending).status, "running");
    assert.equal(readWatch(file).status, "stopped");
    assert.equal(readWatch(file).events.at(-1).kind, "stopped");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
