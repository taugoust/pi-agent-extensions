import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { JobPlacement } from "../shared/background-job.ts";
import type { JobStore } from "./store.ts";
import type { JobLaunch } from "./types.ts";
import {
  resolveLocalPlacement,
  validatePlacement,
  type JobProcessBackend,
  type PaneState,
} from "./tmux.ts";

const exec = promisify(execFile);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}
type CommandResult = { stdout: string; stderr: string; code: number };
type CommandRunner = (file: string, args: string[], options?: object) => Promise<CommandResult>;

const defaultRunner: CommandRunner = async (file, args, options) => {
  try {
    const result = await exec(file, args, options);
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? failure.message,
      code: typeof failure.code === "number" ? failure.code : 1,
    };
  }
};

/** Runs the existing runner in a transient user unit. The tmux pane is only an output viewer. */
export class SystemdBackend implements JobProcessBackend {
  constructor(
    private readonly store: JobStore,
    private readonly tmuxPath: string,
    private readonly nodePath: string,
    private readonly runnerPath: string,
    private readonly run: CommandRunner = defaultRunner,
  ) {}

  private async systemctl(args: string[]): Promise<CommandResult> {
    return await this.run("systemctl", ["--user", ...args], { timeout: 5000 });
  }

  private async openViewer(id: string, jobDir: string, placement?: JobPlacement): Promise<string> {
    const socket = placement?.socketPath ?? this.store.socketPath;
    const target = placement?.paneId;
    if (socket === this.store.socketPath) await this.store.initializeRuntime();
    const output = shellQuote(`${jobDir}/output.log`);
    const unit = `pi-job-${id}.service`;
    const follower = [
      `tail -n +1 -F ${output} & follower=$!`,
      `while systemctl --user show -p ActiveState --value ${unit} | ` +
        "grep -Eq '^(active|activating)$'; do sleep 1; done",
      `kill "$follower" 2>/dev/null || true`,
      `status=$(systemctl --user show -p ExecMainStatus --value ${unit})`,
      `printf '\\nJob ended with exit status %s. Closing viewer shortly.\\n' "$status"`,
      "sleep 3",
    ].join("; ");
    const prefix = [
      "-S",
      socket,
      ...(socket === this.store.socketPath ? ["-f", this.store.tmuxConfigPath] : []),
    ];
    let viewerCommand: string[];
    if (target) {
      viewerCommand = ["split-window", "-d", "-P", "-F", "#{pane_id}", "-t", target];
    } else {
      const existing = await this.run(this.tmuxPath, [...prefix, "has-session", "-t", "pi-jobs"], {
        timeout: 5000,
      });
      viewerCommand =
        existing.code === 0
          ? ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "pi-jobs:"]
          : ["new-session", "-d", "-P", "-F", "#{pane_id}", "-s", "pi-jobs"];
    }
    const viewerArgs = [...prefix, ...viewerCommand, "-c", jobDir, "sh", "-c", follower];
    let result = await this.run(this.tmuxPath, viewerArgs, { timeout: 5000 });
    if (result.code !== 0 && target) {
      const targetSession = await this.run(
        this.tmuxPath,
        [...prefix, "display-message", "-p", "-t", target, "#{session_id}"],
        { timeout: 5000 },
      );
      if (targetSession.code === 0 && targetSession.stdout.trim()) {
        result = await this.run(
          this.tmuxPath,
          [
            ...prefix,
            "new-window",
            "-d",
            "-P",
            "-F",
            "#{pane_id}",
            "-t",
            targetSession.stdout.trim(),
            "-c",
            jobDir,
            "sh",
            "-c",
            follower,
          ],
          { timeout: 5000 },
        );
      }
    }
    if (result.code !== 0) throw new Error(`Could not open systemd job viewer: ${result.stderr}`);
    const pane = result.stdout.trim();
    if (!/^%[0-9]+$/.test(pane)) throw new Error("tmux returned no systemd viewer pane identity");
    return pane;
  }

  async launch(
    id: string,
    cwd: string,
    jobDir: string,
    shell: string,
    options?: { placement?: JobPlacement; infrastructure?: boolean; name?: string },
  ): Promise<JobLaunch> {
    if (process.platform !== "linux") throw new Error("Systemd background jobs require Linux");
    let placement = options?.placement;
    if (!options?.infrastructure) {
      placement ??= await resolveLocalPlacement(this.tmuxPath);
      await validatePlacement(this.tmuxPath, placement);
    }
    const unit = `pi-job-${id}`;
    // The runner loads the job's private environment file after launch. Do not copy secrets into
    // systemd-run argv or the unit's Environment property.
    const args = ["--user", "--unit", unit, "--collect", "--working-directory", cwd];
    args.push(this.nodePath, this.runnerPath, jobDir, shell, "1048576");
    const started = await this.run("systemd-run", args, { timeout: 10000 });
    if (started.code !== 0) throw new Error(`systemd-run failed: ${started.stderr}`);
    let paneId: string;
    try {
      paneId = await this.openViewer(id, jobDir, placement);
    } catch (error) {
      await this.systemctl(["stop", `${unit}.service`]);
      throw error;
    }
    return {
      schemaVersion: 1,
      viewerSocketPath: placement?.socketPath ?? this.store.socketPath,
      unit: `${unit}.service`,
      outputPath: `${jobDir}/output.log`,
      paneId,
      launchedAt: new Date().toISOString(),
    };
  }

  async paneState(_id: string, launch: JobLaunch): Promise<PaneState> {
    if (!launch.unit) throw new Error("Systemd unit identity is missing");
    const result = await this.systemctl(["show", launch.unit, "--property=ActiveState", "--value"]);
    if (result.code !== 0) return { exists: false };
    const state = result.stdout.trim();
    return state === "active" || state === "activating"
      ? { exists: true, dead: false }
      : { exists: true, dead: true };
  }

  async capture(_id: string, launch: JobLaunch): Promise<string> {
    if (!launch.outputPath) return "";
    try {
      return await readFile(launch.outputPath, "utf8");
    } catch {
      return "";
    }
  }

  async signal(_id: string, launch: JobLaunch, signal: NodeJS.Signals): Promise<void> {
    if (!launch.unit) throw new Error("Systemd unit identity is missing");
    const result = await this.systemctl(["kill", "--signal", signal, launch.unit]);
    if (result.code !== 0) throw new Error(result.stderr);
  }

  async kill(_id: string, launch: JobLaunch): Promise<void> {
    if (!launch.unit) return;
    const result = await this.systemctl(["stop", launch.unit]);
    if (result.code !== 0 && !/not loaded|not found/i.test(result.stderr))
      throw new Error(result.stderr);
  }

  async reap(_id: string, launch: JobLaunch): Promise<void> {
    if (!launch.unit) return;
    await this.systemctl(["reset-failed", launch.unit]);
    if (launch.paneId) {
      await this.run(
        this.tmuxPath,
        ["-S", launch.viewerSocketPath ?? this.store.socketPath, "kill-pane", "-t", launch.paneId],
        { timeout: 5000 },
      );
    }
  }

  attachCommand(launch?: JobLaunch): string {
    return launch?.outputPath ? `tail -F ${shellQuote(launch.outputPath)}` : "tail -F output.log";
  }
}
