import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import type { JobPlacement, TmuxJobPlacement } from "../shared/background-job.ts";
import { hcRoute, type HcWorkerPlacement } from "../shared/tui-worker-protocol.ts";
import { hcLaunchEnvironment, reachHc, resolveHcEndpoint } from "../terminal/hc-endpoint.ts";
import type { HcTerminal } from "../terminal/hc.ts";
import { HerdrPlacement, type HerdrViewerRef, type HerdrWorkspaceRef } from "../terminal/herdr.ts";
import { TmuxTerminal } from "../terminal/tmux.ts";
import { requireAtomicMutations, type TerminalBackend } from "../terminal/types.ts";
import { resolveExecutable } from "./manager.ts";
import type { JobStore } from "./store.ts";
import type { TerminalPresentation } from "../terminal/presentation.ts";
import type { JobLaunch, TmuxViewer } from "./types.ts";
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

function follower(id: string, jobDir: string): string {
  const unit = `pi-job-${id}.service`;
  return [
    `tail -n +1 -F ${shellQuote(`${jobDir}/output.log`)} & follower=$!`,
    `while systemctl --user show -p ActiveState --value ${unit} | ` +
      "grep -Eq '^(active|activating)$'; do sleep 1; done",
    `kill "$follower" 2>/dev/null || true`,
    `status=$(systemctl --user show -p ExecMainStatus --value ${unit})`,
    `printf '\\nJob ended with exit status %s. Closing viewer shortly.\\n' "$status"`,
    "sleep 3",
  ].join("; ");
}

type HerdrViewer = {
  host: HcTerminal;
  socketPath: string;
  hc: string;
  socketInode: string;
  caller: HerdrWorkspaceRef | HerdrViewerRef;
};

/**
 * Resolve everything before the unit starts, so an unreachable hc starts no job. Inside an hc
 * worker the viewer goes next to the worker's Herdr pane, or in its own tab once the user closed
 * that pane.
 */
async function herdrViewer(worker?: HcWorkerPlacement): Promise<HerdrViewer> {
  const selectedSocket = worker?.socketPath ?? (await resolveHcEndpoint());
  const host = await reachHc(selectedSocket);
  const socketPath = await realpath(selectedSocket);
  const hc = await resolveExecutable("hc");
  const herdrSocket = await realpath(worker?.herdr.socketPath ?? process.env.HERDR_SOCKET_PATH!);
  const socketInode = (await stat(herdrSocket, { bigint: true })).ino.toString();
  const caller = await new HerdrPlacement(hc)
    .locatePane(herdrSocket, worker?.herdr.paneId ?? process.env.HERDR_PANE_ID!)
    .catch((error) => {
      if (!worker || error.code !== "pane_not_found") throw error;
      const { workspaceId } = worker.herdr;
      return { backend: "herdr" as const, socketPath: herdrSocket, workspaceId };
    });
  return { host, socketPath, hc, socketInode, caller };
}

/** The hc terminal and its Herdr pane both end with the follower. Nothing needs reaping. */
async function openHerdrViewer(
  id: string,
  jobDir: string,
  viewer: HerdrViewer,
): Promise<TerminalPresentation> {
  const address = await viewer.host.run({
    argv: ["/bin/sh", "-c", follower(id, jobDir)],
    cwd: jobDir,
    env: hcLaunchEnvironment(),
    labels: { "pi.job": id },
    removeOnExit: true,
  });
  const herdr = new HerdrPlacement(viewer.hc);
  const staged = await herdr.createViewerTab(viewer.caller, {
    address,
    cwd: jobDir,
    env: { HC_SOCKET: viewer.socketPath },
  });
  const ref =
    "paneId" in viewer.caller
      ? await herdr.moveViewerToSplit(staged, { ...viewer.caller, direction: "down" })
      : staged;
  return {
    backend: "hc",
    socketPath: viewer.socketPath,
    address,
    herdr: { ...ref, socketInode: viewer.socketInode },
  };
}
type CommandResult = { stdout: string; stderr: string; code: number };
type CommandRunner = (file: string, args: string[], options?: object) => Promise<CommandResult>;

