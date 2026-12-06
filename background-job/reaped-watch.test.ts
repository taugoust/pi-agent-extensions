import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";
import { WatchManager } from "./watch.ts";
import { scanWatch } from "./watch-runner.mjs";

for (const receipt of [false, true]) {
  test(`watch finishes after job reap with receipt ${receipt}`, async () => {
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
      if (receipt) {
        store.removeOnce = async () => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        };
      }
      await manager.reap(id);
      const file = join(watches.root, `${watch.watch_id}.json`);
      const scanned = scanWatch(file, Date.now() + 10_000);
      assert.equal(scanned.status, "completed");
      const events = await watches.events(watch.watch_id, 0);
      assert.equal(events.events.at(-1).kind, "terminal");
      assert.equal(events.events.at(-1).status, receipt ? "reaped" : "lost");
      assert.equal(
        (await watches.list(undefined, true)).filter((w) => w.status === "running").length,
        0,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
