/**
 * One-time upgrade-floor migration (#1033). Deploy, stop every Pi, then run
 *   node "$PI_CODING_AGENT_DIR/extensions/shared/upgrade-floor.ts"
 * and start Pi again. It refuses while a Pi or a pre-systemd job runner is alive, so nothing that
 * still runs old code can hold or recreate the records it retires or converts.
 */
import { lstat, readdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { processStartToken } from "./process-identity.mjs";
import { worktreeLock } from "./worktree-lock.ts";

export type FloorPaths = { agentDir: string; tuiRoot: string; goalsRoot: string };
export type FloorReport = Record<string, number>;

export function floorPaths(env = process.env, home = homedir()): FloorPaths {
  const state = env.XDG_STATE_HOME || join(home, ".local", "state");
  return {
    agentDir: env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent"),
    tuiRoot: env.PI_TUI_WORKER_STATE_ROOT ?? join(state, "pi-tui"),
    goalsRoot: env.PI_DELEGATED_GOALS_STATE_ROOT ?? join(state, "pi", "delegated-goals"),
  };
}

const JOB = /^job-[0-9a-f]{24}$/;
const OLD_TOMBSTONE = /^job-[0-9a-f]{24}\.removing-[0-9]+$/;
const OLD_LOCK_LEFTOVER = /-(?:candidate|retired)-[a-f0-9]{32}$/;
const JOB_UNIT_CGROUP = /\/pi-job-job-[0-9a-f]{24}\.service$/m;

const entries = (dir: string) => readdir(dir).catch(() => [] as string[]);
const readJson = async (path: string) => JSON.parse(await readFile(path, "utf8"));
const isDirectory = (path: string) =>
  lstat(path).then(
    (info) => info.isDirectory(),
    () => false,
  );
function alive(pid: unknown, token: unknown): boolean {
  if (!Number.isSafeInteger(pid) || typeof token !== "string") return false;
  try {
    return processStartToken(pid) === token;
  } catch {
    return false;
  }
}

/** Pi processes and job runners outside a systemd unit belonging to this user. */
export async function oldProcesses(procRoot = "/proc"): Promise<string[]> {
  const found: string[] = [];
  for (const pid of await entries(procRoot)) {
    if (!/^[0-9]+$/.test(pid) || Number(pid) === process.pid) continue;
    const dir = join(procRoot, pid);
    try {
      if ((await lstat(dir)).uid !== process.getuid!()) continue;
      const comm = (await readFile(join(dir, "comm"), "utf8")).trim();
      const argv = (await readFile(join(dir, "cmdline"), "utf8")).split("\0");
      if (comm === "pi" || basename(argv[0]) === "pi") found.push(`${pid} pi`);
      else if (
        argv.some((arg) => arg.endsWith("/background-job/runner.mjs")) &&
        !JOB_UNIT_CGROUP.test(await readFile(join(dir, "cgroup"), "utf8"))
      )
        found.push(`${pid} job runner without a systemd unit`);
    } catch {
      // The process exited while it was being read.
    }
  }
  return found;
}

/** Jobs only old controllers wrote. Refuses while such a job's pane or command still runs. */
async function oldJobs(jobs: string): Promise<string[]> {
  const retire: string[] = [];
  for (const id of (await entries(jobs)).filter((name) => JOB.test(name))) {
    const dir = join(jobs, id);
    const launch = await readJson(join(dir, "launch.json")).catch(() => undefined);
    const pane = (await readJson(join(dir, "metadata.json")).catch(() => ({}))).pane;
    if (launch && !launch.unit) {
      const command = await readJson(join(dir, "process.json")).catch(() => undefined);
      if (alive(launch.panePid, launch.paneStartToken) || alive(command?.pid, command?.startToken))
        throw new Error(`Background job ${id} without a systemd unit is still running`);
      retire.push(id);
    } else if (pane && (!pane.windowId || !pane.controlToken)) retire.push(id);
  }
  return retire;
}

async function retireJobs(jobs: string, retire: string[], report: FloorReport): Promise<void> {
  for (const id of retire) {
    const release = await worktreeLock(join(jobs, `.job-lock-${id}`), { waitMs: 5_000 });
    if (!release) throw new Error(`Background job ${id} is locked`);
    try {
      await rm(join(jobs, id), { recursive: true, force: true });
    } finally {
      await release();
    }
  }
  report["old background jobs"] = retire.length;
}

/** Old controllers published directory locks and left candidates, retirees and tombstones. */
async function retireOldLocks(dirs: string[], report: FloorReport): Promise<void> {
  report["old locks and tombstones"] = 0;
  for (const dir of dirs) {
    for (const name of await entries(dir)) {
      const path = join(dir, name);
      const oldLock = name.includes("lock") && (await isDirectory(path));
      if (!oldLock && !OLD_TOMBSTONE.test(name) && !OLD_LOCK_LEFTOVER.test(name)) continue;
      await rm(path, { recursive: true, force: true });
      report["old locks and tombstones"]++;
    }
  }
}

async function retireHeadless(root: string, report: FloorReport): Promise<void> {
  const groups = join(root, "headless-groups");
  const nativeDirs = new Set<string>();
  for (const name of await entries(join(root, "groups"))) {
    const text = await readFile(join(root, "groups", name), "utf8").catch(() => "");
    for (const match of text.matchAll(/"[^"]*\/workers\/([0-9a-f]{24})"/g))
      nativeDirs.add(match[1]);
  }
  report["headless groups"] = 0;
  report["headless worker directories"] = 0;
  for (const name of (await entries(groups)).filter((file) => file.endsWith(".json"))) {
    const group = await readJson(join(groups, name)).catch(() => ({ children: [] }));
    for (const child of group.children ?? []) {
      const worker = /\/workers\/([0-9a-f]{24})$/.exec(String(child.directory ?? ""))?.[1];
      if (!worker || nativeDirs.has(worker)) continue;
      await rm(join(root, "workers", worker), { recursive: true, force: true });
      report["headless worker directories"]++;
    }
    await rm(join(groups, name), { force: true });
    report["headless groups"]++;
  }
  report["old owner lock files"] = 0;
  for (const name of await entries(root)) {
    const path = join(root, name);
    const headless = /^headless-owner-[0-9a-f]{32}\.lock$/.test(name);
    const fileShaped = /^owner-[0-9a-f]{32}\.lock$/.test(name) && !(await isDirectory(path));
    if (!headless && !fileShaped) continue;
    await rm(path, { recursive: true, force: true });
    report["old owner lock files"]++;
  }
}

async function removeAll(path: string, label: string, report: FloorReport) {
  report[label] = (await entries(path)).length;
  await rm(path, { recursive: true, force: true });
}

export async function migrateUpgradeFloor(
  paths: FloorPaths,
  procRoot = "/proc",
): Promise<FloorReport> {
  const running = await oldProcesses(procRoot);
  if (running.length)
    throw new Error(
      `Stop every Pi and old job runner before migrating. Still running:\n${running.join("\n")}`,
    );
  const state = join(paths.agentDir, "state");
  const jobs = join(state, "background-jobs-v1");
  const retire = await oldJobs(join(jobs, "jobs"));
  const report: FloorReport = {};
  await retireOldLocks([jobs, join(jobs, "jobs"), join(state, "subagent-worktrees-v1")], report);
  await retireJobs(join(jobs, "jobs"), retire, report);
  await retireHeadless(paths.tuiRoot, report);
  await removeAll(join(state, "background-subagents-v1", "jobs"), "old background groups", report);
  await removeAll(join(state, "native-tasks-v1"), "old RPC tasks", report);
  report["old RPC child agent directories"] = 0;
  for (const name of await entries(join(paths.agentDir, "subagents"))) {
    if (!/^subagent-child-[0-9a-f]{24}$/.test(name)) continue;
    await rm(join(paths.agentDir, "subagents", name), { recursive: true, force: true });
    report["old RPC child agent directories"]++;
  }
  await removeAll(paths.goalsRoot, "old saved Goal catalog files", report);
  return report;
}

if (import.meta.main) {
  try {
    const report = await migrateUpgradeFloor(floorPaths());
    for (const [label, count] of Object.entries(report)) console.log(`${count}\t${label}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