function commandFailure(error: unknown): CommandResult {
  const failure = error as Error & { stdout?: string; stderr?: string; code?: number };
  return {
    stdout: failure.stdout ?? "",
    stderr: failure.stderr ?? failure.message,
    code: typeof failure.code === "number" ? failure.code : 1,
  };
}
const defaultRunner: CommandRunner = async (file, args, options) => {
  try {
    const result = await exec(file, args, { ...options, encoding: "utf8" });
    return { stdout: result.stdout, stderr: result.stderr, code: 0 };
  } catch (error) {
    return commandFailure(error);
  }
};
async function terminalResult<T>(operation: Promise<T>) {
  try {
    return { stdout: "", stderr: "", code: 0, value: await operation };
  } catch (error) {
    return { ...commandFailure(error), value: undefined };
  }
}

/** Runs the existing runner in a transient user unit. Its tmux or hc terminal only views output. */
export class SystemdBackend implements JobProcessBackend {
  constructor(
    private readonly store: JobStore,
    private readonly tmuxPath: string,
    private readonly nodePath: string,
    private readonly runnerPath: string,
    private readonly run: CommandRunner = defaultRunner,
    private readonly readCpu: (group: string) => Promise<string> = (group) =>
      readFile(`/sys/fs/cgroup${group}/cpu.stat`, "utf8"),
    private readonly terminal: TerminalBackend = new TmuxTerminal(tmuxPath, { maxBuffer: null }),
  ) {}

  private async systemctl(args: string[]): Promise<CommandResult> {
    return await this.run("systemctl", ["--user", ...args], { timeout: 5000 });
  }

  private async openViewer(
    id: string,
    jobDir: string,
    placement?: TmuxJobPlacement,
  ): Promise<Extract<TerminalPresentation, { backend: "tmux" }>> {
    const socket = placement?.socketPath ?? this.store.socketPath;
    const target = placement?.paneId;
    if (socket === this.store.socketPath) await this.store.initializeRuntime();
    const viewerServer =
      socket === this.store.socketPath
        ? { address: socket, configurationPath: this.store.tmuxConfigPath }
        : socket;
    const newRoot =
      !target &&
      (await terminalResult(this.terminal.hasRootContainer(viewerServer, "pi-jobs"))).code !== 0;
    const startedServer = await terminalResult(
      this.terminal.startServer(viewerServer, socket === this.store.socketPath),
    );
    if (startedServer.code !== 0)
      throw new Error(`Could not start systemd viewer tmux server: ${startedServer.stderr}`);
    const server = await terminalResult(this.terminal.serverProcess(viewerServer));
    if (server.code !== 0 || !/^\d+$/.test(server.value!))
      throw new Error(`Could not identify systemd viewer tmux server: ${server.stderr}`);
    const serverPid = Number(server.value);
    const serverToken = await processStartToken(serverPid);
    const socketPath = await realpath(socket);
    const ownerToken = await processStartToken(process.pid);
    const nonce = randomBytes(32).toString("hex");
    const intentPath = `${jobDir}/launch-intent.json`;
    const command =
      `PASEO_BACKGROUND_JOB_LAUNCH=${Buffer.from(intentPath).toString("base64url")}.${nonce} ` +
      `sh -c ${shellQuote(follower(id, jobDir))}`;
    await writeFile(
      intentPath,
      JSON.stringify({
        schemaVersion: 1,
        nonce,
        command,
        jobId: id,
        socketPath,
        serverEpoch: `${serverPid}:${serverToken.split(":").at(-1)}`,
        ownerPid: process.pid,
        ownerToken: `${process.pid}:${ownerToken.split(":").at(-1)}`,
      }),
      { mode: 0o600, flag: "wx" },
    );
    const launch = { cwd: jobDir, command, observeProcess: false };
    let result = await terminalResult(
      target
        ? this.terminal.createPane(viewerServer, target, { ...launch, detached: true })
        : this.terminal.createContainer(viewerServer, "pi-jobs", { ...launch, newRoot }),
    );
    if (result.code !== 0 && target) {
      const targetSession = await terminalResult(
        this.terminal.paneRootContainer(viewerServer, target),
      );
      if (targetSession.code === 0 && targetSession.value) {
        // The caller's window had no room. Name the new window after the job, not "sh".
        result = await terminalResult(
          this.terminal.createContainer(viewerServer, targetSession.value, {
            ...launch,
            name: `job-${id.slice(4, 12)}`,
          }),
        );
      }
    }
    if (result.code !== 0) throw new Error(`Could not open systemd job viewer: ${result.stderr}`);
    const pane = result.value!.paneId;
    if (!/^%[0-9]+$/.test(pane)) throw new Error("tmux returned no systemd viewer pane identity");
    return { backend: "tmux", socketPath, serverPid, serverStartToken: serverToken, paneId: pane };
  }

