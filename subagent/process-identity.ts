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
