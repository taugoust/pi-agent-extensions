import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TmuxTerminal } from "../terminal/tmux.ts";
import { TmuxWorkerTerminal } from "./tui-worker-tmux-terminal.ts";

test("a worker whose group window is full opens its own window in the same group (#1126)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-full-window-"));
  const socket = join(dir, "tmux.sock");
  const tmux = (...args: string[]) =>
    execFileSync("tmux", ["-S", socket, "-f", "/dev/null", ...args], { encoding: "utf8" }).trim();
  try {
    tmux("new-session", "-d", "-x", "40", "-y", "10", "-P", "-F", "#{pane_id}", "sleep 60");
    const window = tmux("display-message", "-p", "-t", "$0", "#{window_id}");
    tmux("set-option", "-w", "-t", window, "@pi_subagent_group_id", "subagent-job-full");
    // Fill the group window until tmux refuses another split.
    for (let i = 0; i < 20; i++)
      try {
        tmux("split-window", "-d", "-t", window, "sleep 60");
      } catch {
        break;
      }
    const terminal: any = new TmuxWorkerTerminal(
      new TmuxTerminal("tmux", { maxBuffer: 256 * 1024, clearTmuxEnvironment: true }),
    );
    const caller = {
      socketPath: socket,
      serverEpoch: await terminal.epoch(socket),
      sessionId: "$0",
      windowId: window,
      paneId: tmux("display-message", "-p", "-t", window, "#{pane_id}"),
      ownershipNonce: "a".repeat(64),
    };
    const allocated = await terminal.allocate(
      { caller, shell: "sleep 60", cwd: dir, nonce: "b".repeat(64), windowName: "overflow" },
      { groupId: "subagent-job-full", groupWindowId: window },
      () => {},
      () => {},
    );
    assert.equal(allocated.joined, false);
    assert.notEqual(allocated.placement.windowId, window);
    await terminal.present(allocated, "subagent-job-full", "overflow");
    assert.equal(
      tmux("show-options", "-wqv", "-t", allocated.placement.windowId, "@pi_subagent_group_id"),
      "subagent-job-full",
    );
  } finally {
    try {
      tmux("kill-server");
    } catch {}
    await rm(dir, { recursive: true, force: true });
  }
});
