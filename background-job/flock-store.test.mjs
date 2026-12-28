import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, lstat, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
const storeModule = new URL("./store.js", import.meta.url);
const { JobStore } = await import(storeModule.href).catch(() => {
  storeModule.pathname = storeModule.pathname.replace(/\.js$/, ".ts");
  return import(storeModule.href);
});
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

test("delivery lifetime survives job removal but not owner exit or job children", async () => {
  await isolated(async (root) => {
    await symlink(root, join(root, "alias"));
    const store = new JobStore(join(root, "store"));
    const alias = new JobStore(join(root, "alias", "store"));
    await store.initialize(false);
    const id = "job-000000000000000000000001",
      sessionFile = join(root, "session.jsonl");
    await writeFile(sessionFile, "", { mode: 0o600 });
    await store.create(
      {
        schemaVersion: 1,
        id,
        command: ":",
        cwd: root,
        shell: "bash",
        createdAt: new Date().toISOString(),
        ownerPid: process.pid,
        sessionId: "owner",
      },
      ":",
      Buffer.alloc(0),
    );
    const runtime = process.env.XDG_RUNTIME_DIR;
    delete process.env.XDG_RUNTIME_DIR;
    await assert.rejects(alias.claimDelivery(id, "owner", sessionFile));
    process.env.XDG_RUNTIME_DIR = join(root, "alias");
    await assert.rejects(alias.claimDelivery(id, "owner", sessionFile));
    process.env.XDG_RUNTIME_DIR = runtime;
    assert.equal(await alias.claimDelivery(id, "owner", sessionFile), "send");
    await rm(store.path(id, "delivery-claim.json"));
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { JobStore } from ${JSON.stringify(storeModule.href)};
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      const store = new JobStore(${JSON.stringify(join(root, "store"))});
      const claim = await store.claimDelivery('${id}', 'owner', ${JSON.stringify(sessionFile)});
      const job = spawn(process.execPath, ['-e',
        'require("net").createServer().listen(process.argv[1], () => console.log("ready"))',
        ${JSON.stringify(join(root, "job.sock"))}], { stdio: ['ignore', 'pipe', 'ignore'] });
      await once(job.stdout, 'data');
      process.send({ claim, pid: job.pid });
      process.stdin.resume();
    `,
      ],
      { stdio: ["pipe", "ignore", "inherit", "ipc"] },
    );
    let jobPid;
    try {
      const [ready] = await once(child, "message");
      jobPid = ready.pid;
      assert.equal(ready.claim, "send");
      const directory = store.jobDir(id),
        retired = `${directory}.removing`;
      await rename(directory, retired);
      await cp(retired, directory, { recursive: true });
      await rm(retired, { recursive: true });
      assert.equal(await alias.claimDelivery(id, "owner", sessionFile), "retry later");
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
      process.kill(jobPid, 0);
      const path = store.path(id, "delivery-claim.json");
      const prior = JSON.parse(await readFile(path, "utf8"));
      for (const blocked of [
        { ...prior, version: 1 },
        { ...prior, owner: { ...prior.owner, machineId: "foreign-host" } },
        { ...prior, sessionFile: undefined },
      ]) {
        await writeFile(path, JSON.stringify(blocked), { mode: 0o600 });
        assert.equal(await store.claimDelivery(id, "owner", sessionFile), "retry later");
      }
      await writeFile(path, JSON.stringify(prior), { mode: 0o600 });
      const retained = new JobStore(join(root, "retained"));
      await retained.initialize(false);
      await retained.create(await store.readMetadata(id), ":", Buffer.alloc(0));
      await writeFile(retained.path(id, "delivery-claim.json"), JSON.stringify(prior), {
        mode: 0o600,
      });
      assert.equal(await retained.claimDelivery(id, "owner", sessionFile), "send");
      assert.equal(
        await store.claimDelivery(id, "wrong-session", sessionFile),
        "already delivered",
      );
      assert.equal(await store.claimDelivery(id, "owner", sessionFile), "send");
    } finally {
      child.kill("SIGKILL");
      if (jobPid) process.kill(jobPid, "SIGKILL");
    }
  });
});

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
