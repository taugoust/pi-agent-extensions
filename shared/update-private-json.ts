import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { acquireFlock, acquireFlockSync } from "./flock.ts";
import { atomicPrivateJson, readPrivateJson } from "./private-json.ts";

type Options = {
  waitMs?: number;
  maximum?: number;
  /** Caller already holds the existing owner or multi-file lock. Never acquire or release it. */
  authority?: "held";
};
type Mutation<T> = (current: unknown) => { result: T; next?: unknown };
const locked = () => Object.assign(new Error("Private JSON file is locked"), { code: "ELOCKED" });

function openLock(path: string): number {
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o077) !== 0 || info.uid !== process.getuid!())
      throw new Error("Unsafe private lock file");
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function apply<T>(path: string, mutate: Mutation<T>, maximum?: number): T {
  let current: unknown;
  try {
    current = readPrivateJson(path, maximum);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { result, next } = mutate(current);
  if (next !== undefined) atomicPrivateJson(path, next, maximum);
  return result;
}

/**
 * Acquire the existing lock, then read and mutate the fresh record. Missing records are undefined.
 * Domain preconditions belong in mutate. Omit next for no write. Keep RPC/git/observation outside.
 * The caller supplies an existing private parent directory. Lock inodes are never unlinked.
 */
export function updatePrivateJsonSync<T>(
  path: string,
  lockPath: string,
  mutate: Mutation<T>,
  options: Options = {},
): T {
  if (options.authority === "held") return apply(path, mutate, options.maximum);
  const fd = openLock(lockPath);
  try {
    if (!acquireFlockSync(fd, options.waitMs)) throw locked();
    return apply(path, mutate, options.maximum);
  } finally {
    closeSync(fd);
  }
}

/** Same transaction with bounded, abortable async acquisition. The mutation stays synchronous. */
export async function updatePrivateJson<T>(
  path: string,
  lockPath: string,
  mutate: Mutation<T>,
  options: Options & { signal?: AbortSignal } = {},
): Promise<T> {
  options.signal?.throwIfAborted();
  if (options.authority === "held") return apply(path, mutate, options.maximum);
  const fd = openLock(lockPath);
  try {
    if (!(await acquireFlock(fd, options.waitMs, options.signal))) throw locked();
    return apply(path, mutate, options.maximum);
  } finally {
    closeSync(fd);
  }
}
