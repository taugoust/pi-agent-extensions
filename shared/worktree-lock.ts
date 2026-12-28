import { spawn, type SpawnOptionsWithStdioTuple } from "node:child_process";
import { constants, createReadStream, promises as fs, type ReadStream } from "node:fs";

const BUSY = 75;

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
      if (!(await flock(handle.fd, deadline - Date.now(), options.signal))) {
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

/** Lock the open file description `fd` that this process shares with the flock(1) child. */
function flock(fd: number, waitMs: number, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const wait = waitMs > 0 ? ["--wait", `${waitMs / 1000}`] : ["--nonblock"];
    // The stdin stream borrows the parent's open file description.
    const stdin = createReadStream("", { fd, autoClose: false });
    const options: SpawnOptionsWithStdioTuple<ReadStream, "ignore", "pipe"> = {
      stdio: [stdin, "ignore", "pipe"],
      // flock parses the fractional wait with the locale's decimal separator.
      env: { ...process.env, LC_ALL: "C" },
    };
    const child = spawn("flock", [...wait, "-E", `${BUSY}`, "0"], options);
    let errors = "";
    child.stderr.on("data", (data) => (errors += data));
    const abort = () => child.kill();
    signal?.addEventListener("abort", abort, { once: true });
    child.on("error", reject);
    child.on("exit", (code) => {
      signal?.removeEventListener("abort", abort);
      if (signal?.aborted) reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      else if (code === 0) resolve(true);
      else if (code === BUSY) resolve(false);
      else reject(new Error(`flock failed: ${errors.trim() || code}`));
    });
  });
}
