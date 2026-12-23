import { registerHooks } from "node:module";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promises as fs, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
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
const { worktreeLock } = await import("./worktree-lock.ts");
const { processOwnerEnvironment } = await import("./process-owner.ts");
const owner = {
  ...processOwnerEnvironment(),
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
test("sibling linked harnesses contend on the common repository identity", async () => {
  await fixture(async () => {
    const root = process.env.LOCK_TEST_ROOT;
    const repository = join(root, "repository");
    const left = join(root, "left");
    const right = join(root, "right");
    execFileSync("git", ["init", repository]);
    execFileSync("git", [
      "-C",
      repository,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "initial",
    ]);
    for (const [path, branch] of [
      [left, "left"],
      [right, "right"],
    ])
      execFileSync("git", ["-C", repository, "worktree", "add", "-b", branch, path]);
    const prefix = readFileSync(fileURLToPath(import.meta.url), "utf8").split(
      "const { serialized, withRepositoryAllocations }",
    )[0];
    const script = join(root, "harness.mjs");
    await fs.writeFile(
      script,
      prefix +
        `
const { withRepositoryAllocations } = await import(
  ${JSON.stringify(new URL("./subagent-worktrees.ts", import.meta.url).href)}
);
const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"],
  { encoding: "utf8" }).trim();
await withRepositoryAllocations([common], undefined, async () => {
  const marker = process.env.LOCK_TEST_ROOT + "/exclusive";
  const handle = await fs.open(marker, "wx");
  process.stdout.write("entered\\n");
  await new Promise(resolve => setTimeout(resolve, 150));
  await handle.close();
  await fs.unlink(marker);
});
`,
    );
    const run = (cwd) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [script], { cwd, env: process.env });
        let errors = "";
        child.stderr.on("data", (data) => (errors += data));
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(errors))));
      });
    await Promise.all([run(left), run(right)]);
  });
});

/** Run `body` in a separate Node process that holds the lock at `lock` until killed. */
async function holdInChild(lock) {
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { worktreeLock } = await import(${JSON.stringify(
        new URL("./worktree-lock.ts", import.meta.url).href,
      )});
      if (!(await worktreeLock(process.argv[1]))) process.exit(3);
      process.stdout.write("held\\n");
      setInterval(() => {}, 1000);`,
      lock,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise((resolve, reject) => {
    child.stdout.once("data", resolve);
    child.once("exit", (code) => reject(new Error(`holder exited ${code}`)));
  });
  return child;
}
test("another process holding a record fails fast, and its crash frees the lock", async () => {
  await fixture(async (registry) => {
    const lock = join(
      registry,
      `${createHash("sha256").update("parent\0task").digest("hex")}.json.lock`,
    );
    const holder = await holdInChild(lock);
    await assert.rejects(serialized("parent", "task", async () => assert.fail()));
    const exited = new Promise((resolve) => holder.once("exit", resolve));
    holder.kill("SIGKILL");
    await exited;
    let called = false;
    await serialized("parent", "task", async () => {
      called = true;
    });
    assert.equal(called, true);
  });
});
test("allocation waits for another process and can be cancelled while waiting", async () => {
  await fixture(async (registry) => {
    const lock = join(
      registry,
      `allocation-${createHash("sha256").update("repo").digest("hex")}.lock`,
    );
    const holder = await holdInChild(lock);
    let called = false;
    await assert.rejects(
      withRepositoryAllocations(["repo"], AbortSignal.timeout(200), async () => {
        called = true;
      }),
      { name: "TimeoutError" },
    );
    assert.equal(called, false);
    const waiting = withRepositoryAllocations(["repo"], undefined, async () => {
      called = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(called, false);
    holder.kill("SIGKILL");
    await waiting;
    assert.equal(called, true);
  });
});
test("a lock still held after the wait returns nothing", async () => {
  await fixture(async (registry) => {
    const lock = join(registry, "held.lock");
    const holder = await holdInChild(lock);
    try {
      assert.equal(await worktreeLock(lock, { waitMs: 200 }), undefined);
    } finally {
      holder.kill("SIGKILL");
    }
  });
});
test("a fractional wait works under a decimal-comma locale", async () => {
  await fixture(async (registry) => {
    const previous = process.env.LC_ALL;
    process.env.LC_ALL = "de_DE.UTF-8";
    try {
      const release = await worktreeLock(join(registry, "locale.lock"), { waitMs: 1500 });
      assert.ok(release);
      await release();
    } finally {
      if (previous === undefined) delete process.env.LC_ALL;
      else process.env.LC_ALL = previous;
    }
  });
});

test("flock receives the lock file on stdin and the parent handle stays usable", async () => {
  // Bun takes ownership of extra spawn descriptors such as fd 3 and closes the parent's
  // FileHandle. Standard stdin is only borrowed, so the lock file must go there.
  await fixture(async (registry) => {
    const bin = join(registry, "bin");
    await fs.mkdir(bin);
    const probe = join(registry, "flock-stdin");
    const realFlock = execFileSync("sh", ["-c", "command -v flock"], { encoding: "utf8" }).trim();
    await fs.writeFile(
      join(bin, "flock"),
      `#!${process.execPath}\n` +
        `const fs = require("node:fs");\n` +
        `fs.writeFileSync(${JSON.stringify(probe)}, fs.readlinkSync("/proc/self/fd/0"));\n` +
        `const run = require("node:child_process").spawnSync(` +
        `${JSON.stringify(realFlock)}, process.argv.slice(2), { stdio: "inherit" });\n` +
        `process.exit(run.status ?? 1);\n`,
      { mode: 0o700 },
    );
    const lock = join(registry, "stdin.lock");
    const previous = process.env.PATH;
    process.env.PATH = `${bin}:${previous}`;
    let release;
    try {
      release = await worktreeLock(lock);
    } finally {
      process.env.PATH = previous;
    }
    assert.ok(release);
    assert.equal(await fs.readFile(probe, "utf8"), lock);
    await release.assertOwned();
    assert.equal(await worktreeLock(lock), undefined);
    await release();
    const again = await worktreeLock(lock);
    assert.ok(again);
    await again();
  });
});

test("record mutation recovers a dead legacy holder", async () => {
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
    assert.equal((await fs.lstat(lock)).isFile(), true);
  });
});
test("allocation recovers a dead legacy holder", async () => {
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
test("foreign and unknown legacy holders are never stolen", async () => {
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
test("concurrent holders in one process never overlap", async () => {
  await fixture(async (registry) => {
    const lock = join(registry, "contended.lock");
    let active = 0;
    let acquired = 0;
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        for (let attempt = 0; attempt < 30; attempt++) {
          const release = await worktreeLock(lock);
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
  });
});
test("a waiter whose lock file was unlinked locks the current file instead", async () => {
  await fixture(async (registry) => {
    const lock = join(registry, "pruned.lock");
    const first = await worktreeLock(lock);
    const waiter = worktreeLock(lock, { waitMs: 5000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await fs.unlink(lock);
    await first();
    const second = await waiter;
    assert.equal(await worktreeLock(lock), undefined);
    await second();
  });
});
