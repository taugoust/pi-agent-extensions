import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { stopWorkerLeftovers, workerLeftovers } from "./worker-leftovers.ts";

const childId = "subagent-child-0123456789abcdef01234567";
const otherId = "subagent-child-fedcba9876543210fedcba98";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Starts `timeout 60 sleep 60` as a worker command would, in its own process group. */
function escapedCommand(id: string) {
  const env = { ...process.env, PI_SUBAGENT_ID: id };
  const shell = spawn("sh", ["-c", "timeout 60 sleep 60 & echo $!; wait"], {
    env,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return new Promise<{ shell: typeof shell; timeoutPid: number }>((resolve) => {
    shell.stdout!.once("data", (data) => resolve({ shell, timeoutPid: Number(String(data)) }));
  });
}

async function waitUntil(what: string, predicate: () => boolean) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await pause(20);
  }
}

test("a reaped worker's command that left its process group is stopped", async () => {
  const mine = await escapedCommand(childId);
  const other = await escapedCommand(otherId);
  try {
    // The worker's group kill misses `timeout`, which runs in a process group of its own.
    process.kill(-mine.shell.pid!, "SIGKILL");
    await waitUntil("the worker command to show up", () =>
      workerLeftovers(childId).includes(mine.timeoutPid),
    );
    assert.equal(isAlive(mine.timeoutPid), true);

    const stopped = stopWorkerLeftovers(childId);

    assert.ok(stopped.includes(mine.timeoutPid));
    await waitUntil("the escaped command to end", () => workerLeftovers(childId).length === 0);
    assert.equal(isAlive(other.timeoutPid), true);
  } finally {
    for (const pid of [...workerLeftovers(childId), ...workerLeftovers(otherId)])
      process.kill(pid, "SIGKILL");
    for (const run of [mine, other]) {
      try {
        process.kill(-run.shell.pid!, "SIGKILL");
      } catch {}
    }
  }
});

test("a malformed worker identity stops nothing", () => {
  assert.deepEqual(stopWorkerLeftovers(""), []);
  assert.deepEqual(stopWorkerLeftovers("subagent-child-"), []);
});
