/**
 * One-time upgrade-floor migration (#1033). Deploy, stop every Pi and Paseo, then run
 *   node "$PI_CODING_AGENT_DIR/extensions/shared/upgrade-floor.ts"
 * and start them again. It refuses while a Pi, Paseo or a pre-systemd job runner is alive, so
 * nothing that still runs old code can hold or recreate the records it retires.
 */
import { execFile, spawn } from "node:child_process";
import { lstat, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { processStartToken } from "./process-identity.mjs";
import { worktreeLock } from "./worktree-lock.ts";
import { initializeNativeGroupStore } from "../subagent/native-group-store.ts";
import { migrateBackgroundJobMembership } from "../background-job/store.ts";
import { initializeWorktreePathMembership } from "./worktree-ownership-store.ts";

export type FloorPaths = {
  agentDir: string;
  sessionDir: string;
  tuiRoot: string;
  goalsRoot: string;
  goalTaskData: string;
};
export type Retired = { kind: string; id: string; detail?: string };
type Change = { path: string; records: Retired[]; text?: string };

const JOB = /^job-[0-9a-f]{24}$/;
const OLD_TOMBSTONE = /^job-[0-9a-f]{24}\.removing-[0-9]+$/;
const OLD_LOCK_LEFTOVER = /(?:^\.job-lock-job-[a-f0-9]{24}$|-(?:candidate|retired)-[a-f0-9]{32}$)/;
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
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || typeof token !== "string")
    return false;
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
  for (const dir of [agentDir, sessionDir, tuiRoot, goalsRoot, goalTaskData])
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
    const unread = !(await absentAs(lstat(join(dir, "retrieved-at")), undefined));
    const detail = `${unread ? "unread" : "read"} ${taskLine(metadata.command)}`;
    const unitless = launch && !launch.unit;
    const adopted = metadata.pane && (!metadata.pane.windowId || !metadata.pane.controlToken);
    if (!unitless && !adopted) continue;
    const command = await readJson(join(dir, "process.json"));
    if (
      alive(launch?.panePid, launch?.paneStartToken) ||
      alive(command?.pid, command?.startToken) ||
      alive(metadata.pane?.panePid, metadata.pane?.paneToken)
    )
      throw new Error(`Background job ${id} is still running`);
    retire.push({
      kind: unitless ? "background job without a systemd unit" : "old adopted pane job",
      id,
      detail,
    });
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

