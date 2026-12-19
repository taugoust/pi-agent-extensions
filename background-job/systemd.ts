import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { JobPlacement } from "../shared/background-job.ts";
import type { JobStore } from "./store.ts";
import type { JobLaunch } from "./types.ts";
import {
  processStartToken,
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
    private readonly readCpu: (group: string) => Promise<string> = (group) =>
      readFile(`/sys/fs/cgroup${group}/cpu.stat`, "utf8"),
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
    const startedServer = await this.run(
      this.tmuxPath,
      [
        ...prefix,
        "start-server",
        ...(socket === this.store.socketPath ? [";", "set-option", "-g", "exit-empty", "off"] : []),
      ],
      {
        timeout: 5000,
      },
    );
    if (startedServer.code !== 0)
      throw new Error(`Could not start systemd viewer tmux server: ${startedServer.stderr}`);
    const server = await this.run(this.tmuxPath, [...prefix, "display-message", "-p", "#{pid}"], {
      timeout: 5000,
    });
    if (server.code !== 0 || !/^\d+$/.test(server.stdout.trim()))
      throw new Error(`Could not identify systemd viewer tmux server: ${server.stderr}`);
    const serverPid = Number(server.stdout.trim());
    const serverToken = await processStartToken(serverPid);
    const ownerToken = await processStartToken(process.pid);
    const nonce = randomBytes(32).toString("hex");
    const intentPath = `${jobDir}/launch-intent.json`;
    const command =
      `PASEO_BACKGROUND_JOB_LAUNCH=${Buffer.from(intentPath).toString("base64url")}.${nonce} ` +
      `sh -c ${shellQuote(follower)}`;
    await writeFile(
      intentPath,
      JSON.stringify({
        schemaVersion: 1,
        nonce,
        command,
        jobId: id,
        socketPath: await realpath(socket),
        serverEpoch: `${serverPid}:${serverToken.split(":").at(-1)}`,
        ownerPid: process.pid,
        ownerToken: `${process.pid}:${ownerToken.split(":").at(-1)}`,
      }),
      { mode: 0o600, flag: "wx" },
    );
    const viewerArgs = [...prefix, ...viewerCommand, "-c", jobDir, command];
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
            command,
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
      if (!placement || placement.socketPath === this.store.socketPath)
        paneId = await this.store.withRuntimeLock(async () => {
          try {
            return await this.openViewer(id, jobDir, placement);
          } finally {
            await this.run(
              this.tmuxPath,
              ["-S", this.store.socketPath, "set-option", "-g", "exit-empty", "on"],
              { timeout: 5000 },
            );
          }
        });
      else paneId = await this.openViewer(id, jobDir, placement);
    } catch (error) {
      await this.systemctl(["stop", `${unit}.service`]);
      throw error;
    }
    const invocation = await this.systemctl([
      "show",
      `${unit}.service`,
      "--property=InvocationID",
      "--value",
    ]);
    const invocationId =
      invocation.code === 0 && /^[a-f0-9]{32}$/.test(invocation.stdout.trim())
        ? invocation.stdout.trim()
        : undefined;
    return {
      schemaVersion: 1,
      ...(invocationId ? { invocationId } : {}),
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
    if (result.code !== 0) return { exists: undefined };
    const state = result.stdout.trim();
    // Neither a failed query nor deactivation proves the recorded invocation is dead (#780).
    return state === "active" || state === "activating"
      ? { exists: true, dead: false }
      : { exists: undefined };
  }

  async progress(
    _id: string,
    launch: JobLaunch,
  ): Promise<{ identity: string; cpuUsec: number } | undefined> {
    if (!launch.unit || !launch.invocationId) return undefined;
    const query = () =>
      this.systemctl(["show", launch.unit!, "--property=InvocationID,ActiveState,ControlGroup"]);
    const before = await query();
    if (before.code !== 0) return undefined;
    const fields = Object.fromEntries(
      before.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const at = line.indexOf("=");
          return [line.slice(0, at), line.slice(at + 1)];
        }),
    );
    if (
      fields.InvocationID !== launch.invocationId ||
      fields.ActiveState !== "active" ||
      !fields.ControlGroup?.startsWith("/")
    )
      return undefined;
    try {
      // cgroup v2 accounts for descendants too, including children that have already exited.
      const cpu = await this.readCpu(fields.ControlGroup);
      const usage = /^usage_usec ([0-9]+)$/m.exec(cpu);
      if (!usage) return undefined;
      const after = await query();
      if (after.code !== 0 || after.stdout !== before.stdout) return undefined;
      return { identity: `${launch.unit}:${launch.invocationId}`, cpuUsec: Number(usage[1]) };
    } catch {
      return undefined;
    }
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

  async requestKill(_id: string, launch: JobLaunch): Promise<void> {
    if (!launch.unit) throw new Error("Systemd unit identity is missing");
    const result = await this.systemctl([
      "kill",
      "--kill-whom=main",
      "--signal",
      "SIGUSR2",
      launch.unit,
    ]);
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

  async reapUnpublished(id: string): Promise<void> {
    const intentPath = `${this.store.jobDir(id)}/launch-intent.json`;
    let intent;
    try {
      intent = JSON.parse(await readFile(intentPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const marker = `PASEO_BACKGROUND_JOB_LAUNCH=${Buffer.from(intentPath).toString("base64url")}.`;
    if (
      !intent ||
      intent.schemaVersion !== 1 ||
      intent.jobId !== id ||
      typeof intent.nonce !== "string" ||
      !/^[a-f0-9]{64}$/.test(intent.nonce) ||
      typeof intent.command !== "string" ||
      !intent.command.startsWith(`${marker}${intent.nonce} sh -c `) ||
      typeof intent.socketPath !== "string" ||
      !intent.socketPath.startsWith("/") ||
      intent.socketPath.includes("\0") ||
      typeof intent.serverEpoch !== "string" ||
      !/^[1-9][0-9]*:[0-9]+$/.test(intent.serverEpoch)
    )
      throw new Error("Cannot verify unpublished viewer launch evidence");
    let socket: string;
    try {
      socket = await realpath(intent.socketPath);
      const info = await lstat(socket);
      if (socket !== intent.socketPath || !info.isSocket() || info.uid !== process.getuid?.())
        throw new Error("Cannot verify unpublished viewer socket");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const [pid, birth] = intent.serverEpoch.split(":");
    const serverPid = Number(pid);
    if (!Number.isSafeInteger(serverPid)) throw new Error("Invalid viewer server identity");
    const sameServer = async () => {
      if ((await processStartToken(serverPid)) !== `linux-proc:${birth}`)
        throw new Error("Unpublished viewer server identity changed");
    };
    const tmux = async (args: string[]) => {
      const result = await this.run(this.tmuxPath, ["-S", socket, ...args], { timeout: 5000 });
      if (result.code !== 0) throw new Error("Cannot verify unpublished viewer pane");
      return result.stdout;
    };
    // Expand unsafe format delimiters as characters, not format syntax. In particular a job
    // path containing #{...} or #(shell) must remain literal in both comparisons.
    const literal = (value: string) =>
      value.replace(/[#},]/g, (char) => `#{a:${char.charCodeAt(0)}}`);
    const eq = (name: string, value: string) => `#{==:#{${name}},${literal(value)}}`;
    const listing = await this.run(
      this.tmuxPath,
      [
        "-S",
        socket,
        "list-panes",
        "-a",
        "-F",
        "#{pid}|#{pane_id}|#{window_id}|#{pane_pid}|#{pane_start_command}",
      ],
      { timeout: 5000 },
    );
    if (listing.code !== 0) {
      // kill-server can leave its socket briefly. Require both a dead original server and
      // an exact no-server response. Permission errors or a replacement never prove absence.
      const absent = [
        `no server running on ${socket}`,
        `error connecting to ${socket} (No such file or directory)`,
      ];
      if (!listing.stdout && absent.includes(listing.stderr.trim())) {
        try {
          await processStartToken(serverPid);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
      }
      throw new Error("Cannot verify unpublished viewer server absence");
    }
    await sameServer();
    const panes = listing.stdout
      .trimEnd()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const fields = line.split("|");
        const [server, pane, window, panePid, ...commandFields] = fields;
        const rendered = commandFields.join("|");
        if (
          fields.length < 5 ||
          server !== pid ||
          !/^%[0-9]+$/.test(pane) ||
          !/^@[0-9]+$/.test(window) ||
          !/^(?:[1-9][0-9]*)?$/.test(panePid)
        )
          throw new Error("Cannot verify unpublished viewer pane identity");
        // tmux quotes the single command argument. Decode its vis escapes before comparing
        // with the raw intent. Preserve that exact rendered value for the atomic guard.
        let command;
        if (rendered.startsWith(`"${marker}${intent.nonce} sh -c `))
          command = JSON.parse(
            rendered.replace(/\\(\\|[$`]|a|v|[0-7]{1,3})/g, (escape, code) => {
              if (code === "\\") return escape;
              if (code === "$" || code === "`") return code;
              const value = code === "a" ? 7 : code === "v" ? 11 : parseInt(code, 8);
              return `\\u${value.toString(16).padStart(4, "0")}`;
            }),
          );
        return { pane, window, panePid, rendered, command };
      });
    for (const { pane, window, panePid, rendered, command } of panes) {
      if (command !== intent.command) continue;
      const commandMatches = eq("pane_start_command", rendered);
      await sameServer();
      const guard = [
        eq("pid", pid),
        eq("pane_id", pane),
        eq("window_id", window),
        eq("pane_pid", panePid),
        commandMatches,
      ].reduce((left, right) => `#{&&:${left},${right}}`);
      // The command is checked again inside the server. A respawn between listing and reap
      // must not turn ownership of the old follower into permission to kill replacement work.
      const result = await tmux([
        "if-shell",
        "-F",
        "-t",
        pane,
        guard,
        `kill-pane -t ${pane}`,
        "display-message -p pi-job-identity-mismatch",
      ]);
      if (result.includes("pi-job-identity-mismatch"))
        throw new Error("Unpublished viewer pane identity changed");
    }
  }

  attachCommand(launch?: JobLaunch): string {
    return launch?.outputPath ? `tail -F ${shellQuote(launch.outputPath)}` : "tail -F output.log";
  }
}
