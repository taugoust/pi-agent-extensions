import { constants, promises as fs } from "node:fs";
import { acquireFlock } from "./flock.ts";

/**
 * Take an exclusive flock on `path`. The kernel drops it when the returned release runs or this
 * process dies, so a crashed holder never leaves a stale lock. A lock still held after `waitMs`
 * returns undefined. The file is never unlinked while in use.
 */
export async function worktreeLock(
  path: string,
  options: { waitMs?: number; signal?: AbortSignal } = {},
): Promise<((() => Promise<void>) & { assertOwned: () => Promise<void> }) | undefined> {
  const deadline = Date.now() + (options.waitMs ?? 0);
  for (;;) {
    options.signal?.throwIfAborted();
    const handle = await fs.open(
      path,
      constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.uid !== process.getuid?.() || (opened.mode & 0o777) !== 0o600)
        throw new Error(`Unsafe worktree lock. Inspect ${path}`);
      if (!(await acquireFlock(handle.fd, deadline - Date.now(), options.signal))) {
        await handle.close();
        return undefined;
      }
      // A holder that pruned the record may have unlinked this file after we opened it.
      const current = await fs.lstat(path).catch(() => undefined);
      if (current?.ino === opened.ino && current.dev === opened.dev) {
        options.signal?.throwIfAborted();
        return Object.assign(() => handle.close(), {
          async assertOwned() {
            await handle.stat();
            const current = await fs.lstat(path).catch(() => undefined);
            if (current?.ino !== opened.ino || current.dev !== opened.dev)
              throw new Error(`Lock ownership lost at ${path}`);
          },
        });
      }
      await handle.close();
    } catch (error) {
      await handle.close();
      throw error;
    }
  }
}
