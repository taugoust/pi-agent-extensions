import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TuiNativeManager } from "./tui-native.ts";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.ts";
import { updatePrivateJson, updatePrivateJsonSync } from "../shared/update-private-json.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "native-owner-lock-"));
  const manager = () =>
    new TuiNativeManager(
      root,
      () => "native",
      () => false,
      8,
    ) as any;
  return { root, manager };
}

test("private JSON updates use fresh locked state and retain caller-held authority", async () => {
  const { root } = fixture();
  const path = join(root, "record.json"),
    lock = join(root, "record.flock");
  const advance = (current: unknown) => ({ result: current, next: Number(current ?? 0) + 1 });
  const unchanged = (current: unknown) => ({ result: current });
  let release = () => {};
  try {
    assert.equal(updatePrivateJsonSync(path, lock, advance), undefined);
    release = takeOwnerLock(lock)!;
    const waiting = updatePrivateJson(path, lock, advance, { waitMs: 5000 });
    assert.equal(updatePrivateJsonSync(path, lock, advance, { authority: "held" }), 1);
    assert.equal(takeOwnerLock(lock), undefined);
    release();
    release = () => {};
    assert.equal(await waiting, 2);
    const inode = lstatSync(path).ino;
    assert.equal(updatePrivateJsonSync(path, lock, unchanged), 3);
    assert.equal(lstatSync(path).ino, inode);
    assert.throws(() => updatePrivateJsonSync(path, lock, () => assert.fail()));
    assert.equal(await updatePrivateJson(path, lock, unchanged), 3);
    assert.equal(readFileSync(path, "utf8"), "3\n");
  } finally {
    release();
    rmSync(root, { recursive: true, force: true });
  }
});

test("activation excludes a second live owner and release permits a successor", async () => {
  const { root, manager } = fixture();
  const first = manager();
  const second = manager();
  try {
    first.activate("same-session");
    assert.throws(() => second.activate("same-session"), Error);
    await first.shutdown(false);
    second.activate("same-session");
  } finally {
    await first.shutdown(false);
    await second.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("an owner is alive while its process holds the lock and gone once it is killed", async () => {
  const { root, manager } = fixture();
  const observer = manager();
  const owner = spawn(
    "flock",
    ["--no-fork", ownerLockPath(root, "killed-owner"), "sh", "-c", "echo held; exec sleep 60"],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(owner, "close");
  try {
    await once(owner.stdout!, "data");
    assert.equal(observer.ownerGone("killed-owner"), false);
    assert.equal(observer.observerLease("killed-owner"), undefined);
    owner.kill("SIGKILL");
    await exited;
    assert.equal(observer.ownerGone("killed-owner"), true);
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await observer.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reconciliation lease excludes activation until it is released", async () => {
  const { root, manager } = fixture();
  const observer = manager();
  const refused = manager();
  const resumed = manager();
  try {
    const release = observer.observerLease("observed-session");
    const borrowed = resumed.observerLease("observed-session");
    assert.equal(typeof borrowed, "function");
    assert.equal(observer.ownerGone("observed-session"), true);
    assert.throws(() => refused.activate("observed-session"), Error);
    release();
    assert.throws(() => refused.activate("observed-session"), Error);
    borrowed();
    resumed.activate("observed-session");
    assert.equal(observer.ownerGone("observed-session"), false);
  } finally {
    await observer.shutdown(false);
    await refused.shutdown(false);
    await resumed.shutdown(false);
    rmSync(root, { recursive: true, force: true });
  }
});
