import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { processStartToken } from "./process-identity.mjs";
import { worktreeLock } from "./worktree-lock.ts";
import { readNativeOwnerGroups } from "../subagent/native-group-store.ts";
// The floor receives every root explicitly and never reads the live agent directory.
registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "@earendil-works/pi-coding-agent" ||
      (context.parentURL?.endsWith("/shared/subagent-worktrees.ts") &&
        specifier.includes("settings"))
    )
      return {
        shortCircuit: true,
        url:
          "data:text/javascript,export function loadWorktreeSettings(){}" +
          " export function getAgentDir(){throw Error('live agent directory')}",
      };
    return next(specifier, context);
  },
});
const { JobStore } = await import("../background-job/store.ts");
const { floorPaths, migrateUpgradeFloor } = await import("./upgrade-floor.ts");

const id = (digit: string) => `job-${digit.repeat(24)}`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-floor-"));
  const paths = {
    agentDir: join(root, "agent"),
    tuiRoot: join(root, "tui"),
    goalsRoot: join(root, "goals"),
    sessionDir: join(root, "sessions"),
    goalTaskData: join(root, "taskwarrior"),
  };
  const file = (path: string, value: unknown = {}) => {
    mkdirSync(dirname(join(root, path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, path), JSON.stringify(value), { mode: 0o600 });
  };
  const jobs = "agent/state/background-jobs-v1/jobs";
  file(`${jobs}/${id("a")}/launch.json`, { paneId: "%1", panePid: 999_999_999 });
  file(`${jobs}/${id("b")}/launch.json`, { unit: "pi-job.service" });
  file(`${jobs}/${id("b")}/metadata.json`, {
    ...{ schemaVersion: 1, id: id("b"), command: ":", cwd: root, shell: "/bin/sh" },
    ...{ createdAt: new Date(0).toISOString(), ownerPid: 1, sessionId: "o" },
  });
  file(`${jobs}/${id("c")}/metadata.json`, { pane: { paneId: "%2" } });
  mkdirSync(join(root, `${jobs}/.job-lock-${id("b")}/owner`), { recursive: true });
  mkdirSync(join(root, "agent/state/background-jobs-v1/watches/w/lock-state/.lock"), {
    recursive: true,
  });
  mkdirSync(join(root, "tui", "groups"), { recursive: true, mode: 0o700 });
  file("goals/catalog.json");
  file("agent/pi-goal-state.json");
  const checkpoint = (data: unknown) =>
    JSON.stringify({ type: "custom", id: "e1", customType: "goal-state", data });
  mkdirSync(join(root, "sessions"));
  writeFileSync(
    join(root, "sessions", "s.jsonl"),
    checkpoint({ goal: { id: "g", status: "budget_limited", tokenBudget: 250_000 } }),
  );
  const exists = (path: string) => existsSync(join(root, path));
  return { root, paths, jobs, file, exists, proc: mkdtempSync(join(tmpdir(), "proc-")) };
}

test("the migration retires only records old versions wrote", async () => {
  const { root, paths, jobs, exists, proc } = fixture();
  await migrateUpgradeFloor(paths, proc);
  assert.equal(exists(`${jobs}/${id("b")}/launch.json`), true);
  assert.equal(exists(`${jobs}/${id("a")}`), false);
  assert.equal(exists(`${jobs}/${id("c")}`), false);
  assert.equal(exists(`${jobs}/.job-lock-${id("b")}/owner`), false);
  assert.equal(exists("agent/state/background-jobs-v1/watches/w/lock-state/.lock"), false);
  assert.equal(exists("goals/catalog.json"), false);
  assert.equal(exists("agent/pi-goal-state.json"), false);
  const goal = JSON.parse(readFileSync(join(root, "sessions", "s.jsonl"), "utf8")).data.goal;
  assert.deepEqual(
    [goal.status, goal.tokenBudget, goal.tokenBudgetExplicit],
    ["paused", undefined, false],
  );
});

test("retained current records become readable by normal opens", async () => {
  const { paths, file, proc } = fixture();
  const group = { version: 1, id: `subagent-job-${"d".repeat(24)}`, owner: "o", children: [] };
  file(`tui/groups/${group.id}.json`, group);
  const store = new JobStore(join(paths.agentDir, "state", "background-jobs-v1"));
  await assert.rejects(store.initialize(false));
  await migrateUpgradeFloor(paths, proc);
  await store.initialize(false);
  assert.deepEqual(await store.listOwnerIds("o"), [id("b")]);
  assert.deepEqual(readNativeOwnerGroups(paths.tuiRoot, "o"), [group.id]);
});

test("live adopted panes keep their records and output", async () => {
  const { paths, jobs, file, exists, proc } = fixture();
  file(`${jobs}/${id("c")}/metadata.json`, {
    pane: { paneId: "%2", panePid: process.pid, paneToken: processStartToken(process.pid) },
  });
  file(`${jobs}/${id("c")}/output.log`, "retained output");
  await assert.rejects(migrateUpgradeFloor(paths, proc));
  assert.equal(exists(`${jobs}/${id("c")}/output.log`), true);
  assert.equal(exists(`${jobs}/${id("a")}`), true);
});

