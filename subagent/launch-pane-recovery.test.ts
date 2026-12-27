import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomicPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerTmux } from "./tui-worker-tmux.ts";
import { workerRunning, workerUnit } from "./worker-scope.ts";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.ts";

test("an uncommitted launch stops the scope its intent names", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-scope-"));
  const workerEpoch = randomBytes(16).toString("hex");
  const unit = workerUnit({ workerEpoch });
  const manifest = { workerEpoch, sessionFile: join(root, "session.jsonl") };
  const gate = spawn(
    "systemd-run",
    [
      "--user",
      "--scope",
      "--quiet",
      "--unit",
      unit,
      "--",
      "flock",
      "--close",
      "--nonblock",
      join(root, "pi.flock"),
      "sh",
      "-c",
      "echo started; exec sleep 60",
    ],
    { detached: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const exited = once(gate, "exit");
  try {
    await once(gate.stdout!, "data");
    assert.equal(await workerRunning(manifest), true);
    atomicPrivateJson(join(root, "launch-intent.json"), { workerEpoch });
    await new TuiWorkerTmux().stopUncommittedStartup(root);
    await exited;
    assert.equal(await workerRunning(manifest), false);
    assert.equal(readFileSync(join(root, "launch-abort"), "utf8"), "abort\n");
  } finally {
    if (gate.exitCode === null && gate.signalCode === null) gate.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("a readable directory without the intent fence proves no pane request", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-no-intent-"));
  try {
    await new TuiWorkerTmux().stopUncommittedStartup(root);
    assert.equal(existsSync(join(root, "launch-abort")), false);
    await assert.rejects(new TuiWorkerTmux().stopUncommittedStartup(join(root, "missing")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("creation preserves the previous selection", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-tag-command-"));
  const releaseOwner = takeOwnerLock(ownerLockPath(root, "parent"))!;
  const socket = join(root, "tmux.sock");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socket, ...args], {
      encoding: "utf8",
    }).trim();
  const executable = process.env
    .PATH!.split(":")
    .map((dir) => join(dir, "true"))
    .find((path) => existsSync(path));
  assert.ok(executable);
  const backend = new TuiWorkerTmux();
  const workers: any[] = [];
  try {
    tmux("-f", "/dev/null", "new-session", "-d", "-s", "parent", "sleep 300");
    const pid = tmux("display-message", "-p", "#{pid}");
    const original = tmux("display-message", "-p", "#{pane_id}");
    const caller = await backend.resolveCaller({ TMUX: `${socket},${pid},0`, TMUX_PANE: original });
    const selection = () =>
      tmux("display-message", "-p", "-t", caller.sessionId, "#{window_id} #{pane_id}");
    const before = selection();
    for (const index of [1, 2, 3]) {
      const directory = join(root, "workers", String(index).repeat(24));
      const groupWindowId = index === 3 ? workers[0].placement.windowId : undefined;
      const priorPane = groupWindowId
        ? tmux("display-message", "-p", "-t", groupWindowId, "#{pane_id}")
        : undefined;
      const worker = await backend.launch({
        directory,
        ownerSessionId: "parent",
        taskId: `subagent-task-${String(index).repeat(24)}`,
        groupId: `subagent-job-${"a".repeat(24)}`,
        childId: `subagent-child-${String(index).repeat(24)}`,
        attempt: 1,
        caller,
        cwd: root,
        groupWindowId,
        parentDisposition: "native",
        launcher: realpathSync(executable),
        launchMode: "none",
        displayName: `tag-test-${index}`,
      });
      workers.push(worker);
      assert.equal(selection(), before);
      if (groupWindowId)
        assert.equal(tmux("display-message", "-p", "-t", groupWindowId, "#{pane_id}"), priorPane);
    }
  } finally {
    for (const worker of workers) await backend.stopFailedStartup(worker);
    releaseOwner();
    try {
      tmux("kill-server");
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