  async launch(
    id: string,
    cwd: string,
    jobDir: string,
    shell: string,
    options?: { placement?: JobPlacement; infrastructure?: boolean; name?: string },
  ): Promise<JobLaunch> {
    if (process.platform !== "linux") throw new Error("Systemd background jobs require Linux");
    const hcPlacement = options?.placement?.backend === "hc" ? options.placement : undefined;
    let placement = options?.placement?.backend === "hc" ? undefined : options?.placement;
    const route = hcPlacement
      ? { worker: hcPlacement }
      : placement || options?.infrastructure
        ? undefined
        : await hcRoute();
    const herdr = route && (await herdrViewer(route.worker));
    if (!options?.infrastructure && !herdr) {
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
    let presentation: TerminalPresentation;
    try {
      if (herdr) presentation = await openHerdrViewer(id, jobDir, herdr);
      else if (!placement || placement.socketPath === this.store.socketPath)
        presentation = await this.store.withRuntimeLock(async () => {
          try {
            return await this.openViewer(id, jobDir, placement);
          } finally {
            await terminalResult(
              this.terminal.setPresentation(
                this.store.socketPath,
                { kind: "server", setting: "exitWhenEmpty" },
                true,
              ),
            );
          }
        });
      else presentation = await this.openViewer(id, jobDir, placement);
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
    const viewer: TmuxViewer =
      presentation.backend === "tmux"
        ? {
            viewerSocketPath: placement?.socketPath ?? this.store.socketPath,
            paneId: presentation.paneId,
          }
        : {};
    return {
      schemaVersion: 1,
      ...(invocationId ? { invocationId } : {}),
      ...viewer,
      presentation,
      unit: `${unit}.service`,
      outputPath: `${jobDir}/output.log`,
      launchedAt: new Date().toISOString(),
    };
  }

  async paneState(_id: string, launch: JobLaunch): Promise<PaneState> {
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
    if (!launch.invocationId) return undefined;
    const query = () =>
      this.systemctl(["show", launch.unit, "--property=InvocationID,ActiveState,ControlGroup"]);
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
    try {
      return await readFile(launch.outputPath, "utf8");
    } catch {
      return "";
    }
  }

  async signal(_id: string, launch: JobLaunch, signal: NodeJS.Signals): Promise<void> {
    const result = await this.systemctl(["kill", "--signal", signal, launch.unit]);
    if (result.code !== 0) throw new Error(result.stderr);
  }

  async requestKill(_id: string, launch: JobLaunch): Promise<void> {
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
    const result = await this.systemctl(["stop", launch.unit]);
    if (result.code !== 0 && !/not loaded|not found/i.test(result.stderr))
      throw new Error(result.stderr);
  }

  async reap(_id: string, launch: JobLaunch): Promise<void> {
    await this.systemctl(["reset-failed", launch.unit]);
    if (launch.paneId)
      await terminalResult(this.terminal.closePane(launch.viewerSocketPath, launch.paneId));
  }

  async reapUnpublished(id: string): Promise<void> {
    requireAtomicMutations(this.terminal);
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
    const listing = await terminalResult(this.terminal.listPanes(socket));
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
    const panes = listing.value!.map((observation) => {
      const {
        serverProcessId: server,
        paneId: pane,
        containerId: window,
        processId: panePid,
        command: rendered,
      } = observation;
      if (
        rendered === undefined ||
        server !== pid ||
        !/^%[0-9]+$/.test(pane) ||
        !/^@[0-9]+$/.test(window) ||
        !/^(?:[1-9][0-9]*)?$/.test(panePid)
      )
        throw new Error("Cannot verify unpublished viewer pane identity");
      const command = this.terminal.commandText(observation, `${marker}${intent.nonce} sh -c `);
      return { observation, command };
    });
    for (const { observation, command } of panes) {
      if (command !== intent.command) continue;
      await sameServer();
      const result = await terminalResult(
        this.terminal.closePane(socket, observation.paneId, {
          identity: observation,
        }),
      );
      if (result.code !== 0) throw new Error("Cannot verify unpublished viewer pane");
      if (!result.value) throw new Error("Unpublished viewer pane identity changed");
    }
  }

  attachCommand(launch?: JobLaunch): string {
    return launch?.outputPath ? `tail -F ${shellQuote(launch.outputPath)}` : "tail -F output.log";
  }
}
