// #673: a start that fails returns an error instead of a job id, so the job it reserved must
// not send a completion notice later.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BackgroundJobManager } from "./manager.js";
import { JobStore } from "./store.js";

const root = await mkdtemp(join(tmpdir(), "background-job-failed-start-"));
try {
  const store = new JobStore(join(root, "state"), join(root, "runtime"));
  await store.initialize();
  const manager = new BackgroundJobManager(store, {
    async launch() {
      throw new Error("Tmux launch placement changed");
    },
    async paneState() {
      return { exists: false, dead: true };
    },
    async kill() {},
    async reap() {},
  });
  await assert.rejects(
    manager.start({ command: "true", cwd: root, sessionId: "failed-start-session" }),
    /Tmux launch placement changed/,
  );
  const ids = await store.listIdsReadOnly();
  assert.equal(ids.length, 1, "the failed start keeps its record for inspection");
  assert.ok((await store.readResult(ids[0]))?.status, "the record is terminal");
  assert.equal(await store.isNotified(ids[0]), true, "no completion notice will follow");
  console.log("failed-start: ok");
} finally {
  await rm(root, { recursive: true, force: true });
}
