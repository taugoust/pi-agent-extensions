// #265: stale and dead legacy lock candidates must be swept without removing live ones.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { JobStore } from "./store.js";
import { processStartToken } from "./tmux.js";
import { processIdentityEnvironment } from "../shared/process-identity.mjs";

const storeModule = fileURLToPath(new URL("./store.js", import.meta.url));
const work = await mkdtemp(join(tmpdir(), "background-job-lock-scope-"));
const token = await processStartToken(process.pid);

// Build sandboxes have no machine id, and dead owners are only provable with one.
const machineIdStub =
  `import { createRequire, syncBuiltinESMExports } from "node:module";\n` +
  `const nativeFs = createRequire(import.meta.url)("node:fs/promises");\n` +
  `const readFile = nativeFs.readFile;\n` +
  `nativeFs.readFile = async (path, ...args) =>\n` +
  `  path === "/etc/machine-id" ? "lock-scope-machine\\n" : await readFile(path, ...args);\n` +
  `syncBuiltinESMExports();\n`;

/** Runs one store lock operation in a fresh process (its own sweep schedule). */
function lockProcess(root, body) {
  const script =
    machineIdStub +
    `const { JobStore } = await import(${JSON.stringify(storeModule)});\n` +
    `const store = new JobStore(${JSON.stringify(root)});\n` +
    `await store.initialize();\n${body}\n`;
  return spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function exited(child) {
  return new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
}

async function candidates(root) {
  return (await readdir(root)).filter((name) => name.includes("-candidate-"));
}

async function liveCandidate(root, ageMs) {
  const owner = {
    hostname: hostname(),
    machineId: "lock-scope-test",
    bootId: "lock-scope-test",
    pidNamespace: "lock-scope-test",
    pid: process.pid,
    startToken: token,
    token: randomBytes(16).toString("hex"),
    createdAt: Date.now() - ageMs,
  };
  const path = join(root, `.retention-lock-candidate-${owner.token}`);
  await mkdir(path, { mode: 0o700 });
  await writeFile(join(path, `owner-${owner.token}`), `${JSON.stringify(owner)}\n`);
  const when = new Date(owner.createdAt);
  await utimes(path, when, when);
  return path;
}

try {
  {
    const root = join(work, "candidates");
    const store = new JobStore(root);
    await store.initialize();
    const stale = await liveCandidate(root, 20 * 60_000);
    const fresh = await liveCandidate(root, 0);
    const dead = await liveCandidate(root, 0);
    const [deadOwnerName] = await readdir(dead);
    const deadOwner = JSON.parse(await readFile(join(dead, deadOwnerName), "utf8"));
    await writeFile(
      join(dead, deadOwnerName),
      JSON.stringify({
        ...deadOwner,
        ...processIdentityEnvironment(),
        pid: 2_147_483_647,
        startToken: "linux-proc:0",
      }),
    );
    const sweeper = lockProcess(root, "await store.withRetentionLock(async () => {});");
    assert.deepEqual(await exited(sweeper), { code: 0, signal: null });
    assert.deepEqual(
      await candidates(root),
      [fresh.slice(root.length + 1)],
      "dead and stale candidates must go; a live waiter's must stay",
    );
    assert.ok(!(await candidates(root)).includes(stale.slice(root.length + 1)));
    console.log("PASS abandoned lock candidates are swept");
  }
  console.log("background-job lock scope tests passed");
} finally {
  await rm(work, { recursive: true, force: true });
}
