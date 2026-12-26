import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture(t: any) {
  const root = fs.mkdtempSync(join(tmpdir(), "pi-maintenance-shutdown-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(join(root, "groups"), { mode: 0o700 });
  fs.mkdirSync(join(root, "workers"), { mode: 0o700 });
  const count = Number(process.env.PI_MAINTENANCE_GROUPS ?? 8);
  for (let n = 1; n <= count; n++) {
    const id = `subagent-job-${n.toString(16).padStart(24, "0")}`;
    fs.writeFileSync(
      join(root, "groups", `${id}.json`),
      JSON.stringify({
        version: 1,
        id,
        owner: `foreign-${n}`,
        children: [],
        background: true,
        cancelled: false,
        parentOwnerToken: "2147483000:1",
      }),
      { mode: 0o600 },
    );
  }
  const directories = Number(process.env.PI_MAINTENANCE_WORKERS ?? 0);
  for (let n = 1; n <= directories; n++)
    fs.mkdirSync(join(root, "workers", n.toString(16).padStart(24, "0")), { mode: 0o700 });
  const timers: Array<{ callback: () => void; cleared: boolean; unref(): void }> = [];
  t.mock.method(globalThis, "setInterval", (callback: () => void) => {
    const timer = { callback, cleared: false, unref() {} };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer: (typeof timers)[number]) => {
    timer.cleared = true;
  });
  let watchCallback!: (event: string, name: string | null) => void;
  let watcherClosed = false;
  t.mock.method(fs, "watch", (_path: string, callback: typeof watchCallback) => {
    watchCallback = callback;
    return { close: () => (watcherClosed = true), unref() {}, on() {} };
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    4,
  );
  let reads = 0;
  const read = manager.readGroupFromDisk.bind(manager);
  manager.readGroupFromDisk = (id: string) => {
    reads++;
    return read(id);
  };
  manager.refresh = async () => {};
  return {
    manager,
    timers,
    watch: (name: string | null) => watchCallback("change", name),
    watcherClosed: () => watcherClosed,
    reads: () => reads,
    resetReads: () => (reads = 0),
  };
}

test("shutdown joins maintenance and suppresses its next sweep and stale callbacks", async (t) => {
  const f = fixture(t);
  const cleanup = deferred<string[]>();
  f.manager.cleanupExpiredGroups = () => cleanup.promise;
  f.manager.ownerGone = () => false;
  f.manager.activate("current-owner");
  f.resetReads();
  let stopped = false;
  const shutdown = f.manager.shutdown(false).then(() => (stopped = true));
  let joined = false;
  try {
    // Drain queued continuations without waiting for a clock or an interval.
    await new Promise((resolve) => setImmediate(resolve));
    joined = !stopped;
  } finally {
    cleanup.resolve([]);
    await shutdown;
  }
  await new Promise((resolve) => setImmediate(resolve));
  t.diagnostic(`Old-instance group reads after shutdown started = ${f.reads()}`);
  assert.equal(joined, true);
  assert.equal(f.reads(), 0);
  assert.equal(f.watcherClosed(), true);
  assert.ok(f.timers.every((timer) => timer.cleared));
  for (const timer of f.timers) timer.callback();
  f.watch(null);
  f.watch("subagent-job-000000000000000000000001.json");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.reads(), 0);
});

test("shutdown joins an active dead-owner sweep and stops before another group", async (t) => {
  const f = fixture(t);
  const probing = deferred();
  const process = deferred<boolean>();
  f.manager.cleanupExpiredGroups = async () => [];
  f.manager.ownerGone = () => true;
  f.manager.reapStoppedDescendants = () => {
    probing.resolve();
    return process.promise;
  };
  f.manager.activate("current-owner");
  await probing.promise;
  f.resetReads();
  let stopped = false;
  const shutdown = f.manager.shutdown(false).then(() => (stopped = true));
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, false);
  } finally {
    process.resolve(false);
    await shutdown;
  }
  assert.equal(f.reads(), 0);
});

test("shutdown joins descendant observations without persisting or changing owners", async (t) => {
  const f = fixture(t);
  const probing = deferred();
  const process = deferred<boolean>();
  const groups = [...f.manager.groupIndex.keys()].map((id) => ({
    ...f.manager.readGroupFromDisk(id),
    children: [{}],
  }));
  f.manager.descendantGroups = () => groups;
  f.manager.ownerGone = () => true;
  let observations = 0;
  f.manager.observe = () => {
    if (observations++) return;
    probing.resolve();
    return process.promise;
  };
  f.manager.persistDeadOwnerGroup = () => observations++;
  const observing = f.manager.observedDescendants("current-owner");
  await probing.promise;
  let stopped = false;
  const shutdown = f.manager.shutdown(false).then(() => (stopped = true));
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(stopped, false);
  } finally {
    process.resolve(true);
    await Promise.all([shutdown, observing]);
  }
  assert.equal(observations, 1);
  assert.deepEqual(await f.manager.observeDescendants("current-owner"), []);
});
