import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { dirname, join } from "node:path";
import { ownerLockHeld } from "./owner-lock.ts";

const exec = promisify(execFile);

/** The systemd user scope that holds one worker attempt's whole process tree. */
export const workerUnit = (manifest: Pick<TuiWorkerManifest, "workerEpoch">) =>
  `pi-worker-${manifest.workerEpoch}.scope`;
const SYSTEMCTL_TIMEOUT_MS = 15_000;
/** How long a stopped scope gets after SIGTERM before systemd kills what is left. */
export const SCOPE_STOP_GRACE_S = 5;
async function systemctl(...args: string[]): Promise<string> {
  const options = { timeout: SYSTEMCTL_TIMEOUT_MS };
  return (await exec("systemctl", ["--user", ...args], options)).stdout.trim();
}
/** The launcher's flock holds this file only while Pi runs, not while its children remain. */
export const workerLockPath = (manifest: Pick<TuiWorkerManifest, "sessionFile">) =>
  join(dirname(manifest.sessionFile), "pi.flock");
export async function workerRunning(
  manifest: Pick<TuiWorkerManifest, "sessionFile">,
): Promise<boolean> {
  return ownerLockHeld(workerLockPath(manifest));
}
/** systemctl's exit status for a unit it no longer has, as a scope whose processes all ended. */
const UNIT_NOT_LOADED = 5;
/** Stops the attempt's whole process tree and returns once systemd reports it gone. */
export async function stopWorkerScope(
  manifest: Pick<TuiWorkerManifest, "workerEpoch">,
): Promise<void> {
  try {
    await systemctl("stop", workerUnit(manifest));
  } catch (error) {
    if ((error as { code?: unknown }).code !== UNIT_NOT_LOADED) throw error;
  }
}
