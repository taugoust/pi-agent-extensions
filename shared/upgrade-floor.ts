/**
 * One-time upgrade-floor migration (#1033). Deploy, stop every Pi and Paseo, then run
 *   node "$PI_CODING_AGENT_DIR/extensions/shared/upgrade-floor.ts"
 * and start them again. It refuses while a Pi, Paseo or a pre-systemd job runner is alive, so
 * nothing that still runs old code can hold or recreate the records it retires.
 */
import { execFile } from "node:child_process";
import { lstat, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { processStartToken } from "./process-identity.mjs";
import { worktreeLock } from "./worktree-lock.ts";

export type FloorPaths = {
  agentDir: string;
  sessionDir: string;
  tuiRoot: string;
  goalsRoot: string;
  goalTaskData: string;
};
export type Retired = { kind: string; id: string; detail?: string };

const JOB = /^job-[0-9a-f]{24}$/;
const OLD_TOMBSTONE = /^job-[0-9a-f]{24}\.removing-[0-9]+$/;
const OLD_LOCK_LEFTOVER = /-(?:candidate|retired)-[a-f0-9]{32}$/;
const JOB_UNIT_CGROUP = /\/pi-job-job-[0-9a-f]{24}\.service$/m;

const gone = (error: unknown) =>
  ["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
async function absentAs<T>(read: Promise<T>, absent: T): Promise<T> {
  try {
    return await read;
  } catch (error) {
    if (gone(error)) return absent;
    throw error;
  }
}
const entries = (dir: string) => absentAs(readdir(dir), [] as string[]);
const readJson = async (path: string) =>
  absentAs(readFile(path, "utf8").then(JSON.parse), undefined);
const isDirectory = async (path: string) =>
  (await absentAs(lstat(path), undefined))?.isDirectory() === true;
const taskLine = (task: unknown) =>
  String(task ?? "")
    .split("\n")[0]
    .slice(0, 120);

function alive(pid: unknown, token: unknown): boolean {
  if (!Number.isSafeInteger(pid) || typeof token !== "string") return false;
  try {
    return processStartToken(pid) === token;
  } catch (error) {
    if (gone(error)) return false;
    throw error;
  }
}

/** Every path must be set and exist. A wrong guess would report nothing to retire. */
export async function floorPaths(env = process.env): Promise<FloorPaths> {
  const agentDir = env.PI_CODING_AGENT_DIR;
  const tuiRoot = env.PI_TUI_WORKER_STATE_ROOT;
  const goalsRoot =
    env.PI_DELEGATED_GOALS_STATE_ROOT ??
    (env.XDG_STATE_HOME && join(env.XDG_STATE_HOME, "pi", "delegated-goals"));
  const sessionDir = env.PI_CODING_AGENT_SESSION_DIR;
  if (!agentDir || !sessionDir || !tuiRoot || !goalsRoot)
    throw new Error(
      "Set PI_CODING_AGENT_DIR, PI_CODING_AGENT_SESSION_DIR, PI_TUI_WORKER_STATE_ROOT and " +
        "XDG_STATE_HOME",
    );
  const goalTaskData = (await readJson(join(agentDir, "defaults", "workflows.json")))?.goals
    ?.taskData;
  if (!goalTaskData) throw new Error("The saved Goal store is not configured");
  for (const dir of [agentDir, sessionDir, tuiRoot, goalTaskData])
    if (!(await isDirectory(dir))) throw new Error(`${dir} is not a directory`);
  return { agentDir, sessionDir, tuiRoot, goalsRoot, goalTaskData };
}

/** Pi, Paseo and job runners outside a systemd unit belonging to this user. */
export async function oldProcesses(procRoot = "/proc"): Promise<string[]> {
  const found: string[] = [];
  for (const pid of await entries(procRoot)) {
    if (!/^[0-9]+$/.test(pid) || Number(pid) === process.pid) continue;
    const dir = join(procRoot, pid);
    try {
      if ((await lstat(dir)).uid !== process.getuid!()) continue;
      const comm = (await readFile(join(dir, "comm"), "utf8")).trim();
      const argv = (await readFile(join(dir, "cmdline"), "utf8")).split("\0");
      if (comm === "pi") found.push(`${pid} pi`);
      else if (comm.startsWith("Paseo")) found.push(`${pid} Paseo`);
      else if (
        argv.some((arg) => arg.endsWith("/background-job/runner.mjs")) &&
        !JOB_UNIT_CGROUP.test(await readFile(join(dir, "cgroup"), "utf8"))
      )
        found.push(`${pid} job runner without a systemd unit`);
    } catch (error) {
      if (!gone(error)) throw error;
    }
  }
  return found;
}

/** Jobs only old controllers wrote. Refuses while such a job's pane or command still runs. */
async function oldJobs(jobs: string): Promise<Retired[]> {
  const retire: Retired[] = [];
  for (const id of (await entries(jobs)).filter((name) => JOB.test(name))) {
    const dir = join(jobs, id);
    const launch = await readJson(join(dir, "launch.json"));
    const metadata = (await readJson(join(dir, "metadata.json"))) ?? {};
    const unread = !(await absentAs(lstat(join(dir, "notified")), undefined));
    const detail = `${unread ? "unread" : "read"} ${taskLine(metadata.command)}`;
    if (launch && !launch.unit) {
      const command = await readJson(join(dir, "process.json"));
      if (alive(launch.panePid, launch.paneStartToken) || alive(command?.pid, command?.startToken))
        throw new Error(`Background job ${id} without a systemd unit is still running`);
      retire.push({ kind: "background job without a systemd unit", id, detail });
    } else if (metadata.pane && (!metadata.pane.windowId || !metadata.pane.controlToken))
      retire.push({ kind: "old adopted pane job", id, detail });
  }
  return retire;
}

/** RPC tasks a saved Goal still points at would make the Goal unclearable. */
async function refuseGoalReferences(agentDir: string, tasks: string[]): Promise<void> {
  if (!tasks.length) return;
  const goals = (await readJson(join(agentDir, "defaults", "workflows.json")))?.goals;
  if (!goals?.taskData || !goals?.taskBinary)
    throw new Error("Old RPC tasks exist but the saved Goal store is not configured");
  const { stdout } = await promisify(execFile)(
    goals.taskBinary,
    ["rc.confirmation=off", "rc.hooks=off", "rc.gc=off", "export"],
    { env: { ...process.env, TASKDATA: goals.taskData, TASKRC: "/dev/null" }, maxBuffer: 1 << 28 },
  );
  const referenced = tasks.filter((task) => stdout.includes(task));
  if (referenced.length)
    throw new Error(`Saved Goals still point at old RPC tasks:\n${referenced.join("\n")}`);
}

async function headless(root: string): Promise<Retired[]> {
  const nativeDirs = new Set<string>();
  for (const name of await entries(join(root, "groups"))) {
    const text = await absentAs(readFile(join(root, "groups", name), "utf8"), "");
    for (const match of text.matchAll(/"[^"]*\/workers\/([0-9a-f]{24})"/g))
      nativeDirs.add(match[1]);
  }
  const retired: Retired[] = [];
  const groups = join(root, "headless-groups");
  for (const name of (await entries(groups)).filter((file) => file.endsWith(".json"))) {
    const group = (await readJson(join(groups, name))) ?? {};
    for (const child of group.children ?? []) {
      const worker = /\/workers\/([0-9a-f]{24})$/.exec(String(child.directory ?? ""))?.[1];
      const detail = `${child.reaped ? "read" : "unread"} ${taskLine(child.spec?.task)}`;
      retired.push({
        kind: "headless worker",
        id: `${name.slice(0, -5)} ${child.childId}`,
        detail,
      });
      if (worker && !nativeDirs.has(worker))
        await rm(join(root, "workers", worker), { recursive: true, force: true });
    }
    await rm(join(groups, name), { force: true });
  }
  for (const name of await entries(root)) {
    const path = join(root, name);
    const headlessLock = /^headless-owner-[0-9a-f]{32}\.lock$/.test(name);
    const fileShaped = /^owner-[0-9a-f]{32}\.lock$/.test(name) && !(await isDirectory(path));
    if (!headlessLock && !fileShaped) continue;
    await rm(path, { recursive: true, force: true });
    retired.push({ kind: "old owner lock file", id: name });
  }
  return retired;
}

async function backgroundGroups(state: string): Promise<Retired[]> {
  const jobs = join(state, "background-subagents-v1", "jobs");
  const retired: Retired[] = [];
  for (const id of await entries(jobs)) {
    const record = (await readJson(join(jobs, id, "state.json"))) ?? {};
    const unread = !(await absentAs(lstat(join(jobs, id, "notified")), undefined));
    const detail = `${unread ? "unread" : "read"} ${taskLine(record.summary)}`;
    retired.push({ kind: "old background group", id, detail });
  }
  await rm(jobs, { recursive: true, force: true });
  return retired;
}

/** Old controllers published directory locks and left candidates, retirees and tombstones. */
async function oldLocks(dirs: string[]): Promise<Retired[]> {
  const retired: Retired[] = [];
  for (const dir of dirs) {
    for (const name of await entries(dir)) {
      const path = join(dir, name);
      const oldLock = name.includes("lock") && (await isDirectory(path));
      if (!oldLock && !OLD_TOMBSTONE.test(name) && !OLD_LOCK_LEFTOVER.test(name)) continue;
      await rm(path, { recursive: true, force: true });
      retired.push({ kind: "old lock or tombstone", id: path });
    }
  }
  return retired;
}

async function removeEach(dir: string, kind: string, pattern: RegExp): Promise<Retired[]> {
  const retired: Retired[] = [];
  for (const name of (await entries(dir)).filter((entry) => pattern.test(entry))) {
    await rm(join(dir, name), { recursive: true, force: true });
    retired.push({ kind, id: name });
  }
  return retired;
}

/** A current-Goal checkpoint in the current format, or undefined when it already is one. */
function currentGoalCheckpoint(customType: string, data: any) {
  if (customType === "goals-state") return { customType: "goal-state", data: { goal: null } };
  if (customType !== "goal-state" || !data || typeof data !== "object") return undefined;
  const queue = ["queue", "pendingAction", "pendingUnshift"].some((key) => key in data);
  if (queue || data.goal?.status === "queued")
    return {
      customType,
      data: {
        ...data,
        goal: null,
        queue: undefined,
        pendingAction: undefined,
        pendingUnshift: undefined,
      },
    };
  const goal = data.goal;
  if (!goal || goal.tokenBudgetExplicit !== undefined) return undefined;
  // Before the explicit flag, a missing budget or 250k was the implicit default.
  const implicit = goal.tokenBudget === undefined || goal.tokenBudget === 250_000;
  const status = implicit && goal.status === "budget_limited" ? "paused" : goal.status;
  const tokenBudget = implicit ? undefined : goal.tokenBudget;
  return {
    customType,
    data: { ...data, goal: { ...goal, status, tokenBudget, tokenBudgetExplicit: !implicit } },
  };
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temporary = `${path}.upgrade-floor-${process.pid}`;
  await writeFile(temporary, text, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

/** Old current-Goal checkpoints, inline in session files or in the Goal run files. */
async function goalCheckpoints(sessionFiles: string[], runs: string): Promise<Retired[]> {
  const converted: Retired[] = [];
  for (const file of sessionFiles) {
    const lines = (await absentAs(readFile(file, "utf8"), "")).split("\n");
    let changed = false;
    const next = lines.map((line) => {
      if (!line.includes("goal")) return line;
      const entry = JSON.parse(line);
      const upgraded =
        entry.type === "custom" && currentGoalCheckpoint(entry.customType, entry.data);
      if (!upgraded) return line;
      changed = true;
      converted.push({ kind: "old Goal checkpoint", id: `${file} ${entry.id}` });
      return JSON.stringify({ ...entry, ...upgraded });
    });
    if (changed) await writeAtomic(file, next.join("\n"));
  }
  for (const name of (await entries(runs)).filter((file) => file.endsWith(".json"))) {
    const checkpoint = await readJson(join(runs, name));
    const upgraded = checkpoint && currentGoalCheckpoint(checkpoint.customType, checkpoint.data);
    if (!upgraded) continue;
    await writeAtomic(join(runs, name), JSON.stringify(upgraded));
    converted.push({ kind: "old Goal checkpoint", id: join(runs, name) });
  }
  return converted;
}

export async function migrateUpgradeFloor(
  paths: FloorPaths,
  procRoot = "/proc",
): Promise<Retired[]> {
  const running = await oldProcesses(procRoot);
  if (running.length)
    throw new Error(
      `Stop every Pi and Paseo before migrating. Still running:\n${running.join("\n")}`,
    );
  const state = join(paths.agentDir, "state");
  const jobStore = join(state, "background-jobs-v1");
  const retire = await oldJobs(join(jobStore, "jobs"));
  const rpcTasks = join(state, "native-tasks-v1");
  const tasks = (await entries(rpcTasks)).filter((name) => /^subagent-task-/.test(name));
  await refuseGoalReferences(paths.agentDir, tasks);
  // Directory locks go before taking the current file locks at the same paths.
  const retired = await oldLocks([
    jobStore,
    join(jobStore, "jobs"),
    join(state, "subagent-worktrees-v1"),
  ]);
  const watches = join(jobStore, "watches");
  for (const lock of [
    join(paths.tuiRoot, ".retention-lock"),
    ...(await entries(watches)).flatMap((owner) =>
      ["lock-state", "ack-lock"].map((dir) => join(watches, owner, dir, ".lock")),
    ),
  ]) {
    if (!(await isDirectory(lock))) continue;
    await rm(lock, { recursive: true, force: true });
    retired.push({ kind: "old lock or tombstone", id: lock });
  }
  const releases = [];
  try {
    for (const lock of [
      join(jobStore, ".lock"),
      join(jobStore, ".runtime-lock"),
      join(jobStore, ".retention-lock"),
      join(paths.tuiRoot, ".retention-lock"),
    ]) {
      const release = await worktreeLock(lock, { waitMs: 5_000 });
      if (!release) throw new Error(`${lock} is held. Something is still running`);
      releases.push(release);
    }
    for (const job of retire)
      await rm(join(jobStore, "jobs", job.id), { recursive: true, force: true });
    retired.push(...retire, ...(await headless(paths.tuiRoot)), ...(await backgroundGroups(state)));
    for (const task of tasks) {
      const record = await readJson(join(rpcTasks, task, "state.json"));
      retired.push({ kind: "old RPC task", id: task, detail: taskLine(record?.spec?.task) });
    }
    await rm(rpcTasks, { recursive: true, force: true });
    retired.push(
      ...(await removeEach(
        join(paths.agentDir, "subagents"),
        "old RPC child agent directory",
        /^subagent-child-[0-9a-f]{24}$/,
      )),
      ...(await removeEach(paths.goalsRoot, "old saved Goal catalog file", /./)),
      ...(await removeEach(paths.agentDir, "old global Goal file", /^pi-goal-state\.json$/)),
      ...(await goalCheckpoints(
        [
          ...(await entries(paths.sessionDir)).map((name) => join(paths.sessionDir, name)),
          ...(
            await entries(join(paths.tuiRoot, "workers"))
          ).map((worker) => join(paths.tuiRoot, "workers", worker, "session.jsonl")),
        ].filter((file) => file.endsWith(".jsonl")),
        join(paths.goalTaskData, "runs"),
      )),
    );
    return retired;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}

if (import.meta.main) {
  try {
    const retired = await migrateUpgradeFloor(await floorPaths());
    for (const { kind, id, detail } of retired)
      console.log(`${kind}\t${id}${detail ? `\t${detail}` : ""}`);
    console.log(`Retired ${retired.length} old records.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
