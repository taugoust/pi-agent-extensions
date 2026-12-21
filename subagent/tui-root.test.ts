import assert from "node:assert/strict";
import { test } from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { processIsAlive } from "./tui-worker-tmux.ts";
import { captureRootPane, waitForRootPaneCondition } from "./tui-root-wait.ts";
import { reloadRoot } from "./tui-root-reload.ts";
import { fixtureFileTail, rootFixtureDiagnostics } from "./tui-root-diagnostics.ts";

const execute = promisify(execFile);
const launcher = process.env.PI_TUI_ROOT_LAUNCHER;
const mode = process.env.PI_TUI_ROOT_MODE ?? "none";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

test(
  "actual root subagent tool: guarded/native launch, crash hydration, group control, explicit " +
    "resume and reap",
  { skip: !launcher, timeout: 900_000 },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pi-root-"));
    const socket = join(root, "tmux.sock"),
      config = join(root, "agent"),
      result = join(root, "result.json"),
      permissionFile = join(root, "permission-target");
    await writeFile(permissionFile, "guarded fixture\n", { mode: 0o600 });
    const tmux = async (...args: string[]) =>
      (await execute("tmux", ["-S", socket, ...args], { timeout: 5000 })).stdout.trim();
    await mkdir(config, { mode: 0o700 });
    // Goals use workflows defaults, not ambient TASKDATA. Keep the database private
    // and writable in the Nix sandbox, including across reloads and child launches.
    await mkdir(join(config, "defaults"), { mode: 0o700 });
    await writeFile(
      join(config, "defaults", "workflows.json"),
      JSON.stringify({ goals: { taskData: join(root, "taskwarrior") } }),
    );
    const extensions = [
      fileURLToPath(new URL("../background-job/index.ts", import.meta.url)),
      fileURLToPath(new URL("../questionnaire/index.ts", import.meta.url)),
      fileURLToPath(new URL("./tui-worker-test-provider.ts", import.meta.url)),
      fileURLToPath(new URL("./tui-root-test-extension.ts", import.meta.url)),
    ];
    if (mode === "guard-only")
      extensions.unshift(fileURLToPath(new URL("../permission-gate/index.ts", import.meta.url)));
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        extensions,
        defaultProvider: "harness-test",
        defaultModel: "mock",
        defaultProjectTrust: "no",
        quietStartup: true,
      }),
    );
    await writeFile(
      join(config, "model-tiers.json"),
      JSON.stringify({ "harness-test": { cheap: "mock", expensive: "gpt-6.1-sol" } }),
    );
    // The guarded launcher writes state before Pi starts. Nix supplies an
    // unwritable HOME; isolate both launcher and descendant state in this fixture.
    const home = join(root, "home"),
      stateHome = join(root, "xdg-state");
    await mkdir(home, { mode: 0o700 });
    await mkdir(stateHome, { mode: 0o700 });
    const environment = {
      HOME: home,
      XDG_STATE_HOME: stateHome,
      PI_CODING_AGENT_DIR: config,
      PI_TUI_WORKER_STATE_ROOT: join(root, "state"),
      PI_TUI_ROOT_RESULT: result,
      PI_TUI_ROOT_TRACE: join(root, "control-trace.jsonl"),
      PI_TUI_WORKER_LAUNCHER: launcher!,
      PI_TUI_WORKER_LAUNCH_MODE: mode,
      PI_TUI_ROOT_PERMISSION_FILE: permissionFile,
      PI_PASEO_EXISTING_AGENT_ID: "malicious-parent-agent",
      PI_PASEO_BRIDGE_FORCE: "1",
      PI_PASEO_TMUX_TARGET: "malicious-session:9",
      PI_PASEO_CONTROL_SOCKET: "/tmp/malicious-paseo.sock",
    };
    const command = [
      "env",
      "-u",
      "AGENTSH_PERMISSION_GATE_SOCKET",
      "-u",
      "PI_SUBAGENT_ID",
      "-u",
      "PI_SUBAGENT_PERMISSION_SOCKET",
      "-u",
      "PI_SUBAGENT_PERMISSION_TOKEN",
      "-u",
      "PI_SESSION_ROUTING_FILE",
      "-u",
      "PI_SESSION_ROUTING_OWNER_SESSION",
      ...Object.entries(environment).map(([key, value]) => `${key}=${value}`),
      launcher!,
      "--session",
      join(root, "parent-session.jsonl"),
    ]
      .map(quote)
      .join(" ");
    let parentPane: string;
    const send = async (text: string) => {
      await tmux("send-keys", "-t", parentPane, "-l", text);
      await tmux("send-keys", "-t", parentPane, "Enter");
    };
    const capture = () =>
      tmux("capture-pane", "-p", "-S", "-200", "-t", parentPane).catch(() => "");
    const readPaneStatus = async () => {
      const [dead, exitStatus, exitSignal] = (
        await tmux(
          "display-message",
          "-p",
          "-t",
          parentPane,
          "#{pane_dead}|#{pane_dead_status}|#{pane_dead_signal}",
        )
      ).split("|");
      if (dead !== "0" && dead !== "1") throw new Error(`Unexpected pane status ${dead}`);
      return { dead: dead === "1", exitStatus, exitSignal };
    };
    const waitForPaneText = (marker: string, timeout: number) =>
      waitForRootPaneCondition({
        description: `rendered marker ${JSON.stringify(marker)}`,
        timeoutMs: timeout,
        readProgress,
        readPaneStatus,
        readValue: capture,
        isReady: (text) => text.includes(marker),
        capturePane: capture,
      });
    const waitForReady = () => waitForPaneText("ROOT_FIXTURE_READY", 30_000);
    // Commands exercise many workers. Renew the silence budget on durable
    // worker transitions, not spinner frames or repeated status polling.
    const readProgress = async () => {
      const workers = join(root, "state", "workers");
      const directories = (await readdir(workers).catch(() => [])).sort();
      const states = await Promise.all(
        directories.map(async (directory) => {
          try {
            const state = JSON.parse(
              await readFile(join(workers, directory, "state.json"), "utf8"),
            );
            const session = await stat(join(workers, directory, "session.jsonl")).catch(
              () => undefined,
            );
            return [directory, state.sequence, session?.size];
          } catch {
            return [directory, null];
          }
        }),
      );
      const session = await stat(join(root, "parent-session.jsonl")).catch(() => undefined);
      return JSON.stringify([session?.size, states]);
    };
    const waitFile = (path: string, timeout: number) =>
      waitForRootPaneCondition({
        description: `result file ${path}`,
        timeoutMs: timeout,
        readProgress,
        readPaneStatus,
        readValue: async () => {
          try {
            return JSON.parse(await readFile(path, "utf8"));
          } catch {
            return undefined;
          }
        },
        isReady: (value) => value !== undefined,
        capturePane: capture,
      });
    try {
      parentPane = await tmux(
        "new-session",
        "-d",
        "-P",
        "-F",
        "#{pane_id}",
        "-s",
        "root",
        "-x",
        "150",
        "-y",
        "45",
        command,
      );
      await tmux("set-option", "-p", "-t", parentPane, "remain-on-exit", "on");
      for (const [key, value] of Object.entries(environment))
        await tmux("set-environment", "-g", key, value);
      await waitForReady();
      await send("/tui-root-cancel-job-192");
      const cancelledWorkerJob = await waitFile(result, 90_000);
      assert.equal(cancelledWorkerJob.ok, true, JSON.stringify(cancelledWorkerJob));
      assert.equal(cancelledWorkerJob.result.ownedJobStopped, true);
      assert.equal(cancelledWorkerJob.result.guardedReap, true);
      await rm(result);
      await send("/tui-root-automatic-worktrees");
      const automaticWorktrees = await waitFile(result, 120_000);
      assert.equal(automaticWorktrees.ok, true, JSON.stringify(automaticWorktrees));
      assert.equal(automaticWorktrees.result.automaticNonGoalProvision, true);
      assert.equal(automaticWorktrees.result.authenticatedNestedReuse, true);
      assert.equal(automaticWorktrees.result.optionalParentCleanup, true);
      assert.equal(automaticWorktrees.result.sourceUnchanged, true);
      if (process.env.PI_TUI_AUTO_WORKTREE_ONLY === "1") return;
      await rm(result);
      await send("/tui-root-goal-start");
      const goalStart = await waitFile(result, 60_000);
      assert.equal(goalStart.ok, true, JSON.stringify(goalStart));
      const oldEpoch = await readFile(`${result}.epoch`, "utf8");
      await rm(result);
      await reloadRoot(result, oldEpoch, {
        send,
        capture: () =>
          captureRootPane({
            description: "parent reload to complete",
            readPaneStatus,
            capturePane: capture,
          }),
      });
      await send("/tui-root-goal-check");
      const goalCheck = await waitFile(result, 90_000);
      assert.equal(goalCheck.ok, true, JSON.stringify(goalCheck));
      assert.equal(goalCheck.result.reloadRebound, true);
      assert.equal(goalCheck.result.ordinarySteering, true);
      await rm(result);
      await send("/tui-root-retained-worktree-prepare");
      const retainedPrepare = await waitFile(result, 120_000);
      assert.equal(retainedPrepare.ok, true, JSON.stringify(retainedPrepare));
      assert.equal(retainedPrepare.result.retained, true);
      assert.equal(retainedPrepare.result.reaped, true);
      const retainedEpoch = await readFile(`${result}.epoch`, "utf8");
      await rm(result);
      await reloadRoot(result, retainedEpoch, {
        send,
        capture: () =>
          captureRootPane({
            description: "parent reload to reap retained worktree",
            readPaneStatus,
            capturePane: capture,
          }),
      });
      await send("/tui-root-retained-worktree-clean");
      const retainedCleanup = await waitFile(result, 120_000);
      assert.equal(retainedCleanup.ok, true, JSON.stringify(retainedCleanup));
      assert.equal(retainedCleanup.result.retainedDirectCleanup, true);
      assert.equal(retainedCleanup.result.managerReloaded, true);
      assert.equal(retainedCleanup.result.mergedBranchDeleted, true);
      if (process.env.PI_TUI_GOAL_ONLY === "1") return;
      await rm(result);
      await send("Root persistence fixture");
      await waitForPaneText("Deterministic completed task.", 30_000);
      await send("/tui-root-verification");
      const verification = await waitFile(result, 150_000);
      for (const stage of verification.result?.resultStages ?? []) {
        console.log(
          "ROOT_VERIFICATION_PHASE",
          JSON.stringify({
            exitCode: stage.exitCode,
            launched: stage.launched,
            terminal: stage.terminal,
          }),
        );
        console.log("ROOT_VERIFICATION_RESULT_CONTENT", JSON.stringify(stage.result.content));
        console.log("ROOT_VERIFICATION_RESULT_DETAILS", JSON.stringify(stage.result.details));
      }
      assert.equal(verification.ok, true, JSON.stringify(verification));
      assert.equal(verification.result.nativeManager, true);
      assert.equal(verification.result.realPermissionGate, mode === "guard-only");
      if (process.env.PI_TUI_VERIFY_ONLY === "1") return;
      await rm(result);
      await send("/tui-root-background");
      const first = await waitFile(result, 60_000);
      assert.equal(first.ok, true, JSON.stringify(first));
      const saved = first.result;
      process.kill(saved.rootPid, "SIGKILL");
      await waitForRootPaneCondition({
        description: "headless foreground child to exit after owner death",
        timeoutMs: 30_000,
        readProgress,
        // Root death is intentional here. Observe the child's process identity.
        readPaneStatus: async () => ({ dead: false }),
        readValue: () => processIsAlive(saved.headlessPid, saved.headlessToken),
        isReady: (alive) => !alive,
        capturePane: capture,
      });
      await sleep(500);
      await rm(result);
      parentPane = await tmux("new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "root:", command);
      await tmux("set-option", "-p", "-t", parentPane, "remain-on-exit", "on");
      await waitForReady();
      await send("/tui-root-check");
      const final = await waitFile(result, 170_000);
      assert.equal(final.ok, true, JSON.stringify(final));
      assert.equal(final.result.rootTool, true);
      assert.equal(final.result.guard, mode === "guard-only");
    } catch (error) {
      console.error(await rootFixtureDiagnostics(root).catch((failure) => String(failure)));
      console.error(
        `ROOT_CONTROL_TRACE\n${await fixtureFileTail(join(root, "control-trace.jsonl")).catch(
          (failure) => String(failure),
        )}`,
      );
      for (const pane of (await tmux("list-panes", "-a", "-F", "#{pane_id}").catch(() => ""))
        .split("\n")
        .filter(Boolean))
        console.error(
          `FIXTURE_PANE ` +
            `${pane}\n${await tmux("capture-pane", "-p", "-S", "-100", "-t", pane).catch(
              () => "unavailable",
            )}`,
        );
      console.error("ROOT_TEST_FAILURE", error);
      throw error;
    } finally {
      // Only this test's isolated tmux server is ever destroyed.
      await tmux("kill-server").catch(() => undefined);
      await sleep(1000);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  },
);
