import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { processStartToken } from "./process-identity.mjs";
import { migrateUpgradeFloor } from "./upgrade-floor.ts";

const hex = (digit: string, length: number) => digit.repeat(length);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "upgrade-floor-"));
  const paths = {
    agentDir: join(root, "agent"),
    tuiRoot: join(root, "tui"),
    goalsRoot: join(root, "goals"),
  };
  const file = (path: string, value: unknown = {}) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(value), { mode: 0o600 });
  };
  const dir = (path: string) => mkdirSync(join(root, path), { recursive: true, mode: 0o700 });
  const jobs = "agent/state/background-jobs-v1/jobs";
  file(`${jobs}/job-${hex("a", 24)}/launch.json`, { paneId: "%1", panePid: 999_999_999 });
  file(`${jobs}/job-${hex("a", 24)}/result.json`);
  file(`${jobs}/job-${hex("b", 24)}/launch.json`, { unit: "pi-job.service" });
  file(`${jobs}/job-${hex("c", 24)}/metadata.json`, { pane: { paneId: "%2" } });
  dir(`${jobs}/.job-lock-job-${hex("b", 24)}/owner`);
  dir(`${jobs}/job-${hex("d", 24)}.removing-123`);
  dir("agent/state/background-jobs-v1/.retention-lock");
  dir("agent/state/subagent-worktrees-v1/allocation-1.lock");
  file("agent/state/subagent-worktrees-v1/record.json.lock");
  file("agent/state/native-tasks-v1/task/state.json");
  dir(`agent/subagents/subagent-child-${hex("e", 24)}/agent`);
  const headlessWorker = `${paths.tuiRoot}/workers/${hex("1", 24)}`;
  const nativeWorker = `${paths.tuiRoot}/workers/${hex("2", 24)}`;
  dir(`tui/workers/${hex("1", 24)}`);
  dir(`tui/workers/${hex("2", 24)}`);
  file("tui/headless-groups/subagent-job-1.json", { children: [{ directory: headlessWorker }] });
  file("tui/groups/subagent-job-2.json", { children: [{ directory: nativeWorker }] });
  file(`tui/headless-owner-${hex("3", 32)}.lock`, { pid: 1 });
  file(`tui/owner-${hex("4", 32)}.lock`, { pid: 1 });
  dir(`tui/owner-${hex("5", 32)}.lock`);
  file("goals/catalog.json");
  return { root, paths, jobs, exists: (path: string) => existsSync(join(root, path)) };
}

test("the migration retires only records old versions wrote", async () => {
  const { paths, jobs, exists } = fixture();
  const report = await migrateUpgradeFloor(paths, mkdtempSync(join(tmpdir(), "proc-")));
  assert.equal(report["old background jobs"], 2);
  assert.equal(exists(`${jobs}/job-${hex("b", 24)}/launch.json`), true);
  assert.equal(exists(`${jobs}/job-${hex("a", 24)}`), false);
  assert.equal(exists(`${jobs}/job-${hex("c", 24)}`), false);
  assert.equal(report["old locks and tombstones"], 4);
  assert.equal(exists("agent/state/subagent-worktrees-v1/record.json.lock"), true);
  assert.equal(exists(`tui/workers/${hex("1", 24)}`), false);
  assert.equal(exists(`tui/workers/${hex("2", 24)}`), true);
  assert.equal(exists("tui/groups/subagent-job-2.json"), true);
  assert.equal(exists(`tui/owner-${hex("5", 32)}.lock`), true);
  assert.equal(report["old owner lock files"], 2);
  assert.equal(exists("agent/state/native-tasks-v1"), false);
  assert.equal(exists(`agent/subagents/subagent-child-${hex("e", 24)}`), false);
  assert.equal(exists("goals"), false);
});

test("the migration changes nothing while a Pi or an old job still runs", async () => {
  const { root, paths, jobs, exists } = fixture();
  const proc = mkdtempSync(join(tmpdir(), "proc-"));
  mkdirSync(join(proc, "4242"));
  writeFileSync(join(proc, "4242", "comm"), "pi\n");
  writeFileSync(join(proc, "4242", "cmdline"), "pi\0");
  await assert.rejects(migrateUpgradeFloor(paths, proc));
  const running = `${jobs}/job-${hex("f", 24)}/launch.json`;
  mkdirSync(dirname(join(root, running)));
  writeFileSync(
    join(root, running),
    JSON.stringify({ panePid: process.pid, paneStartToken: processStartToken(process.pid) }),
  );
  await assert.rejects(migrateUpgradeFloor(paths, mkdtempSync(join(tmpdir(), "proc-"))));
  assert.equal(exists(`${jobs}/job-${hex("a", 24)}`), true);
  assert.equal(exists("tui/headless-groups/subagent-job-1.json"), true);
});
