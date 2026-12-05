import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { atomicPrivateJson } from "./tui-worker-store.ts";
import { TuiWorkerTmux, processIdentity, processIsAlive } from "./tui-worker-tmux.ts";

test("launch errors before a process request carry live evidence", async () => {
  const tmux = new TuiWorkerTmux();
  await assert.rejects(
    tmux.launch({ windowName: "invalid name" } as any),
    (error: unknown) => error instanceof LaunchFailedBeforeProcess,
  );
});

test("an uncommitted gate is stopped by its saved PID and start token", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-process-"));
  const gate = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  const exited = once(gate, "exit");
  try {
    const token = await processIdentity(gate.pid!);
    atomicPrivateJson(join(root, "launch-pane.json"), {
      panePid: gate.pid,
      paneProcessToken: token,
    });
    await new TuiWorkerTmux().stopUncommittedStartup(root);
    await exited;
    assert.equal(await processIsAlive(gate.pid!, token), false);
    assert.equal(readFileSync(join(root, "launch-abort"), "utf8"), "abort\n");
  } finally {
    if (gate.exitCode === null && gate.signalCode === null) gate.kill("SIGKILL");
    await exited;
    rmSync(root, { recursive: true, force: true });
  }
});

test("old or missing pane files do not prove a launch process stopped", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-old-process-"));
  try {
    const tmux = new TuiWorkerTmux();
    await assert.rejects(tmux.stopUncommittedStartup(root));
    atomicPrivateJson(join(root, "launch-pane.json"), { paneId: "%1" });
    await assert.rejects(tmux.stopUncommittedStartup(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