test("completion notification is not output retrieval", async () => {
  const { paths, jobs, file, proc } = fixture();
  file(`${jobs}/${id("a")}/notified`);
  file(`${jobs}/${id("c")}/retrieved-at`, 1);
  const retired = await migrateUpgradeFloor(paths, proc);
  assert.equal(retired.find((r) => r.id === id("a"))?.detail?.split(" ")[0], "unread");
  assert.equal(retired.find((r) => r.id === id("c"))?.detail?.split(" ")[0], "read");
});

test("late record, checkpoint and read failures precede every deletion", async () => {
  for (const bad of [
    "goals/catalog.json",
    "sessions/s.jsonl",
    "taskwarrior/runs/r.json",
    `tui/headless-owner-${"a".repeat(32)}.lock`,
  ]) {
    const { root, paths, exists, proc } = fixture();
    mkdirSync(dirname(join(root, bad)), { recursive: true });
    if (bad.endsWith("r.json")) mkdirSync(join(root, bad));
    else writeFileSync(join(root, bad), "broken");
    const session = readFileSync(join(paths.sessionDir, "s.jsonl"), "utf8");
    await assert.rejects(migrateUpgradeFloor(paths, proc));
    assert.equal(readFileSync(join(paths.sessionDir, "s.jsonl"), "utf8"), session);
    assert.equal(exists("agent/state/background-jobs-v1/jobs/" + id("a")), true);
    assert.equal(exists("goals/catalog.json"), true);
  }
});

test("each retirement is reported before its record is touched", async () => {
  const { paths, jobs, exists, proc } = fixture();
  const audit: string[] = [];
  await assert.rejects(
    migrateUpgradeFloor(paths, proc, (record) => {
      audit.push(record.id);
      if (record.id === id("a")) throw new Error("stop after first job");
    }),
  );
  assert.equal(audit.includes(id("a")), true);
  assert.equal(exists(`${jobs}/${id("a")}`), true);
  assert.equal(exists(`${jobs}/${id("c")}`), true);
});

test("all flocks precede cleanup, including legacy lock directories", async () => {
  const { root, paths, jobs, exists, proc } = fixture();
  const legacy = "agent/state/background-jobs-v1/.lock";
  mkdirSync(join(root, legacy));
  const release = await worktreeLock(join(paths.tuiRoot, ".retention-lock"));
  try {
    await assert.rejects(migrateUpgradeFloor(paths, proc));
    assert.equal(exists(legacy), true);
    assert.equal(exists(`${jobs}/.job-lock-${id("b")}/owner`), true);
    assert.equal(exists("goals/catalog.json"), true);
  } finally {
    await release!();
  }
  await migrateUpgradeFloor(paths, proc);
  assert.equal(exists(legacy), false);
});

test("a missing required Goal root refuses path discovery", async () => {
  const { paths, file } = fixture();
  mkdirSync(paths.goalTaskData);
  file("agent/defaults/workflows.json", { goals: { taskData: paths.goalTaskData } });
  await assert.rejects(
    floorPaths({
      PI_CODING_AGENT_DIR: paths.agentDir,
      PI_CODING_AGENT_SESSION_DIR: paths.sessionDir,
      PI_TUI_WORKER_STATE_ROOT: paths.tuiRoot,
      PI_DELEGATED_GOALS_STATE_ROOT: paths.goalsRoot + "-missing",
    }),
  );
});

test("regular old per-job lock files are retired", async () => {
  const { paths, jobs, file, exists, proc } = fixture();
  const lock = `${jobs}/.job-lock-${id("a")}`;
  file(lock);
  const retired = await migrateUpgradeFloor(paths, proc);
  assert.equal(exists(lock), false);
  assert.equal(
    retired.some((record) => record.id.endsWith(lock)),
    true,
  );
});

test("the migration changes nothing while an old process or job still runs", async () => {
  const { root, paths, jobs, exists } = fixture();
  const fakeProc = (cmdline: string, comm: string, cgroup = "0::/user.slice\n") => {
    const proc = mkdtempSync(join(tmpdir(), "proc-"));
    mkdirSync(join(proc, "4242"));
    writeFileSync(join(proc, "4242", "comm"), `${comm}\n`);
    writeFileSync(join(proc, "4242", "cmdline"), cmdline);
    writeFileSync(join(proc, "4242", "cgroup"), cgroup);
    return proc;
  };
  await assert.rejects(migrateUpgradeFloor(paths, fakeProc("pi\0", "pi")));
  const runner = "node\0/bundle/background-job/runner.mjs\0";
  await assert.rejects(migrateUpgradeFloor(paths, fakeProc(runner, "MainThread")));
  const running = `${jobs}/${id("f")}/launch.json`;
  mkdirSync(dirname(join(root, running)));
  writeFileSync(
    join(root, running),
    JSON.stringify({ panePid: process.pid, paneStartToken: processStartToken(process.pid) }),
  );
  await assert.rejects(migrateUpgradeFloor(paths, mkdtempSync(join(tmpdir(), "proc-"))));
  assert.equal(exists(`${jobs}/${id("a")}`), true);
  assert.equal(exists("goals/catalog.json"), true);
});
