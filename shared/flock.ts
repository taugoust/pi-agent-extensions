import { spawn, spawnSync } from "node:child_process";
import { createReadStream } from "node:fs";

const BUSY = 75;
const args = (waitMs: number) => [
  ...(waitMs > 0 ? ["--wait", `${waitMs / 1000}`] : ["--nonblock"]),
  "-E",
  `${BUSY}`,
  "0",
];
const failure = (detail: unknown) => new Error(`flock failed: ${detail}`);

/** Lock the shared open file description. The caller retains and closes it, never unlinks it. */
export function acquireFlockSync(fd: number, waitMs = 0): boolean {
  const result = spawnSync("flock", args(waitMs), {
    stdio: [fd, "ignore", "pipe"],
    // Fractional waits must use a decimal point regardless of the controller's locale.
    env: { ...process.env, LC_ALL: "C" },
  });
  if (result.status === 0) return true;
  if (result.status === BUSY) return false;
  throw failure(result.stderr?.toString().trim() || result.error || result.status);
}

/** Wait for the child to close before the caller can close its descriptor, including on abort. */
export async function acquireFlock(fd: number, waitMs = 0, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const child = spawn("flock", args(waitMs), {
    stdio: [createReadStream("", { fd, autoClose: false }), "ignore", "pipe"],
    env: { ...process.env, LC_ALL: "C" },
    signal,
  });
  let stderr = "";
  let error: Error | undefined;
  child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
  const status = await new Promise<number | null>((resolve) => {
    child.once("error", (failure) => (error = failure));
    child.once("close", resolve);
  });
  signal?.throwIfAborted();
  if (error) throw error;
  if (status === 0) return true;
  if (status === BUSY) return false;
  throw failure(stderr.trim() || status);
}
