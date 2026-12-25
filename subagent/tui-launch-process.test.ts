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

test("siblings replace missing or foreign group windows without touching them", async (t) => {
  const groupId = `subagent-job-${"1".repeat(24)}`;
  for (const foreground of [false, true]) {
    for (const state of ["missing", "untagged", "foreign", "owned"]) {
      await t.test(`${state} window with foreground=${foreground}`, async () => {
        const root = mkdtempSync(join(tmpdir(), "launch-group-window-"));
        const backend = new TuiWorkerTmux();
        const calls: string[][] = [];
        const joined = state === "owned";
        const windowId = joined ? "@2" : "@3";
        (backend as any).epoch = async () => "1:2";
        (backend as any).locate = async (_socket: string, paneId: string, nonce: string) => ({
          socketPath: "/tmp/fake",
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: paneId === "%1" ? "@1" : windowId,
          paneId,
          ownershipNonce: nonce,
        });
        (backend as any).run = async (_socket: string, args: string[]) => {
          calls.push(args);
          if (args[0] === "show-option") {
            assert.equal(args[args.indexOf("-t") + 1], "@2");
            if (state === "missing") throw new Error("Missing fixture window");
            return joined ? groupId : state === "untagged" ? "" : "another-group";
          }
          if (["split-window", "new-window", "new-session"].includes(args[0]))
            return `%42 ${process.pid}`;
          return "";
        };
        try {
          const manifest = await backend.launch({
            directory: root,
            ownerSessionId: "owner",
            taskId: "task",
            groupId,
            childId: `subagent-child-${"2".repeat(24)}`,
            attempt: 1,
            cwd: root,
            caller: {
              socketPath: "/tmp/fake",
              serverEpoch: "1:2",
              sessionId: "$1",
              windowId: "@1",
              paneId: "%1",
              ownershipNonce: "caller",
            },
            groupWindowId: "@2",
            foreground,
            parentDisposition: "native",
            launcher: process.execPath,
            launchMode: "none",
          });
          assert.equal(manifest.placement?.windowId, windowId);
          const allocations = calls.filter((args) =>
            ["split-window", "new-window", "new-session"].includes(args[0]),
          );
          assert.equal(allocations.length, 1);
          assert.equal(
            allocations[0][0],
            joined ? "split-window" : foreground ? "new-session" : "new-window",
          );
          assert.equal(
            calls.some((args) => args.includes("automatic-rename") && args.includes("off")),
            !joined,
          );
          assert.equal(
            calls.some((args) => args.includes("allow-rename") && args.includes("off")),
            !joined,
          );
          if (joined) assert.equal(allocations[0][allocations[0].indexOf("-t") + 1], "@2");
          else
            assert.deepEqual(
              calls.filter((args) => args.includes("@2") && args[0] !== "show-option"),
              [],
            );
          assert.equal(readFileSync(join(root, "launch-ready"), "utf8"), "ready\n");
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      });
    }
  }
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

test("old pane files without a process identity stay undecided", async () => {
  const root = mkdtempSync(join(tmpdir(), "launch-old-process-"));
  try {
    const tmux = new TuiWorkerTmux();
    await tmux.stopUncommittedStartup(root);
    atomicPrivateJson(join(root, "launch-pane.json"), { paneId: "%1" });
    await assert.rejects(tmux.stopUncommittedStartup(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
