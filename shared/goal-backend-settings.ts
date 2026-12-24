import { dirname, join, resolve } from "node:path";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  statfsSync,
} from "node:fs";
import { homedir } from "node:os";

export type GoalBackendSettings = {
  taskData: string;
  taskBinary: string;
  flockBinary: string;
  nodeBinary: string;
};

let configured: Partial<GoalBackendSettings> | undefined;

/** Called once by the workflows factory before binding session/run persistence. */
export function configureGoalBackend(settings: Partial<GoalBackendSettings> | undefined) {
  configured = settings;
}

function workflowsGoalDefaults(): Partial<GoalBackendSettings> | undefined {
  try {
    // Pi's agent dir, without importing Pi: this module also runs in plain Node checks.
    const agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
    return JSON.parse(readFileSync(join(agentDir, "defaults", "workflows.json"), "utf8")).goals;
  } catch {
    return undefined;
  }
}

export function goalBackendSettings(): GoalBackendSettings {
  // Extensions get their own module instance, so one that never configured this
  // (such as progress) reads the same workflows defaults instead of a fixed path.
  const goals = configured ?? workflowsGoalDefaults();
  return {
    taskData: goals?.taskData ?? join("/var/tmp", `pi-goals-${process.getuid!()}`, "taskwarrior"),
    taskBinary: goals?.taskBinary ?? "task",
    flockBinary: goals?.flockBinary ?? "flock",
    nodeBinary: goals?.nodeBinary ?? "node",
  };
}

/** SQLite and the launch fence must be local, including when a path uses symlinks. */
export function localGoalDirectory(
  path: string,
  filesystemType: (path: string) => number = (path) => statfsSync(path).type,
): string {
  let ancestor = resolve(path);
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  if (filesystemType(ancestor) === 0x6969) throw new Error("Goal Taskwarrior data cannot use NFS");
  const created = mkdirSync(path, { recursive: true, mode: 0o700 });
  if (created) {
    for (let directory = resolve(path); ; directory = dirname(directory)) {
      const descriptor = openSync(directory, "r");
      try {
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
      if (directory === dirname(resolve(created))) break;
    }
  }
  return resolve(path);
}
