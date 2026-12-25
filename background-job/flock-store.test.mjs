import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, lstat, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
const { JobStore } = await import("./store.js").catch(() => import("./store.ts"));
const { worktreeLock } = await import("../shared/worktree-lock.js").catch(
  () => import("../shared/worktree-lock.ts"),
);
async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), "store-flock-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const held = (path) => spawnSync("flock", ["-n", "-E", "75", path, "true"]).status === 75;

for (const fails of [false, true]) {
  test(`ownership is checked after a callback that ${fails ? "throws" : "returns"}`, async () => {
    await isolated(async (root) => {
      const failure = new Error("callback error");
      await assert.rejects(
        new JobStore(root).withLock(async () => {
          await rename(join(root, ".lock"), join(root, "old"));
          await writeFile(join(root, ".lock"), "successor", { mode: 0o600 });
          if (fails) throw failure;
        }),
        (error) => error !== failure,
      );
    });
  });
}

for (const killGroup of [false, true]) {
  const target = killGroup ? "group" : "parent";
  test(`kernel crash release and fail-fast acquisition with ${target} kill`, async () => {
    await isolated(async (root) => {
      const path = join(root, "lock");
      await writeFile(path, "", { mode: 0o600 });
      // Only the observed parent holds the lock, so its exit proves that the kernel released it.
      const child = spawn("flock", ["--close", path, "sh", "-c", "printf ready; exec sleep 60"], {
        stdio: ["ignore", "pipe", "inherit"],
        detached: true,
      });
      try {
        await once(child.stdout, "data");
        assert.equal(held(path), true);
        assert.equal(await worktreeLock(path), undefined);
        const exit = once(child, "exit");
        process.kill(killGroup ? -child.pid : child.pid, "SIGKILL");
        await exit;
        const release = await worktreeLock(path);
        assert.ok(release);
        assert.equal(held(path), true);
        await release();
        assert.equal(held(path), false);
        assert.equal((await lstat(path)).isFile(), true);
      } finally {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    });
  });
}

test("abort during open rejects without spawning a flock waiter", async () => {
  await isolated(async (root) => {
    const path = join(root, "lock");
    const release = await worktreeLock(path);
    const controller = new AbortController();
    const fs = createRequire(import.meta.url)("node:fs/promises");
    const cp = createRequire(import.meta.url)("node:child_process");
    const realOpen = fs.open;
    const realSpawn = cp.spawn;
    let spawned = false;
    fs.open = async (...args) => {
      const handle = await realOpen(...args);
      controller.abort();
      return handle;
    };
    cp.spawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(worktreeLock(path, { waitMs: 500, signal: controller.signal }), {
        name: "AbortError",
      });
      assert.equal(spawned, false);
    } finally {
      fs.open = realOpen;
      cp.spawn = realSpawn;
      syncBuiltinESMExports();
      await release();
    }
  });
});
