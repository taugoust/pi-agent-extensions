import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { atomicPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerTmux, processIdentity } from "./tui-worker-tmux.ts";

const launchToken = "a".repeat(64);
function intent(root: string) {
  atomicPrivateJson(join(root, "launch-intent.json"), {
    launchToken,
    socketPath: "/tmp/private-launch-server",
    serverEpoch: "1:2",
  });
}

test("recovery finds and stops a tagged gate without a pane file", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-tag-"));
  const gate = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const exited = once(gate, "exit");
  try {
    intent(root);
    const tmux: any = new TuiWorkerTmux();
    tmux.epoch = async () => "1:2";
    tmux.run = async () => `${launchToken} ${gate.pid} 0`;
    await tmux.stopUncommittedStartup(root);
    await exited;
    assert.equal(readFileSync(join(root, "launch-abort"), "utf8"), "abort\n");
  } finally {
    if (gate.exitCode === null && gate.signalCode === null) gate.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("the recorded server can prove no pane was created", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-no-tag-"));
  try {
    intent(root);
    const tmux: any = new TuiWorkerTmux();
    tmux.epoch = async () => "1:2";
    tmux.run = async () => "other-token 42 0";
    await tmux.stopUncommittedStartup(root);
    assert.equal(existsSync(join(root, "launch-abort")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unavailable or different server cannot prove a launch stopped", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-unknown-tag-"));
  try {
    intent(root);
    const tmux: any = new TuiWorkerTmux();
    tmux.epoch = async () => "2:3";
    await assert.rejects(tmux.stopUncommittedStartup(root));
    tmux.epoch = async () => {
      throw new Error("Unavailable fixture server");
    };
    await assert.rejects(tmux.stopUncommittedStartup(root));
    atomicPrivateJson(join(root, "launch-intent.json"), { socketPath: "/tmp/old-server" });
    await assert.rejects(tmux.stopUncommittedStartup(root));
  } finally {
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

test("creation tags the exact pane and preserves the previous selection", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-tag-command-"));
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
        foreground: index === 2,
        groupWindowId,
        parentDisposition: "native",
        launcher: realpathSync(executable),
        launchMode: "none",
        displayName: `tag-test-${index}`,
      });
      workers.push(worker);
      const saved = JSON.parse(readFileSync(join(directory, "launch-intent.json"), "utf8"));
      const tag = tmux("show-option", "-pqv", "-t", worker.placement!.paneId, "@pi-launch");
      assert.equal(tag, saved.launchToken);
      assert.equal(selection(), before);
      if (groupWindowId)
        assert.equal(tmux("display-message", "-p", "-t", groupWindowId, "#{pane_id}"), priorPane);
    }
  } finally {
    for (const worker of workers) await backend.stopFailedStartup(worker, 100);
    try {
      tmux("kill-server");
    } catch {}
    rmSync(root, { recursive: true, force: true });
  }
});
