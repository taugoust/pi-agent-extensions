import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager } from "./tui-native.ts";
import { initializeNativeGroupStore } from "./native-group-store.ts";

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
  const groups = Array.from({ length: 8 }, (_, n) => ({
    version: 1,
    id: `subagent-job-${(n + 1).toString(16).padStart(24, "0")}`,
    owner: `foreign-${n}`,
    children: [],
    background: true,
    cancelled: false,
    parentOwnerToken: "2147483000:1",
  }));
  for (const group of groups)
    fs.writeFileSync(join(root, "groups", `${group.id}.json`), JSON.stringify(group), {
      mode: 0o600,
    });
  const timers: Array<{ callback: () => void; cleared: boolean; unref(): void }> = [];
  t.mock.method(globalThis, "setInterval", (callback: () => void) => {
    const timer = { callback, cleared: false, unref() {} };
    timers.push(timer);
    return timer;
  });
  t.mock.method(globalThis, "clearInterval", (timer: (typeof timers)[number]) => {
    timer.cleared = true;
  });
  let watches = 0;
  t.mock.method(fs, "watch", () => watches++);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  initializeNativeGroupStore(root);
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
  return { manager, groups, timers, watches: () => watches, reads: () => reads };
}

test("activation keeps only local observation and shutdown disables it", async (t) => {
  const f = fixture(t);
  f.manager.cleanupExpiredGroups = () => assert.fail("Pi must not run host retention");
  f.manager.reapDeadOwnerGroups = () => assert.fail("Pi must not sweep dead owners");
  f.manager.activate("current-owner");
  assert.equal(f.timers.length, 1);
  assert.equal(f.watches(), 0);
  assert.equal(f.reads(), 0);
  await f.manager.shutdown();
  assert.ok(f.timers.every((timer) => timer.cleared));
  for (const timer of f.timers) timer.callback();
  assert.equal(f.reads(), 0);
});

test("shutdown joins descendant observations without persisting or changing owners", async (t) => {
  const f = fixture(t);
  const probing = deferred();
  const process = deferred<boolean>();
  const groups = f.groups.map((group) => ({ ...group, children: [{}] }));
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
  const shutdown = f.manager.shutdown().then(() => (stopped = true));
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
