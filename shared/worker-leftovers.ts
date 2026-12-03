import { readdirSync, readFileSync, statSync } from "node:fs";

/** The environment variable every worker process and its commands inherit. */
const WORKER_IDENTITY = "PI_SUBAGENT_ID";

function carriesWorkerIdentity(environ: string, childId: string): boolean {
  const entry = `${WORKER_IDENTITY}=${childId}\0`;
  return environ.startsWith(entry) || environ.includes(`\0${entry}`);
}

function ownedByThisUser(pid: string, procRoot: string): boolean {
  if (typeof process.getuid !== "function") return false;
  try {
    return statSync(`${procRoot}/${pid}`).uid === process.getuid();
  } catch {
    return false;
  }
}

function readEnviron(pid: string, procRoot: string): string | undefined {
  try {
    return readFileSync(`${procRoot}/${pid}/environ`, "utf8");
  } catch {
    return undefined;
  }
}

/** Processes of this user that still carry the worker's identity. */
export function workerLeftovers(childId: string, procRoot = "/proc"): number[] {
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  const found: number[] = [];
  for (const pid of entries) {
    if (!/^\d+$/.test(pid)) continue;
    if (Number(pid) === process.pid) continue;
    if (!ownedByThisUser(pid, procRoot)) continue;
    const environ = readEnviron(pid, procRoot);
    if (environ === undefined) continue;
    if (carriesWorkerIdentity(environ, childId)) found.push(Number(pid));
  }
  return found;
}

/**
 * Stops processes a reaped worker left behind. A command that moves into its own process
 * group, such as `timeout`, escapes the worker's group kill and outlives the reap.
 * Call this only after the worker's Pi is proven gone. Returns the signalled PIDs.
 */
export function stopWorkerLeftovers(childId: string, procRoot = "/proc"): number[] {
  if (!/^subagent-child-[0-9a-f]{24}$/.test(childId)) return [];
  const stopped: number[] = [];
  for (const pid of workerLeftovers(childId, procRoot)) {
    try {
      process.kill(pid, "SIGKILL");
      stopped.push(pid);
    } catch {}
  }
  return stopped;
}
