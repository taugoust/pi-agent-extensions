import {
  readProcessIdentityAsync,
  type ProcessIdentityOptions,
} from "../shared/process-identity.mjs";

export async function processIdentity(
  pid: number,
  options?: ProcessIdentityOptions,
): Promise<string> {
  const identity = await readProcessIdentityAsync(pid, options);
  const token = identity.startToken.startsWith("linux-proc:")
    ? identity.startToken.slice("linux-proc:".length)
    : identity.startToken;
  return `${pid}:${token}`;
}
/** Worker manifests keep `pid:start` (processIdentity). Background-job placements compare the
 * shared `linux-proc:start` token (shared/process-identity.mjs), so convert at that boundary. */
export function backgroundJobStartToken(pid: number, identity: string): string {
  const prefix = `${pid}:`;
  if (!identity.startsWith(prefix) || identity.length === prefix.length)
    throw new Error("Worker pane process identity does not match its PID");
  return `linux-proc:${identity.slice(prefix.length)}`;
}
/** Unlike identity reads used to verify tmux snapshots, a zombie is not live work. */
export async function processIsAlive(
  pid: number,
  expectedToken: string,
  options?: ProcessIdentityOptions,
): Promise<boolean> {
  if ((options?.platform ?? process.platform) !== "linux")
    throw new Error("Process liveness is unavailable on this platform");
  try {
    const identity = await readProcessIdentityAsync(pid, options);
    const token = identity.startToken.slice("linux-proc:".length);
    return identity.state !== "Z" && identity.state !== "X" && `${pid}:${token}` === expectedToken;
  } catch (error) {
    if (processEntryGone(error)) return false;
    throw error;
  }
}

export function processEntryGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}
