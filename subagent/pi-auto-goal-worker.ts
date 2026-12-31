import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dirname, isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  installPiAutoHostAccountEnforcement,
  registerPiAutoHostAccountStartupFailure,
} from "./pi-auto-host-account-enforcement.ts";
import { TUI_WORKER_MANIFEST_ENV } from "../shared/tui-worker-protocol.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import {
  TuiWorkerStore,
  MAX_PI_AUTO_GOAL_STATE_BYTES,
  readPrivateJson,
} from "./tui-worker-store.ts";
import tuiWorkerExtension, { tuiWorkerStartedInProcess } from "./tui-worker-extension.ts";

/** Validate and start the ordinary managed worker exactly once inside the pi-auto host Pi. */
export async function activatePiAutoGoalWorker(
  pi: ExtensionAPI,
  startWorker: (pi: ExtensionAPI) => Promise<void> = tuiWorkerExtension,
): Promise<void> {
  if (process.env.PI_AUTO_GOAL_WORKER !== "1")
    throw new Error("Pi Auto Goal worker mode is required");
  const workerManifestPath = process.env[TUI_WORKER_MANIFEST_ENV];
  if (!workerManifestPath || !isAbsolute(workerManifestPath))
    throw new Error("Pi Auto Goal worker launch manifest is missing or invalid");
  const store = new TuiWorkerStore(dirname(workerManifestPath));
  if (store.path("manifest.json") !== workerManifestPath)
    throw new Error("Pi Auto Goal worker launch manifest path changed");
  const worker = store.readManifest();
  const launchMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  const launchModeMismatch =
    worker.launchMode === undefined
      ? launchMode === "pi-auto-controller"
      : launchMode !== worker.launchMode;
  if (
    process.env.PI_DEDICATED_GOAL_CHILD !== "1" ||
    process.env.PI_SUBAGENT_ID !== worker.childId ||
    launchModeMismatch ||
    (worker.launchMode === "pi-auto-controller" &&
      (worker.assignedGoal?.backend !== "pi-auto" || !worker.piAutoGoal))
  )
    throw new Error("Pi Auto Goal worker child identity or launch mode changed");
  const goalManifestPath = worker.piAutoGoal?.manifestPath;
  if (!goalManifestPath)
    throw new Error("Pi Auto Goal worker pin is missing from the retained manifest");

  const goalManifest = readPrivateJson(goalManifestPath, MAX_PI_AUTO_GOAL_STATE_BYTES) as {
    schema_version?: unknown;
    binding?: unknown;
    model?: unknown;
    tools?: unknown;
    repos?: unknown;
    session_file?: unknown;
    receipt_path?: unknown;
  };
  const raw = process.env.PI_DEDICATED_GOAL_BINDING;
  if (!raw) throw new Error("Pi Auto Goal worker binding is missing");
  let binding: unknown;
  try {
    binding = JSON.parse(raw);
  } catch {
    throw new Error("Pi Auto Goal worker binding is invalid");
  }
  if (
    goalManifest.schema_version !== 1 ||
    !binding ||
    typeof binding !== "object" ||
    Reflect.get(binding, "backend") !== "pi-auto" ||
    !isDeepStrictEqual(binding, goalManifest.binding)
  )
    throw new Error("Pi Auto Goal worker backend identity mismatch");

  const managed = managedGoalBinding(worker);
  const expectedBinding = JSON.parse(JSON.stringify(managed));
  if (
    worker.assignedGoal?.backend !== "pi-auto" ||
    worker.piAutoGoal?.manifestPath !== goalManifestPath ||
    !isDeepStrictEqual(expectedBinding, goalManifest.binding)
  )
    throw new Error("Pi Auto Goal worker does not match its retained host manifest");

  try {
    await installPiAutoHostAccountEnforcement(pi);
  } catch {
    registerPiAutoHostAccountStartupFailure(pi);
    return;
  }

  // The bundle's worker entry, loaded first in its own module graph, already started
  // the single worker. Starting another registers every Goal tool twice.
  if (tuiWorkerStartedInProcess()) return;
  // This installs control.sock and, through its managed-goal path, goal.sock and
  // the single goal-worker instance. Do not initialize goalWorker separately.
  await startWorker(pi);
}

/** Fixed extension entrypoint for the wrapper's private pi-auto saved-Goal mode. */
export default function piAutoGoalWorker(pi: ExtensionAPI): Promise<void> {
  return activatePiAutoGoalWorker(pi);
}
