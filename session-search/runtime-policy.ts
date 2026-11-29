import { dirname, join, resolve } from "node:path";

export interface SessionManagerPathContext {
  getSessionDir(): string;
  usesDefaultSessionDir?(): boolean;
}

export interface SessionRoots {
  sessions: string;
  archives: string[];
}

const HARNESS_IDENTITY_MARKERS = [
  "PI_TUI_WORKER_MANIFEST",
  "PI_SUBAGENT_ID",
  "PI_DEDICATED_GOAL_BINDING",
  "PI_HARNESS_PARENT_SESSION_ID",
  "PI_HARNESS_TASK_ID",
  "PI_HARNESS_GROUP_ID",
  "PI_HARNESS_CHILD_ID",
  "PI_HARNESS_RUNTIME_ID",
  "PI_HARNESS_CONTROL_SOCKET",
] as const;

export function isMainInteractiveSession(
  context: { mode: string; hasUI: boolean },
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (context.mode !== "tui" || !context.hasUI) return false;
  const hasWorkerIdentity = HARNESS_IDENTITY_MARKERS.some((name) => Boolean(env[name]?.trim()));
  const isDedicatedGoalChild = env.PI_DEDICATED_GOAL_CHILD === "1";
  return !hasWorkerIdentity && !isDedicatedGoalChild;
}

export function resolveSessionRoots(
  manager: SessionManagerPathContext,
  env: Record<string, string | undefined> = process.env,
): SessionRoots {
  const managerDir = resolve(manager.getSessionDir());
  const isDefault = manager.usesDefaultSessionDir?.() === true;
  const sessions = isDefault ? dirname(managerDir) : managerDir;
  const defaultArchive = isDefault ? join(dirname(sessions), "sessions-archive") : undefined;
  const archive = env.PI_CODING_AGENT_SESSION_ARCHIVE_DIR || defaultArchive;
  return { sessions, archives: archive ? [resolve(archive)] : [] };
}
