import { registerHooks } from "node:module";
import { promises as fs, readFileSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent")
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const getAgentDir=()=>process.env.LOCK_TEST_ROOT",
      };
    if (context.parentURL?.endsWith("/shared/subagent-worktrees.ts")) {
      if (specifier.includes("/git.ts"))
        return {
          shortCircuit: true,
          url:
            "data:text/javascript,export const addWorktree=0,currentWorktreePath=0," +
            "defaultWorktreePath=0,listWorktrees=0,pathEntryExists=0,resolveCommit=0," +
            "unresolvableSymlinkAncestor=0,validateBranch=0",
        };
      if (specifier.includes("settings"))
        return {
          shortCircuit: true,
          url: "data:text/javascript,export function loadWorktreeSettings(){}",
        };
    }
    return next(specifier, context);
  },
});
const { serialized, withRepositoryAllocations } = await import("./subagent-worktrees.ts");
const { tryWorktreeLock } = await import("./worktree-lock.ts");
const owner = {
  hostname: hostname(),
  machineId: readFileSync("/etc/machine-id", "utf8").trim(),
  bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
  pidNamespace: readlinkSync("/proc/self/ns/pid"),
  pid: 2147483000,
  processToken: "2147483000:1",
  nonce: "a".repeat(32),
};
async function fixture(action) {
  const root = await fs.mkdtemp(join(tmpdir(), "worktree-lock-"));
  process.env.LOCK_TEST_ROOT = root;
  const registry = join(root, "state", "subagent-worktrees-v1");
  await fs.mkdir(registry, { recursive: true, mode: 0o700 });
  try {
    await action(registry);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    delete process.env.LOCK_TEST_ROOT;
  }
}
async function stale(lock, record = owner) {
  await fs.mkdir(lock, { mode: 0o700 });
  await fs.writeFile(join(lock, `owner-${record.nonce}`), JSON.stringify(record), { mode: 0o600 });
}
test("record mutation recovers a dead holder and rereads protected state", async () => {
  await fixture(async (registry) => {
    const lock = join(
      registry,
      `${createHash("sha256").update("parent\0task").digest("hex")}.json.lock`,
    );
    await stale(lock);
    let called = false;
    await serialized("parent", "task", async () => {
      called = true;
    });
    assert.equal(called, true);
    await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  });
});
test("allocation recovers a dead holder", async () => {
  await fixture(async (registry) => {
    const lock = join(
      registry,
      `allocation-${createHash("sha256").update("repo").digest("hex")}.lock`,
    );
    await stale(lock);
    const signal = AbortSignal.timeout(250);
    let called = false;
    await withRepositoryAllocations(["repo"], signal, async () => {
      called = true;
    });
    assert.equal(called, true);
  });
});
test("foreign and unknown holders are never stolen", async () => {
  const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
  const live = {
    ...owner,
    pid: process.pid,
    processToken: `${process.pid}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`,
  };
  for (const record of [
    { ...owner, hostname: "another-host" },
    { ...owner, machineId: "" },
    { ...owner, pidNamespace: "another-namespace" },
    live,
  ]) {
    await fixture(async (registry) => {
      const lock = join(
        registry,
        `${createHash("sha256").update("parent\0task").digest("hex")}.json.lock`,
      );
      await stale(lock, record);
      await assert.rejects(serialized("parent", "task", async () => assert.fail()));
      assert.deepEqual(JSON.parse(await fs.readFile(join(lock, `owner-${record.nonce}`))), record);
    });
  }
});
test("concurrent lock publication and release never replace an active holder", async () => {
  await fixture(async (registry) => {
    const lock = join(registry, "contended.lock");
    let active = 0;
    let acquired = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const release = await tryWorktreeLock(lock);
          if (!release) continue;
          acquired++;
          active++;
          assert.equal(active, 1);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
          await release();
        }
      }),
    );
    assert.ok(acquired > 0);
    assert.equal(active, 0);
    await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  });
});
