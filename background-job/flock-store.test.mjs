import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, lstat, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
const { JobStore } = await import("./store.js").catch(() => import("./store.ts"));
const { worktreeLock } = await import("../shared/worktree-lock.js").catch(
  () => import("../shared/worktree-lock.ts"),
);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const gate = () => {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
};
const kinds = [
  ["state", (s, f) => s.withLock(f)],
  ["runtime", (s, f) => s.withRuntimeLock(f)],
  ["retention", (s, f) => s.withRetentionLock(f)],
  ["session", (s, f) => s.withSessionLock("session", f)],
  ["job", (s, f) => s.withJobLock(`job-${"1".repeat(24)}`, f)],
  ["pane", (s, f) => s.withPaneLock("pane", f)],
];
async function isolated(run) {
  const root = await mkdtemp(join(tmpdir(), "store-flock-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const held = (path) => spawnSync("flock", ["-n", "-E", "75", path, "true"]).status === 75;

for (const [kind, lock] of kinds) {
  test(`${kind} uses flock and preserves wait, timeout and error release`, async () => {
    await isolated(async (root) => {
      const store = new JobStore(root);
      await store.initialize();
      const entered = gate();
      const resume = gate();
      let saved;
      const active = lock(store, async (assertOwned) => {
        saved = assertOwned;
        entered.resolve();
        await resume.promise;
      });
      await entered.promise;
      const paths = [];
      for (const directory of [root, store.jobsRoot]) {
        for (const name of await readdir(directory))
          if (name.startsWith(".") && name.includes("lock")) paths.push(join(directory, name));
      }
      assert.equal(paths.length, 1);
      assert.equal((await lstat(paths[0])).isFile(), true);
      assert.equal(held(paths[0]), true);
      const start = Date.now();
      let reached = false;
      await assert.rejects(lock(new JobStore(root), async () => (reached = true)));
      assert.equal(reached, false);
      assert.ok(Date.now() - start >= 4_900);
      const waiting = lock(new JobStore(root), async () => (reached = true));
      await pause(40);
      assert.equal(reached, false);
      resume.resolve();
      await active;
      await waiting;
      assert.equal(reached, true);
      await assert.rejects(saved());
      const failure = new Error("operation failed");
      await assert.rejects(
        lock(store, async () => {
          throw failure;
        }),
        (e) => e === failure,
      );
      await lock(store, async () => {});
      const files = [...(await readdir(root)), ...(await readdir(store.jobsRoot))];
      assert.equal(
        files.some((n) => /-candidate-|-retired-/.test(n)),
        false,
      );
    });
  });
}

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

test("kernel crash release and fail-fast acquisition", async () => {
  await isolated(async (root) => {
    const path = join(root, "lock");
    await writeFile(path, "", { mode: 0o600 });
    const child = spawn("flock", [path, "sh", "-c", "printf ready; exec sleep 60"], {
      stdio: ["ignore", "pipe", "inherit"],
      detached: true,
    });
    try {
      await once(child.stdout, "data");
      assert.equal(held(path), true);
      assert.equal(await worktreeLock(path), undefined);
      const exit = once(child, "exit");
      process.kill(-child.pid, "SIGKILL");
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

test("an old candidate publisher refuses the persistent flock file", async () => {
  await isolated(async (root) => {
    const path = join(root, ".lock");
    const candidate = join(root, ".lock-candidate-old");
    await mkdir(candidate);
    await writeFile(join(candidate, "owner-old"), "owner");
    // The old publishLockCandidate directory check. Even after release it cannot publish.
    const publish = async () => {
      const before = await lstat(path);
      if (!before.isDirectory() || (await readdir(path)).length !== 0) return false;
      await rename(candidate, path);
      return true;
    };
    await new JobStore(root).withLock(async () => {
      assert.equal(held(path), true);
      assert.equal(await publish(), false);
      const old = spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `import { lstat, readdir, rename } from "node:fs/promises";
          const [path, candidate] = process.argv.slice(1);
          const publish = ${publish.toString()};
          const deadline = Date.now() + 5_000;
          while (!(await publish())) {
            if (Date.now() >= deadline) { process.stdout.write("refused"); process.exit(0); }
            await new Promise(resolve => setTimeout(resolve, 25));
          }
          process.exit(1);`,
          path,
          candidate,
        ],
        { encoding: "utf8", timeout: 10_000 },
      );
      assert.equal(old.status, 0, old.stderr);
      assert.equal(old.stdout, "refused");
    });
    assert.equal(await publish(), false);
    assert.equal((await lstat(candidate)).isDirectory(), true);
  });
});

test("replacing a path while a waiter is blocked retries the new inode", async () => {
  await isolated(async (root) => {
    const path = join(root, "lock");
    const release = await worktreeLock(path);
    const waiting = worktreeLock(path, { waitMs: 1_000 });
    await pause(50);
    await rename(path, `${path}.old`);
    const successor = await worktreeLock(path);
    await assert.rejects(release.assertOwned());
    await release();
    await pause(50);
    assert.equal(held(path), true);
    await successor();
    const acquired = await waiting;
    assert.ok(acquired);
    assert.equal(held(path), true);
    await acquired();
  });
});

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