async function headless(root: string, changes: Change[]): Promise<void> {
  const nativeDirs = new Set<string>();
  for (const name of await entries(join(root, "groups"))) {
    const text = await absentAs(readFile(join(root, "groups", name), "utf8"), "");
    for (const match of text.matchAll(/"[^"]*\/workers\/([0-9a-f]{24})"/g))
      nativeDirs.add(match[1]);
  }
  const groups = join(root, "headless-groups");
  for (const name of (await entries(groups)).filter((file) => file.endsWith(".json"))) {
    const group = (await readJson(join(groups, name))) ?? {};
    const records: Retired[] = [];
    changes.push({ path: join(groups, name), records });
    for (const child of group.children ?? []) {
      const worker = /\/workers\/([0-9a-f]{24})$/.exec(String(child.directory ?? ""))?.[1];
      // Headless records don't say whether the result was read, so count them as unread.
      const detail = `unread ${taskLine(child.spec?.task)}`;
      records.push({
        kind: "headless worker",
        id: `${name.slice(0, -5)} ${child.childId}`,
        detail,
      });
      if (worker && !nativeDirs.has(worker))
        changes.push({ path: join(root, "workers", worker), records: [] });
    }
  }
  for (const name of await entries(root)) {
    const path = join(root, name);
    const headlessLock = /^headless-owner-[0-9a-f]{32}\.lock$/.test(name);
    const fileShaped = /^owner-[0-9a-f]{32}\.lock$/.test(name) && !(await isDirectory(path));
    if (!headlessLock && !fileShaped) continue;
    changes.push({ path, records: [{ kind: "old owner lock file", id: name }] });
  }
}

async function backgroundGroups(state: string, changes: Change[]): Promise<void> {
  const jobs = join(state, "background-subagents-v1", "jobs");
  for (const id of await entries(jobs)) {
    const record = (await readJson(join(jobs, id, "state.json"))) ?? {};
    const detail = `unread ${taskLine(record.summary)}`;
    changes.push({ path: join(jobs, id), records: [{ kind: "old background group", id, detail }] });
  }
  changes.push({ path: jobs, records: [] });
}

/** Old controllers published directory locks and left candidates, retirees and tombstones. */
async function oldLocks(dirs: string[], changes: Change[]): Promise<void> {
  for (const dir of dirs) {
    for (const name of await entries(dir)) {
      const path = join(dir, name);
      const oldLock = name.includes("lock") && (await isDirectory(path));
      if (!oldLock && !OLD_TOMBSTONE.test(name) && !OLD_LOCK_LEFTOVER.test(name)) continue;
      changes.push({ path, records: [{ kind: "old lock or tombstone", id: path }] });
    }
  }
}

async function removeEach(dir: string, kind: string, pattern: RegExp, changes: Change[]) {
  for (const name of (await entries(dir)).filter((entry) => pattern.test(entry)))
    changes.push({ path: join(dir, name), records: [{ kind, id: name }] });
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
async function goalCheckpoints(sessionFiles: string[], runs: string, changes: Change[]) {
  for (const file of sessionFiles) {
    const lines = (await absentAs(readFile(file, "utf8"), "")).split("\n");
    const records: Retired[] = [];
    const next = lines.map((line) => {
      if (!line.trim()) return line;
      const entry = JSON.parse(line);
      const upgraded =
        entry.type === "custom" && currentGoalCheckpoint(entry.customType, entry.data);
      if (!upgraded) return line;
      records.push({ kind: "old Goal checkpoint", id: `${file} ${entry.id}` });
      return JSON.stringify({ ...entry, ...upgraded });
    });
    if (records.length) changes.push({ path: file, text: next.join("\n"), records });
  }
  for (const name of (await entries(runs)).filter((file) => file.endsWith(".json"))) {
    const checkpoint = await readJson(join(runs, name));
    const upgraded = checkpoint && currentGoalCheckpoint(checkpoint.customType, checkpoint.data);
    if (!upgraded) continue;
    changes.push({
      path: join(runs, name),
      text: JSON.stringify(upgraded),
      records: [{ kind: "old Goal checkpoint", id: join(runs, name) }],
    });
  }
}

/** Validate retired JSON records too, including records nested in retired directories. */
async function validateRecords(path: string): Promise<void> {
  if (await isDirectory(path)) {
    for (const name of await entries(path)) await validateRecords(join(path, name));
  } else if (path.endsWith(".json") || /\/(?:headless-)?owner-[a-f0-9]{32}(?:\.lock)?$/.test(path))
    await readJson(path);
  else if (path.endsWith(".jsonl")) {
    for (const line of (await absentAs(readFile(path, "utf8"), "")).split("\n"))
      if (line.trim()) JSON.parse(line);
  }
}

/** A legacy directory must stay in place until every migration lock has been acquired. */
async function migrationLock(path: string) {
  if (!(await isDirectory(path))) return worktreeLock(path);
  const handle = await open(path, "r");
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("flock", ["--nonblock", "0"], { stdio: [handle.fd, "ignore", "pipe"] });
      child.once("error", reject);
      child.once("exit", (code) =>
        code === 0 ? resolve() : reject(new Error(`${path} is held or flock failed`)),
      );
    });
    return () => handle.close();
  } catch (error) {
    await handle.close();
    throw error;
  }
}

const printRecord = ({ kind, id, detail }: Retired) =>
  console.log(`${kind}\t${id}${detail ? `\t${detail}` : ""}`);

