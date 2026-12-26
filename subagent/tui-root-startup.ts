import { appendFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { waitForRootPaneCondition, type RootPaneObservationOptions } from "./tui-root-wait.ts";

// Keep the existing waiter's total startup ceiling. Worker silence is not a startup signal.
const STARTUP_MAX_MS = 30_000 * 6;

export function recordRootStartup(phase: string): void {
  const path = process.env.PI_TUI_ROOT_STARTUP;
  if (!path || process.env.PI_TUI_WORKER_MANIFEST) return;
  try {
    appendFileSync(path, `${JSON.stringify({ at: Date.now(), pid: process.pid, phase })}\n`, {
      mode: 0o600,
    });
  } catch {
    // Diagnostics must not change fixture behavior.
  }
}

export async function readRootStartupReady(
  result: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<boolean> {
  const optional = async (path: string) => {
    try {
      return await read(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  };
  const [epoch, ready] = await Promise.all([
    optional(`${result}.epoch`),
    optional(`${result}.ready`),
  ]);
  return Boolean(epoch && ready === epoch);
}

/** resources_discover runs after every session_start handler, with input already enabled. */
export function waitForRootStartup(
  result: string,
  options: Omit<RootPaneObservationOptions, "description"> & {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    readValue?: () => Promise<boolean>;
  },
): Promise<boolean> {
  return waitForRootPaneCondition({
    ...options,
    description: "root startup lifecycle completion",
    timeoutMs: STARTUP_MAX_MS,
    maxMs: STARTUP_MAX_MS,
    readValue: options.readValue ?? (() => readRootStartupReady(result)),
    isReady: (ready) => ready,
  });
}
