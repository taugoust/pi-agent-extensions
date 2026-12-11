import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";
import { WatchManager } from "./watch.ts";
import { readWatch, saveWatch, scanWatch } from "./watch-runner.mjs";
import { processStartToken } from "./tmux.ts";

for (const cleanup of [
  "scan",
  "receipt",
  "unwatch",
  "startup",
  "reap",
  "multiple",
  "owner-stop",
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
      const manager = new BackgroundJobManager(store, {});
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
      await writeFile(store.path(id, "output.log"), "last line\n");
      if (cleanup === "bounded") {
        const info = await stat(store.path(id, "output.log"));
        await writeFile(
          store.path(id, "output-position.json"),
          JSON.stringify({
            schemaVersion: 1,
            start: 100,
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
      const second =
        cleanup === "multiple"
          ? await watches.create(root, {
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
      if (["unwatch", "startup", "reap", "owner-stop"].includes(cleanup)) {
        if (cleanup === "owner-stop")
          await new JobStore(join(watches.root, "lock-state")).withLock(async (assertOwned) => {
            await watches.beginOwnerSettlementLocked(assertOwned);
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
        if (cleanup === "owner-stop") {
          const stopped = await watches.events(watch.watch_id, 0);
          assert.equal(stopped.status, "stopped");
          assert.equal(stopped.events.at(-1).kind, "stopped");
          assert.equal(stopped.events.at(-1).reason, "dead-owner-reap");
          assert.ok(await stat(retained), "unread job output remains available after settlement");
          return;
        }
        await assert.rejects(stat(retained), { code: "ENOENT" });
        return;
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
      if (second) {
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
