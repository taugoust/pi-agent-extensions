import { closeSync } from "node:fs";
import { acquireFlock, acquireFlockSync, openPrivateFlock } from "./flock.ts";
import { atomicPrivateJson, readPrivateJson } from "./private-json.ts";

type Options = {
  waitMs?: number;
  maximum?: number;
  write?: typeof atomicPrivateJson;
};
type Mutation<T> = (current: unknown) => { result: T; next?: unknown };
const locked = () => Object.assign(new Error("Private JSON file is locked"), { code: "ELOCKED" });

function apply<T>(path: string, mutate: Mutation<T>, options: Options): T {
  const { maximum, write = atomicPrivateJson } = options;
  let current: unknown;
  try {
    current = readPrivateJson(path, maximum);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const { result, next } = mutate(current);
  if (next !== undefined) write(path, next, maximum);
  return result;
}

/**
 * Acquire the existing lock, then read and mutate the fresh record. Missing records are undefined.
 * Domain preconditions belong in mutate. Omit next for no write. Keep RPC/git/observation outside.
 * The caller supplies an existing private parent directory. Lock inodes are never unlinked.
 * With authority held, never acquire or release the caller's owner or multi-file lock.
 */
export function updatePrivateJsonSync<T>(
  path: string,
  lockPath: string,
  mutate: Mutation<T>,
  options: Options & { authority?: "held" } = {},
): T {
  if (options.authority === "held") return apply(path, mutate, options);
  const fd = openPrivateFlock(lockPath);
  try {
    if (!acquireFlockSync(fd, options.waitMs)) throw locked();
    return apply(path, mutate, options);
  } finally {
    closeSync(fd);
  }
}

/** Always acquire with bounded, abortable async waiting. The mutation stays synchronous. */
export async function updatePrivateJson<T>(
  path: string,
  lockPath: string,
  mutate: Mutation<T>,
  options: Options & { signal?: AbortSignal } = {},
): Promise<T> {
  const fd = openPrivateFlock(lockPath);
  try {
    if (!(await acquireFlock(fd, options.waitMs, options.signal))) throw locked();
    return apply(path, mutate, options);
  } finally {
    closeSync(fd);
  }
}
