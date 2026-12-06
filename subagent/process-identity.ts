import { readFile } from "node:fs/promises";

export async function processIdentity(pid: number): Promise<string> {
  if (process.platform === "linux") {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const token = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (!/^\d+$/.test(token ?? "")) throw new Error("Cannot identify tmux server process");
    return `${pid}:${token}`;
  }
  throw new Error("Native TUI worker process identities are Linux-only");
}
/** Unlike identity reads used to verify tmux snapshots, a zombie is not live work. */
export async function processIsAlive(pid: number, expectedToken: string): Promise<boolean> {
  if (process.platform !== "linux")
    throw new Error("Process identity is unavailable on this platform");
  try {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8");
    const end = stat.lastIndexOf(")");
    if (end < 0 || !stat.startsWith(`${pid} (`))
      throw new Error("Process identity could not be read");
    const fields = stat.slice(end + 2).split(" ");
    if (!/^[A-Za-z]$/.test(fields[0] ?? "") || !/^\d+$/.test(fields[19] ?? ""))
      throw new Error("Process identity could not be read");
    return fields[0] !== "Z" && fields[0] !== "X" && `${pid}:${fields[19]}` === expectedToken;
  } catch (error) {
    if (processEntryGone(error)) return false;
    throw error;
  }
}

export function processEntryGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}
