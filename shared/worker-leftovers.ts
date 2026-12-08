import { readdirSync, readFileSync, statSync } from "node:fs";

import { initial, step } from "./worker-job-cleanup-machine.ts";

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
  const processes = entries.map((pid) => {
    const owned = ownedByThisUser(pid, procRoot);
    return { pid, owned, environ: owned ? readEnviron(pid, procRoot) : undefined };
  });
  return step(initial("environment"), {
    type: "leftovers",
    childId,
    stop: false,
    currentPid: process.pid,
    processes,
  }).pids;
}

/**
 * Stops processes a reaped worker left behind. A command that moves into its own process
 * group, such as `timeout`, escapes the worker's group kill and outlives the reap.
 * Call this only after the worker's Pi is proven gone. Returns the signalled PIDs.
 */
export function stopWorkerLeftovers(childId: string, procRoot = "/proc"): number[] {
  const validation = step(initial("environment"), {
    type: "leftovers",
    childId,
    stop: true,
    currentPid: process.pid,
    processes: [],
  });
  if (validation.effect === "skip") return [];
  const stopped: number[] = [];
  for (const pid of workerLeftovers(childId, procRoot)) {
    try {
      process.kill(pid, "SIGKILL");
      stopped.push(pid);
    } catch {}
  }
  return stopped;
}
