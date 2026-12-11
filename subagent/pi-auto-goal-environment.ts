import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const SESSION_ID =
  /^session-[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export const isPiAutoDraftId = (value: unknown): value is string =>
  typeof value === "string" && SESSION_ID.test(value);

/** Resolve once in the owning Pi context, never from a stale tmux environment. */
export function piAutoGoalStateDirectory(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const stateHome = env.XDG_STATE_HOME || join(env.HOME || homedir(), ".local", "state");
  const selected = env.PI_AUTO_STATE_DIR || join(stateHome, "pi-auto");
  const directory = resolve(cwd, selected);
  if (/[\0\r\n]/.test(directory)) throw new Error("Invalid Pi Auto state directory");
  return directory;
}

/** Host bootstrap configuration follows the caller, never the tmux server.
 * This is only for the trusted host wrapper, not guest command environments.
 */
export function piAutoGoalHostConfigurationEnvironment(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const selected = env.AGENTSH_CONFIG;
  if (!selected) return {};
  if (/[\0\r\n]/.test(selected)) throw new Error("Invalid Pi Auto host configuration path");
  return { AGENTSH_CONFIG: resolve(cwd, selected) };
}

/** Status and recovery use the same pinned root even if the owner environment changed. */
export function piAutoGoalStatusEnvironment(
  directory: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  if (!isAbsolute(directory) || resolve(directory) !== directory || /[\0\r\n]/.test(directory))
    throw new Error("Pinned Pi Auto state directory is invalid");
  return { ...env, PI_AUTO_STATE_DIR: directory };
}
