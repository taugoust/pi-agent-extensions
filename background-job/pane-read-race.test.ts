import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { test } from "node:test";
import { JobStore } from "./store.ts";
import { BackgroundJobManager } from "./manager.ts";

const exec = promisify(execFile);
const completed = {
  schemaVersion: 1,
  status: "completed",
  exitCode: 0,
  finishedAt: new Date().toISOString(),
};

test("adopted pane reconciliation returns the published winner", async () => {
  const root = await mkdtemp(join(tmpdir(), "job-read-pane-"));
  const socket = join(root, "tmux.sock");
  const tmux = process.env.TEST_TMUX || "tmux";
  const call = async (...args) => (await exec(tmux, ["-S", socket, ...args])).stdout.trim();
  try {
    const pane = await call(
      "-f",
      "/dev/null",
      "new-session",
      "-d",
      "-c",
      root,
      "-P",
      "-F",
      "#{pane_id}",
    );
    const store = new JobStore(join(root, "store"));
    await store.initialize();
    const manager = new BackgroundJobManager(store, {});
    const adopted = await manager.adoptPane({
      paneId: pane,
      socket,
      cwd: root,
      sessionId: "owner",
    });
    await call("kill-pane", "-t", pane);
    const publish = store.publishResult.bind(store);
    const winner = { ...completed, status: "cancelled", exitCode: null };
    store.publishResult = async (id, value) => {
      await publish(id, winner);
      return await publish(id, value);
    };
    const record = await manager.get(adopted.metadata.id);
    assert.deepEqual(record.result, await store.readResult(adopted.metadata.id));
    assert.equal(record.status, "cancelled");
  } finally {
    await call("kill-server").catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  }
});
