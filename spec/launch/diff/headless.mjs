// Differential check for the real headless foreground launch pipeline.
// The spawn seam stops at the process boundary so the adapter can inspect write-ahead intent.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const name = "headless";
export const sandbox = true;
export const scenarios = false;
export const traces = 1;
export const maxSteps = 1;
export const witnessSeeds = 0;

let Manager;
let WorkerStore;
let root;
let savedAgentDir;
let savedLauncher;
let savedMode;
let savedMkfifo;
export async function setup() {
  root = mkdtempSync(join(tmpdir(), "launch-headless-diff-"));
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  savedLauncher = process.env.PI_TUI_WORKER_LAUNCHER;
  savedMode = process.env.PI_TUI_WORKER_LAUNCH_MODE;
  savedMkfifo = process.env.TEST_MKFIFO;
  const mkfifo = spawnSync("/bin/sh", ["-c", "command -v mkfifo"], { encoding: "utf8" });
  if (mkfifo.status !== 0) throw new Error("mkfifo is required by the headless launch adapter");
  process.env.TEST_MKFIFO = mkfifo.stdout.trim();
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_TUI_WORKER_LAUNCHER = process.execPath;
  process.env.PI_TUI_WORKER_LAUNCH_MODE = "none";
  ({ HeadlessForegroundManager: Manager } =
    await import("../../../subagent/headless-foreground.ts"));
  ({ TuiWorkerStore: WorkerStore } = await import("../../../subagent/tui-worker-store.ts"));
  return {};
}

export async function teardown() {
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  if (savedLauncher === undefined) delete process.env.PI_TUI_WORKER_LAUNCHER;
  else process.env.PI_TUI_WORKER_LAUNCHER = savedLauncher;
  if (savedMode === undefined) delete process.env.PI_TUI_WORKER_LAUNCH_MODE;
  else process.env.PI_TUI_WORKER_LAUNCH_MODE = savedMode;
  if (savedMkfifo === undefined) delete process.env.TEST_MKFIFO;
  else process.env.TEST_MKFIFO = savedMkfifo;
  rmSync(root, { recursive: true, force: true });
}

let checked;
async function checkIntentBeforeReservation() {
  const mismatches = [];
  for (const reserved of [false, true]) {
    const directory = join(root, reserved ? "reserved" : "unreserved");
    const manager = new Manager(
      root,
      () => "native",
      () => true,
    );
    manager.persist = () => {};
    manager.failLaunch = async () => {};
    const child = {
      directory,
      taskId: "subagent-task-00000000000000000000000a",
      childId: reserved
        ? "subagent-child-00000000000000000000000b"
        : "subagent-child-00000000000000000000000c",
      attempt: 1,
      spec: { task: "headless launch recovery", cwd: root },
      status: "queued",
    };
    const group = {
      id: reserved
        ? "subagent-job-00000000000000000000000d"
        : "subagent-job-00000000000000000000000e",
      owner: "launch-diff-owner",
      launchMode: "none",
      children: [child],
    };
    manager.groups.set(group.id, group);
    const originalReserve = manager.reserveLaunchStderr.bind(manager);
    manager.reserveLaunchStderr = (target) => {
      const intent = new WorkerStore(target.directory).path("launch-intent.json");
      try {
        readFileSync(intent);
      } catch {
        mismatches.push({ rule: "headless-intent-before-process", step: 0, move: "spawn" });
        throw new Error("headless launch intent was not committed before process request");
      }
      if (!reserved) throw new Error("fixture crash before process reservation");
      return originalReserve(target);
    };
    manager.spawnProcess = () => {
      const store = new WorkerStore(directory);
      try {
        readFileSync(store.path("launch-intent.json"));
        readFileSync(store.path("rpc.stderr.log"));
      } catch {
        mismatches.push({ rule: "headless-intent-before-process", step: 0, move: "spawn" });
      }
      throw new Error("fixture crash after process reservation");
    };
    try {
      let launchError;
      await manager.launchWorker(group, child).catch((error) => {
        launchError = String(error);
      });
      if (!existsSync(new WorkerStore(directory).path("launch-intent.json")))
        mismatches.push({
          rule: "headless-intent-before-process",
          step: 0,
          move: "intent",
          detail: { error: launchError },
        });
      manager.reserveLaunchStderr = originalReserve;
      const canProveNoSpawn = manager.fenceUnspawnedLaunch(child);
      if (canProveNoSpawn !== !reserved)
        mismatches.push({ rule: "headless-recovery-evidence", step: 0, move: "recover" });
    } catch (error) {
      mismatches.push({
        rule: "headless-intent-before-process",
        step: 0,
        move: "launch",
        detail: { error: String(error) },
      });
    } finally {
      await manager.shutdown(false);
    }
  }
  return mismatches;
}

export async function replay() {
  checked ??= await checkIntentBeforeReservation();
  return { mismatches: checked, covered: ["headless-intent-before-process", "headless-recovery"] };
}
