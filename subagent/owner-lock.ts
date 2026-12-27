import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, openSync } from "node:fs";
import { join } from "node:path";

const BUSY = 75;

/** The lock a live owning Pi holds for `owner` in the subagent state root. */
export function ownerLockPath(root: string, owner: string): string {
  return join(root, `owner-${createHash("sha256").update(owner).digest("hex").slice(0, 32)}.flock`);
}

/**
 * Takes the exclusive flock on `path` and holds it until the returned release runs. The kernel
 * drops it when this process dies, so a held lock means a live owner. Returns undefined while
 * another holder has it after `waitMs`. With `create` false a missing file was never held.
 */
export function takeOwnerLock(
  path: string,
  { waitMs = 0, create = true }: { waitMs?: number; create?: boolean } = {},
): (() => void) | undefined {
  let fd: number;
  try {
    fd = openSync(
      path,
      constants.O_RDWR | constants.O_NOFOLLOW | (create ? constants.O_CREAT : 0),
      0o600,
    );
  } catch (error) {
    if (!create && (error as NodeJS.ErrnoException).code === "ENOENT") return () => {};
    throw error;
  }
  // flock(1) locks the open file description it shares with this process as its stdin.
  const result = spawnSync(
    "flock",
    [...(waitMs > 0 ? ["--wait", `${waitMs / 1000}`] : ["--nonblock"]), "-E", `${BUSY}`, "0"],
    { stdio: [fd, "ignore", "pipe"], env: { ...process.env, LC_ALL: "C" } },
  );
  if (result.status === 0) return () => closeSync(fd);
  closeSync(fd);
  if (result.status === BUSY) return undefined;
  throw new Error(
    `flock failed: ${result.stderr?.toString().trim() || result.error || result.status}`,
  );
}

const observerKey = Symbol.for("pi.native-observer-locks.v1");
type ObserverLock = { borrowers: number; release: () => void };
const observerLocks: Map<string, ObserverLock> = ((globalThis as any)[observerKey] ??= new Map());

/** Only observation locks are shared. A live scheduler's lifetime lock is never borrowable. */
export function borrowObserverLock(path: string): (() => void) | undefined {
  let lock = observerLocks.get(path);
  if (!lock) {
    const release = takeOwnerLock(path);
    if (!release) return;
    lock = { borrowers: 0, release };
    observerLocks.set(path, lock);
  }
  lock.borrowers++;
  const held = lock;
  return () => {
    if (--held.borrowers !== 0) return;
    observerLocks.delete(path);
    held.release();
  };
}

export function observerLockHeld(path: string): boolean {
  return observerLocks.has(path);
}

/** True while a live owner holds the lock at `path`. */
export function ownerLockHeld(path: string): boolean {
  const release = takeOwnerLock(path, { create: false });
  release?.();
  return !release;
}
