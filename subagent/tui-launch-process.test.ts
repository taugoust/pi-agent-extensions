import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { HeadlessForegroundManager } from "./headless-foreground.ts";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LaunchFailedBeforeProcess } from "./launch-record.ts";
import { atomicPrivateJson } from "./tui-worker-store.ts";
import {
  TuiWorkerTmux,
  processIdentity,
  processIsAlive,
  stopLaunchProcess,
} from "./tui-worker-tmux.ts";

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

test(
  "unreadable process data cannot prove a process stopped",
  {
    skip: process.platform !== "linux",
  },
  async () => {
    const nativeFs = createRequire(import.meta.url)("node:fs/promises");
    const readFile = nativeFs.readFile;
    const pid = 2_147_483_640;
    let failure: string | undefined;
    nativeFs.readFile = async (path: unknown, ...args: unknown[]) => {
      if (path === `/proc/${pid}/stat`) {
        if (failure)
          throw Object.assign(new Error("Unreadable fixture process"), { code: failure });
        return "malformed stat";
      }
      return readFile(path, ...args);
    };
    syncBuiltinESMExports();
    const manager: any = Object.create(HeadlessForegroundManager.prototype);
    try {
      for (const code of ["ENOENT", "ESRCH"]) {
        failure = code;
        assert.equal(await processIsAlive(pid, `${pid}:1`), false);
        await stopLaunchProcess(pid, `${pid}:1`, 1);
      }
      for (const code of ["EACCES", "EIO"]) {
        failure = code;
        await assert.rejects(processIsAlive(pid, `${pid}:1`), { code });
        await assert.rejects(stopLaunchProcess(pid, `${pid}:1`, 1), { code });
        assert.equal(
          await manager.runtimeState({ runtimePid: pid, runtimeProcessToken: `${pid}:1` }),
          "unknown",
        );
      }
      failure = undefined;
      await assert.rejects(processIsAlive(pid, `${pid}:1`));
      await assert.rejects(stopLaunchProcess(pid, `${pid}:1`, 1));
    } finally {
      nativeFs.readFile = readFile;
      syncBuiltinESMExports();
    }
  },
);

test(
  "an unknown runtime cannot pass the headless reap boundary",
  {
    skip: process.platform !== "linux",
  },
  async () => {
    const root = mkdtempSync(join(tmpdir(), "launch-unknown-reap-"));
    const manager: any = new HeadlessForegroundManager(
      root,
      () => "native",
      () => false,
    );
    let cleanups = 0;
    try {
      manager.ensureRuntimeIdentity = async (manifest: unknown) => manifest;
      manager.runtimeState = async () => "unknown";
      manager.verifyCleanupProof = () => {
        cleanups++;
        throw new Error("Cleanup boundary reached");
      };
      await assert.rejects(manager.sealAndReap({}, { spec: {} }, {}));
      assert.equal(cleanups, 0);
    } finally {
      await manager.shutdown(false);
      rmSync(root, { recursive: true, force: true });
    }
  },
);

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