export async function migrateUpgradeFloor(
  paths: FloorPaths,
  procRoot = "/proc",
  report: (record: Retired) => void = printRecord,
): Promise<Retired[]> {
  const running = await oldProcesses(procRoot);
  if (running.length)
    throw new Error(
      `Stop every Pi and Paseo before migrating. Still running:\n${running.join("\n")}`,
    );
  const state = join(paths.agentDir, "state");
  const jobStore = join(state, "background-jobs-v1");
  const changes: Change[] = (await oldJobs(join(jobStore, "jobs"))).map((job) => ({
    path: join(jobStore, "jobs", job.id),
    records: [job],
  }));
  const rpcTasks = join(state, "native-tasks-v1");
  const tasks = (await entries(rpcTasks)).filter((name) => /^subagent-task-/.test(name));
  await refuseGoalReferences(paths.agentDir, tasks);
  await headless(paths.tuiRoot, changes);
  await backgroundGroups(state, changes);
  for (const task of tasks) {
    const record = await readJson(join(rpcTasks, task, "state.json"));
    changes.push({
      path: join(rpcTasks, task),
      records: [
        { kind: "old RPC task", id: task, detail: `unread ${taskLine(record?.spec?.task)}` },
      ],
    });
  }
  changes.push({ path: rpcTasks, records: [] });
  await removeEach(
    join(paths.agentDir, "subagents"),
    "old RPC child agent directory",
    /^subagent-child-[0-9a-f]{24}$/,
    changes,
  );
  await removeEach(paths.goalsRoot, "old saved Goal catalog file", /./, changes);
  await removeEach(paths.agentDir, "old global Goal file", /^pi-goal-state\.json$/, changes);
  await oldLocks([jobStore, join(jobStore, "jobs"), join(state, "subagent-worktrees-v1")], changes);
  const watches = join(jobStore, "watches");
  for (const lock of [
    join(paths.tuiRoot, ".retention-lock"),
    ...(await entries(watches)).flatMap((owner) =>
      ["lock-state", "ack-lock"].map((dir) => join(watches, owner, dir, ".lock")),
    ),
  ]) {
    if (await isDirectory(lock))
      changes.push({ path: lock, records: [{ kind: "old lock or tombstone", id: lock }] });
  }
  for (const change of changes) await validateRecords(change.path);
  const checkpoints: Change[] = [];
  await goalCheckpoints(
    [
      ...(await entries(paths.sessionDir)).map((name) => join(paths.sessionDir, name)),
      ...(await entries(join(paths.tuiRoot, "workers"))).map((worker) =>
        join(paths.tuiRoot, "workers", worker, "session.jsonl"),
      ),
    ].filter((file) => file.endsWith(".jsonl")),
    join(paths.goalTaskData, "runs"),
    checkpoints,
  );
  const releases: Array<() => Promise<void>> = [];
  const retired: Retired[] = [];
  try {
    for (const lock of [
      join(jobStore, ".lock"),
      join(jobStore, ".runtime-lock"),
      join(jobStore, ".retention-lock"),
      join(paths.tuiRoot, ".retention-lock"),
    ]) {
      const release = await migrationLock(lock);
      if (!release) throw new Error(`${lock} is held. Something is still running`);
      releases.push(release);
    }
    // Report first: a removal that fails half-way must not hide what it already deleted.
    for (const { path, text, records } of [...checkpoints, ...changes]) {
      for (const record of records) {
        report(record);
        retired.push(record);
      }
      if (text === undefined) await rm(path, { recursive: true, force: true });
      else await writeAtomic(path, text);
    }
    // Normal opens refuse retained records without these memberships.
    initializeNativeGroupStore(paths.tuiRoot);
    await migrateBackgroundJobMembership(jobStore);
    await initializeWorktreePathMembership(paths.agentDir);
    return retired;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}

if (import.meta.main) {
  try {
    const retired = await migrateUpgradeFloor(await floorPaths());
    console.log(`Retired ${retired.length} old records.`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
