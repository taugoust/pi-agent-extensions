import { execFile } from "node:child_process";
import { step as executionStep } from "./execution-machine.mjs";
import {
  lstat,
  realpath,
  rm,
  readFile,
  writeFile,
  rename,
  readdir,
  unlink,
  rmdir,
} from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { validateRuntimePath } from "./runtime-path.ts";
import {
  processStartTokenAsync as readProcessStartToken,
  type ProcessIdentityOptions,
} from "../shared/process-identity.mjs";
import type { JobPlacement } from "../shared/background-job.ts";
import { promisify } from "node:util";
import type { JobLaunch } from "./types.ts";
import type { JobStore } from "./store.ts";

const execFileAsync = promisify(execFile);
const TMUX_TIMEOUT_MS = 5_000;
const MAX_CLIENT_OUTPUT = 256 * 1024;
const SESSION = "pi-jobs";

function quote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function stripTmuxExitFooter(output: string): string {
  // Legacy panes may already contain tmux's default footer. Job metadata owns
  // the exit status; this terminal decoration is not command output.
  return output.replace(/(?:\r?\n)*Pane is dead \(status -?\d+, [^\r\n]*\)\r?\n*$/, "");
}

export type PaneState = {
  exists: boolean;
  dead?: boolean;
  panePid?: number;
  panePidAvailable?: boolean;
};

export interface JobProcessBackend {
  launch(
    id: string,
    cwd: string,
    jobDir: string,
    shell: string,
    options?: { placement?: JobPlacement; infrastructure?: boolean; name?: string },
  ): Promise<JobLaunch>;
  paneState(id: string, launch: JobLaunch): Promise<PaneState>;
  capture(id: string, launch: JobLaunch): Promise<string>;
  signal(id: string, launch: JobLaunch, signal: NodeJS.Signals): Promise<void>;
  kill(id: string, launch: JobLaunch): Promise<void>;
  /** Ask the runner to kill its command, leaving escalation to the caller. */
  requestKill?(id: string, launch: JobLaunch): Promise<void>;
  reap?(id: string, launch: JobLaunch): Promise<void>;
  /** Close the dead pane of a launch that never wrote launch.json. */
  reapUnlaunched?(id: string, jobDir: string): Promise<void>;
  attachCommand(launch?: JobLaunch): string;
}

// A process that exits while /proc/<pid>/stat is read fails with ENOENT or ESRCH.
function procEntryGone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return process.platform === "linux" && (code === "ENOENT" || code === "ESRCH");
}

export async function processStartToken(
  pid: number,
  options?: ProcessIdentityOptions,
): Promise<string> {
  return readProcessStartToken(pid, options);
}

async function placementAt(
  tmux: string,
  socketPath: string,
  paneId: string,
): Promise<JobPlacement> {
  if (!socketPath.startsWith("/") || socketPath.includes("\0") || !/^%[0-9]+$/.test(paneId))
    throw new Error("Invalid trusted tmux placement");
  socketPath = await realpath(socketPath);
  const info = await lstat(socketPath);
  if (!info.isSocket() || info.uid !== process.getuid?.())
    throw new Error("Tmux placement requires a same-user socket");
  const { stdout } = await execFileAsync(
    tmux,
    [
      "-S",
      socketPath,
      "display-message",
      "-p",
      "-t",
      paneId,
      "#{session_id}|#{window_id}|#{pane_id}|#{pane_pid}|#{pane_dead}",
    ],
    { timeout: TMUX_TIMEOUT_MS, maxBuffer: 4096 },
  );
  const [sessionId, windowId, actualPane, pid, dead] = stdout.trim().split("|");
  if (
    !/^\$[0-9]+$/.test(sessionId ?? "") ||
    !/^@[0-9]+$/.test(windowId ?? "") ||
    actualPane !== paneId ||
    dead !== "0" ||
    !Number.isSafeInteger(Number(pid)) ||
    Number(pid) < 1
  )
    throw new Error("Caller tmux pane is missing or no longer running");
  return {
    socketPath,
    sessionId,
    windowId,
    paneId,
    panePid: Number(pid),
    paneStartToken: await processStartToken(Number(pid)),
  };
}

export async function resolveLocalPlacement(tmux: string): Promise<JobPlacement> {
  const socket = process.env.TMUX?.replace(/,[0-9]+,[0-9]+$/, "");
  const pane = process.env.TMUX_PANE;
  if (!socket || !pane)
    throw new Error(
      "background_job start requires Pi to run inside tmux (TMUX and TMUX_PANE). No private " +
        "visible-job fallback is permitted",
    );
  return await placementAt(tmux, socket, pane);
}

export async function validatePlacement(tmux: string, expected: JobPlacement): Promise<void> {
  const actual = await placementAt(tmux, expected.socketPath, expected.paneId);
  if (
    Object.keys(actual).some(
      (key) => actual[key as keyof JobPlacement] !== expected[key as keyof JobPlacement],
    )
  )
    throw new Error(
      "Trusted caller tmux placement is stale. Refusing to launch in replacement work",
    );
}

function helperAvailable(helper: readonly string[]): boolean {
  try {
    validateRuntimePath(helper[0]!, "python3", constants.X_OK);
    for (const path of helper.slice(1)) validateRuntimePath(path, "terminal helper");
    return true;
  } catch {
    return false;
  }
}

/** Picks the pane started for this launch from `list-panes -a` output (#680). */
export function launchIdentityForNonce(listing: string, nonce: string): string | undefined {
  const matches = listing
    .split("\n")
    .filter((line) => line.includes(`.${nonce} `) || line.endsWith(`.${nonce}`))
    .map((line) => line.split("|").slice(0, 3).join("|"));
  return matches.length === 1 ? matches[0] : undefined;
}

export class TmuxBackend implements JobProcessBackend {
  constructor(
    private readonly store: JobStore,
    private readonly tmuxPath: string,
    private readonly nodePath: string,
    private readonly runnerPath: string,
    // Prefix that releases the pane terminal before exec'ing the runner (see #254).
    private readonly terminalHelper?: readonly string[],
  ) {}

  /** The pane command. Without a usable helper the job runs without a controlling terminal. */
  private runnerCommand(jobDir: string, shell: string): string {
    const runner =
      `${quote(this.nodePath)} ${quote(this.runnerPath)} ${quote(jobDir)} ` +
      `${quote(shell)} 1048576`;
    const helper = this.terminalHelper;
    if (!helper?.length || !helperAvailable(helper)) return runner;
    return `${helper.map(quote).join(" ")} ${runner}`;
  }

  private async run(
    args: string[],
    allowFailure = false,
    socket = this.store.socketPath,
  ): Promise<{ stdout: string; stderr: string; code: number }> {
    try {
      const result = await execFileAsync(
        this.tmuxPath,
        [
          "-S",
          socket,
          ...(socket === this.store.socketPath ? ["-f", this.store.tmuxConfigPath] : []),
          ...args,
        ],
        {
          timeout: TMUX_TIMEOUT_MS,
          maxBuffer: MAX_CLIENT_OUTPUT,
          env: { ...process.env, TMUX: undefined, TMUX_PANE: undefined } as NodeJS.ProcessEnv,
        },
      );
      return { stdout: result.stdout, stderr: result.stderr, code: 0 };
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & {
        stdout?: string;
        stderr?: string;
        code?: number | string;
        killed?: boolean;
      };
      if (allowFailure && typeof failure.code === "number") {
        return { stdout: failure.stdout ?? "", stderr: failure.stderr ?? "", code: failure.code };
      }
      const detail = (failure.stderr || failure.message || String(error)).trim().slice(0, 1000);
      throw new Error(`tmux command failed: ${detail}`);
    }
  }

  private async sessionExists(): Promise<boolean> {
    const result = await this.run(
      ["display-message", "-p", "-t", SESSION, "#{@pi_background_server}"],
      true,
    );
    if (result.code === 0) {
      if (result.stdout.trim() !== "v1")
        throw new Error("Refusing a tmux server not owned by background-job");
      return true;
    }
    const anyServer = await this.run(["list-sessions", "-F", "#{session_name}"], true);
    if (anyServer.code === 0)
      throw new Error("Refusing an unexpected live tmux server at the background-job socket");
    return false;
  }

  private async removeStaleSocket(
    assertOwned: () => Promise<void> = async () => {},
  ): Promise<void> {
    try {
      const info = await lstat(this.store.socketPath);
      if (!info.isSocket()) throw new Error("background-job tmux socket path is not a Unix socket");
      if (info.uid !== process.getuid?.())
        throw new Error("background-job tmux socket has the wrong owner");
      await assertOwned();
      await rm(this.store.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  async launch(
    id: string,
    cwd: string,
    jobDir: string,
    shell: string,
    options?: { placement?: JobPlacement; infrastructure?: boolean; name?: string },
  ): Promise<JobLaunch> {
    if (process.platform !== "linux")
      throw new Error("Background job launch is supported only on Linux");
    // Fail before creating a pane: otherwise a missing interpreter/script can
    // exit before finishLaunch reads /proc, obscuring the actionable error.
    validateRuntimePath(this.nodePath, "Node executable", constants.X_OK);
    validateRuntimePath(this.runnerPath, "background-job runner");
    if (!options?.infrastructure) {
      const placement = options?.placement ?? (await resolveLocalPlacement(this.tmuxPath));
      await validatePlacement(this.tmuxPath, placement);
      const runnerCommand = this.runnerCommand(jobDir, shell);
      const intentPath = `${jobDir}/launch-intent.json`;
      const nonce = randomBytes(32).toString("hex");
      const ownerStart = (await processStartToken(process.pid)).replace("linux-proc:", "");
      const serverIdentity = await this.run(
        ["display-message", "-p", "-t", placement.paneId, "#{pid}"],
        false,
        placement.socketPath,
      );
      const serverPid = Number(serverIdentity.stdout.trim());
      const serverStart = (await processStartToken(serverPid)).replace("linux-proc:", "");
      const command =
        `PASEO_BACKGROUND_JOB_LAUNCH=${Buffer.from(intentPath).toString("base64url")}.${nonce} ` +
        `${runnerCommand}`;
      // Publish presentation evidence before tmux can expose the new pane.
      // This never grants control authority; that still uses the launch token.
      const intent = {
        schemaVersion: 1,
        nonce,
        command,
        jobId: id,
        socketPath: placement.socketPath,
        serverEpoch: `${serverPid}:${serverStart}`,
        ownerPid: process.pid,
        ownerToken: `${process.pid}:${ownerStart}`,
      };
      await writeFile(intentPath, JSON.stringify(intent), { mode: 0o600, flag: "wx" });
      const ownershipToken = randomBytes(16).toString("hex");
      const split = [
        "split-window",
        "-d",
        "-P",
        "-F",
        "#{window_id}|#{pane_id}|#{pane_pid}",
        "-t",
        placement.paneId,
        "-c",
        cwd,
        command,
      ]
        .map(quote)
        .join(" ");
      const guard = [
        `#{==:#{pane_pid},${placement.panePid}}`,
        `#{==:#{pane_dead},0}`,
        `#{==:#{window_id},${placement.windowId}}`,
        `#{==:#{session_id},${placement.sessionId}}`,
      ].reduce((left, right) => `#{&&:${left},${right}}`);
      let result;
      try {
        result = await this.run(
          [
            "if-shell",
            "-F",
            "-t",
            placement.paneId,
            guard,
            split,
            "display-message -p pi-job-placement-mismatch",
          ],
          false,
          placement.socketPath,
        );
      } catch (error) {
        const message = String(error);
        if (!/no space for new pane|pane too small/i.test(message)) throw error;
        // The failed split is definitive (tmux rejected it); recover geometry
        // only in the caller's existing window, then retry exactly once.
        const current = await this.run(
          [
            "display-message",
            "-p",
            "-t",
            placement.paneId,
            "#{pane_pid}|#{window_id}|#{session_id}|#{pane_dead}",
          ],
          true,
          placement.socketPath,
        );
        if (
          current.code !== 0 ||
          current.stdout.trim() !==
            `${placement.panePid}|${placement.windowId}|${placement.sessionId}|0`
        )
          throw error;
        await this.run(
          ["select-layout", "-t", placement.windowId, "tiled"],
          false,
          placement.socketPath,
        );
        result = await this.run(
          [
            "if-shell",
            "-F",
            "-t",
            placement.paneId,
            guard,
            split,
            "display-message -p pi-job-placement-mismatch",
          ],
          false,
          placement.socketPath,
        );
      }
      if (result.stdout.includes("pi-job-placement-mismatch"))
        throw new Error("Caller tmux placement changed before launch");
      // tmux sometimes prints nothing for the split inside if-shell (#680). The command carries
      // a unique nonce, so the pane, if tmux made one, can still be found.
      if (!result.stdout.trim()) {
        result = {
          ...result,
          stdout: await this.paneByLaunchNonce(nonce, placement.socketPath),
        };
      }
      try {
        return await this.finishLaunch(
          id,
          result.stdout,
          placement.socketPath,
          placement,
          ownershipToken,
          options?.name,
          intentPath,
          intent,
        );
      } catch (error) {
        await this.cleanupFailedLaunch(id, result.stdout, placement.socketPath, ownershipToken);
        throw error;
      }
    }
    return await this.store.withRuntimeLock(async (assertOwned) => {
      await this.store.initializeRuntime();
      await assertOwned();
      let exists = await this.sessionExists();
      if (!exists) await this.removeStaleSocket(assertOwned);
      const format = "#{window_id}|#{pane_id}|#{pane_pid}";
      const command = this.runnerCommand(jobDir, shell);
      const ownershipToken = randomBytes(16).toString("hex");
      const args = exists
        ? [
            "new-window",
            "-d",
            "-P",
            "-F",
            format,
            "-t",
            `${SESSION}:`,
            "-n",
            id,
            "-c",
            cwd,
            command,
          ]
        : ["new-session", "-d", "-P", "-F", format, "-s", SESSION, "-n", id, "-c", cwd, command];
      let result;
      await assertOwned();
      try {
        result = await this.run(args);
      } catch (error) {
        if (!exists && (await this.sessionExists())) {
          exists = true;
          await assertOwned();
          result = await this.run([
            "new-window",
            "-d",
            "-P",
            "-F",
            format,
            "-t",
            `${SESSION}:`,
            "-n",
            id,
            "-c",
            cwd,
            command,
          ]);
        } else throw error;
      }
      try {
        return await this.finishLaunch(
          id,
          result.stdout,
          this.store.socketPath,
          undefined,
          ownershipToken,
          options?.name,
        );
      } catch (error) {
        await this.cleanupFailedLaunch(id, result.stdout, this.store.socketPath, ownershipToken);
        throw error;
      }
    });
  }

  private async cleanupFailedLaunch(
    id: string,
    output: string,
    socketPath: string,
    ownershipToken: string,
  ): Promise<void> {
    const [windowId, paneId, pidRaw] = output.trim().split("|");
    const pid = Number(pidRaw);
    if (
      !/^@[0-9]+$/.test(windowId ?? "") ||
      !/^%[0-9]+$/.test(paneId ?? "") ||
      !Number.isSafeInteger(pid) ||
      pid < 1
    )
      return;
    // tmux 3.8 empties pane_pid once the pane is dead. A dead pane runs nothing, so its job
    // id, token and window are enough to know it is the pane this launch created.
    const runnerPane = `#{||:#{==:#{pane_pid},${pid}},#{&&:#{pane_dead},#{==:#{pane_pid},}}}`;
    const guard = [
      `#{==:#{@pi_background_job_id},${id}}`,
      `#{==:#{@pi_background_job_token},${ownershipToken}}`,
      runnerPane,
      `#{==:#{window_id},${windowId}}`,
    ].reduce((left, right) => `#{&&:${left},${right}}`);
    await this.run(
      [
        "if-shell",
        "-F",
        "-t",
        paneId,
        guard,
        `kill-pane -t ${paneId}`,
        "display-message -p pi-job-launch-identity-mismatch",
      ],
      true,
      socketPath,
    ).catch(() => undefined);
  }

  /** The `window|pane|pid` identity of the pane whose start command carries the nonce. */
  private async paneByLaunchNonce(nonce: string, socketPath: string): Promise<string> {
    for (let attempt = 0; attempt < 10; attempt++) {
      const listed = await this.run(
        ["list-panes", "-a", "-F", "#{window_id}|#{pane_id}|#{pane_pid}|#{pane_start_command}"],
        true,
        socketPath,
      );
      const identity = launchIdentityForNonce(listed.stdout, nonce);
      if (identity) return identity;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(
      "tmux returned no launch reply and no job pane started. Nothing is running. " +
        "Start the job again",
    );
  }

  private async finishLaunch(
    id: string,
    output: string,
    socketPath: string,
    placement: JobPlacement | undefined,
    ownershipToken: string,
    name?: string,
    intentPath?: string,
    intent?: Record<string, unknown>,
  ): Promise<JobLaunch> {
    const [windowId, paneId, pidRaw] = output.trim().split("|");
    const panePid = Number(pidRaw);
    if (!windowId || !paneId || !Number.isSafeInteger(panePid) || panePid < 1) {
      throw new Error(
        `tmux returned malformed launch identity: ${JSON.stringify(output.slice(0, 500))}`,
      );
    }
    // The runner waits for launch-ready: set pane-local retention and ownership
    // before opening that gate. Never alter the caller's window options.
    await this.run(
      [
        "set-option",
        "-p",
        "-t",
        paneId,
        "@pi_background_job_id",
        id,
        ";",
        "set-option",
        "-p",
        "-t",
        paneId,
        "@pi_background_job_token",
        ownershipToken,
        ";",
        "set-option",
        "-p",
        "-t",
        paneId,
        "remain-on-exit",
        "on",
        ";",
        "set-option",
        "-p",
        "-t",
        paneId,
        "remain-on-exit-format",
        "",
      ],
      false,
      socketPath,
    );
    // Human-readable title is pane-local and is applied only to this newly
    // created pane, while the runner is still blocked behind launch-ready.
    if (name !== undefined)
      await this.run(
        ["set-option", "-p", "-t", paneId, "@pi_background_job_name", name],
        false,
        socketPath,
      );
    const identity = await this.run(
      ["display-message", "-p", "-t", paneId, "#{pid}|#{session_id}|#{window_id}"],
      false,
      socketPath,
    );
    const [serverRaw, sessionId, actualWindow] = identity.stdout.trim().split("|");
    if (
      !/^\$[0-9]+$/.test(sessionId ?? "") ||
      actualWindow !== windowId ||
      (placement && (windowId !== placement.windowId || sessionId !== placement.sessionId))
    )
      throw new Error("Tmux launch placement changed");
    const serverPid = Number(serverRaw);
    const serverStartToken = await processStartToken(serverPid);
    const readyPath = this.store.path(id, "runner-ready");
    const deadline = Date.now() + 30_000;
    let readiness: any = { status: "empty" };
    const decideReady = (event: any) => {
      const transition = executionStep(readiness, event);
      if (transition.rejected) throw new Error(transition.rejected);
      readiness = transition.state;
      if (transition.effect === "runner-ready-error") throw new Error(readiness.startError);
      return transition.effect;
    };
    let action = decideReady({ type: "start-ready-begin", panePid });
    while (action !== "probe-runner-identity") {
      if (action === "runner-ready-clock")
        action = decideReady({ type: "start-ready-clock", expired: Date.now() >= deadline });
      else if (action === "read-runner-ready") {
        let ready;
        try {
          ready = JSON.parse(await readFile(readyPath, "utf8"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        action = decideReady({ type: "start-ready-read", ready });
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20));
        action = decideReady({ type: "start-ready-slept" });
      }
    }
    // Runner remains behind launch-ready until this controller validates its identity.
    const paneStartToken = await processStartToken(panePid);
    decideReady({ type: "start-ready-identity", token: paneStartToken });
    await this.run(
      ["set-option", "-p", "-t", paneId, "@pi_background_job_start_token", paneStartToken],
      false,
      socketPath,
    );
    // Readers must see either the live-launcher record or the committed pane,
    // never a truncated JSON record during the startup handoff.
    if (intentPath && intent) {
      const temporary = `${intentPath}.${ownershipToken}.tmp`;
      await writeFile(temporary, JSON.stringify({ ...intent, paneId, panePid, paneStartToken }), {
        mode: 0o600,
        flag: "wx",
      });
      await rename(temporary, intentPath);
    }
    // Repeated splits must not shrink the caller to an unsplittable sliver.
    // Layout failure does not invalidate an otherwise successfully owned job.
    if (placement)
      await this.run(["select-layout", "-t", windowId, "tiled"], true, socketPath).catch(
        () => undefined,
      );
    return {
      schemaVersion: 1,
      socketPath,
      sessionId,
      serverPid,
      serverStartToken,
      ownershipToken,
      windowId,
      paneId,
      panePid,
      paneStartToken,
      launchedAt: new Date().toISOString(),
    };
  }

  private async identityToken(pid: number): Promise<string> {
    return processStartToken(pid);
  }

  private async identityGone(pid: number, expectedToken: string): Promise<boolean> {
    if (!/^(?:linux-proc:[0-9]+|ps-lstart:.+)$/.test(expectedToken))
      throw new Error("Saved process identity changed or is invalid. Refusing reap.");
    try {
      return (await this.identityToken(pid)) !== expectedToken;
    } catch (error) {
      if (procEntryGone(error)) return true;
      throw error;
    }
  }

  /** Whether the tmux server that started this job still runs, has exited, or was replaced. */
  private async savedServerState(launch: JobLaunch): Promise<"same" | "gone" | "replaced"> {
    if (!launch.serverPid) return "same";
    let current: string;
    try {
      current = await this.identityToken(launch.serverPid);
    } catch (error) {
      return procEntryGone(error) ? "gone" : "replaced";
    }
    return current === launch.serverStartToken ? "same" : "replaced";
  }

  private async inspect(id: string, launch: JobLaunch, exitRecheck = false): Promise<PaneState> {
    const socket = launch.socketPath ?? this.store.socketPath;
    const savedServer = await this.savedServerState(launch);
    // A dead tmux server took the job's pane with it, so the job is lost (#323).
    if (savedServer === "gone") return { exists: false };
    if (savedServer === "replaced")
      throw new Error("Saved tmux server identity changed. Refusing replacement work");
    const result = await this.run(
      [
        "display-message",
        "-p",
        "-t",
        launch.paneId,
        "#{@pi_background_job_id}|#{pane_dead}|#{pane_pid}|#{@pi_background_job_token}|#{session_" +
          "id}|#{window_id}|#{pid}|#{@pi_background_job_start_token}",
      ],
      true,
      socket,
    );
    if (result.code !== 0) {
      if (exitRecheck && !/can't find pane:/.test(result.stderr))
        throw new Error("Cannot verify missing tmux pane after exit recheck");
      return { exists: false };
    }
    const fields = result.stdout.trim().split("|");
    const [tag, deadRaw, pidRaw, token, session, window, server, startToken] = fields;
    // Some tmux versions answer a missing pane with success and only the
    // server fields filled. Confirm the pane is really absent from the server
    // before the ownership check, which would otherwise refuse forever.
    if (!tag && !deadRaw && !pidRaw && !token && !startToken) {
      const panes = await this.run(["list-panes", "-a", "-F", "#{pane_id}"], true, socket);
      if (panes.code !== 0) throw new Error("Cannot verify missing tmux pane");
      if (!panes.stdout.split("\n").includes(launch.paneId)) return { exists: false };
    }
    // A foreground group is promoted with move-window. Its server-global window
    // and pane identities remain unchanged; sessionId is launch history only.
    if (
      launch.ownershipToken &&
      (token !== launch.ownershipToken ||
        startToken !== launch.paneStartToken ||
        !/^\$[0-9]+$/.test(session ?? "") ||
        window !== launch.windowId ||
        Number(server) !== launch.serverPid)
    )
      throw new Error("Saved tmux pane ownership/placement changed. Refusing replacement work");
    if (!tag && !deadRaw && !pidRaw) return { exists: false };
    if (tag !== id)
      throw new Error(
        `Refusing unowned tmux pane for ${id}: ${JSON.stringify(result.stdout.slice(0, 500))}`,
      );
    const deadPanePidUnavailable = deadRaw === "1" && pidRaw === "";
    if (
      fields.length !== 8 ||
      (deadRaw !== "0" && deadRaw !== "1") ||
      (!deadPanePidUnavailable && !/^[1-9][0-9]*$/.test(pidRaw ?? ""))
    )
      throw new Error("tmux returned malformed pane state");
    if (deadPanePidUnavailable) {
      if (!(await this.identityGone(launch.panePid, launch.paneStartToken)))
        throw new Error("Saved tmux pane process is not confirmed gone");
      return { exists: true, dead: true, panePid: launch.panePid, panePidAvailable: false };
    }
    const panePid = Number(pidRaw);
    if (!Number.isSafeInteger(panePid))
      throw new Error("Saved tmux pane start identity changed. Refusing replacement work");
    if (panePid !== launch.panePid) {
      // A dead pane runs nothing. With every ownership token matched above and
      // the saved process gone, a different PID cannot be replacement work.
      const ownedDeadPane =
        deadRaw === "1" &&
        launch.ownershipToken !== undefined &&
        (await this.identityGone(launch.panePid, launch.paneStartToken));
      if (!ownedDeadPane)
        throw new Error("Saved tmux pane start identity changed. Refusing replacement work");
      return { exists: true, dead: true, panePid };
    }
    if (deadRaw === "0") {
      if (exitRecheck)
        throw new Error(
          "Saved tmux pane start identity unavailable after exit recheck. Refusing replacement " +
            "work",
        );
      let current: string;
      try {
        current = await this.identityToken(panePid);
      } catch (error) {
        // A live tmux snapshot can precede runner exit and /proc removal.
        // Reobserve once, authenticating the server and every pane option again.
        // Only a dead/missing pane proves this race; never trust stale live data.
        if (!procEntryGone(error)) throw error;
        return this.inspect(id, launch, true);
      }
      if (current !== launch.paneStartToken)
        throw new Error("Saved tmux pane start identity changed. Refusing replacement work");
    }
    return { exists: true, dead: deadRaw === "1", panePid };
  }

  async paneState(id: string, launch: JobLaunch): Promise<PaneState> {
    return this.inspect(id, launch);
  }

  async capture(id: string, launch: JobLaunch): Promise<string> {
    const state = await this.inspect(id, launch);
    if (!state.exists) return "";
    const result = await this.run(
      ["capture-pane", "-p", "-J", "-S", "-2000", "-t", launch.paneId],
      false,
      launch.socketPath ?? this.store.socketPath,
    );
    return state.dead ? stripTmuxExitFooter(result.stdout) : result.stdout;
  }

  async signal(id: string, launch: JobLaunch, signal: NodeJS.Signals): Promise<void> {
    const state = await this.paneState(id, launch);
    if (!state.exists || state.dead) throw new Error(`Background job ${id} is not running`);
    process.kill(launch.panePid, signal);
  }

  /** Ask the runner to kill its command (SIGUSR2) without escalating against the runner. */
  async requestKill(id: string, launch: JobLaunch): Promise<void> {
    const state = await this.inspect(id, launch);
    if (!state.exists || state.dead || state.panePid !== launch.panePid) return;
    try {
      process.kill(launch.panePid, "SIGUSR2");
    } catch {}
  }

  async kill(id: string, launch: JobLaunch): Promise<void> {
    const state = await this.inspect(id, launch);
    if (!state.exists) return;
    if (!state.dead && state.panePid === launch.panePid) {
      try {
        process.kill(launch.panePid, "SIGUSR2");
      } catch {}
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const current = await this.inspect(id, launch);
        if (!current.exists || current.dead) break;
      }
      const current = await this.inspect(id, launch);
      if (current.exists && !current.dead) {
        let token: string | undefined;
        try {
          token = await this.identityToken(launch.panePid);
        } catch (error) {
          // The runner exited after the last live snapshot, so nothing is left to kill.
          if (!procEntryGone(error)) throw error;
        }
        if (token !== undefined) {
          if (token !== launch.paneStartToken)
            throw new Error("Pane process changed during cancellation");
          try {
            process.kill(launch.panePid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      }
    }
    // Cancellation terminates execution but deliberately retains the dead pane.
  }

  /** Remove this private server only when its saved identity still matches and it has no panes. */
  async cleanupPrivateRuntime(
    launch: JobLaunch,
    assertOwned: () => Promise<void> = async () => {},
  ): Promise<boolean> {
    if (
      launch.socketPath !== this.store.socketPath ||
      !launch.serverPid ||
      !launch.serverStartToken
    )
      return false;
    let currentToken: string | undefined;
    try {
      currentToken = await this.identityToken(launch.serverPid);
    } catch (error) {
      if (!procEntryGone(error)) throw error;
    }
    if (currentToken && currentToken !== launch.serverStartToken) return false;
    if (currentToken === launch.serverStartToken) {
      const identity = await this.run(["display-message", "-p", "#{pid}"], true);
      if (identity.code !== 0 || Number(identity.stdout.trim()) !== launch.serverPid) return false;
      const marker = await this.run(["show-option", "-gv", "@pi_background_server"], true);
      if (marker.code !== 0 || marker.stdout.trim() !== "v1") return false;
      const panes = await this.run(["list-panes", "-a", "-F", "#{pane_id}"], true);
      if (panes.code !== 0 || panes.stdout.trim()) return false;
      if ((await this.identityToken(launch.serverPid)) !== launch.serverStartToken) return false;
      await assertOwned();
      await this.run(["kill-server"]);
      let stopped = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        try {
          const token = await this.identityToken(launch.serverPid);
          if (token !== launch.serverStartToken) return false;
        } catch (error) {
          if (!procEntryGone(error)) throw error;
          stopped = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (!stopped) throw new Error("Private tmux server remained after cleanup");
      const after = await this.run(["display-message", "-p", "#{pid}"], true);
      if (after.code === 0) return false;
    } else {
      const server = await this.run(["display-message", "-p", "#{pid}"], true);
      if (server.code === 0) return false;
    }
    await this.removeStaleSocket(assertOwned);
    try {
      const socket = await lstat(this.store.socketPath);
      if (socket.isSocket()) return false;
      throw new Error("Private tmux socket path changed during cleanup");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let directory;
    try {
      directory = await lstat(this.store.runtimeRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.uid !== process.getuid?.()
    )
      return false;
    const names = await readdir(this.store.runtimeRoot);
    if (names.some((name) => name !== "tmux.conf")) return false;
    if (names.includes("tmux.conf")) {
      const config = await lstat(this.store.tmuxConfigPath);
      if (!config.isFile() || config.isSymbolicLink() || config.uid !== process.getuid?.())
        return false;
      await assertOwned();
      await unlink(this.store.tmuxConfigPath);
    }
    await assertOwned();
    await rmdir(this.store.runtimeRoot);
    return true;
  }

  async reap(id: string, launch: JobLaunch): Promise<void> {
    if (!launch.serverPid || !launch.serverStartToken)
      throw new Error("Saved tmux server identity is unavailable. Refusing reap.");
    if (await this.identityGone(launch.serverPid, launch.serverStartToken)) {
      if (!launch.paneStartToken)
        throw new Error("Saved tmux pane identity is unavailable. Refusing reap.");
      if (await this.identityGone(launch.panePid, launch.paneStartToken)) return;
      throw new Error(
        "Saved tmux server is gone, but the job process is still present.\nRefusing reap.",
      );
    }
    let state = await this.inspect(id, launch);
    // result.json is published immediately before runner exit. Allow that short
    // handoff to settle without turning reap into implicit cancellation.
    for (let attempt = 0; state.exists && !state.dead && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      state = await this.inspect(id, launch);
    }
    if (!state.exists) return;
    if (!state.dead) throw new Error(`Background job ${id} pane is still running. Cancel it first`);
    if (!launch.ownershipToken)
      throw new Error("Legacy pane lacks a reap ownership token. Refusing automatic cleanup");
    // Check pane-local ownership inside tmux immediately before mutation.
    const checks = [
      `#{==:#{@pi_background_job_token},${launch.ownershipToken}}`,
      `#{==:#{@pi_background_job_id},${id}}`,
      `#{==:#{@pi_background_job_start_token},${launch.paneStartToken}}`,
      `#{==:#{pid},${launch.serverPid}}`,
      `#{==:#{window_id},${launch.windowId}}`,
      state.panePidAvailable === false
        ? "#{==:#{pane_pid},}"
        : `#{==:#{pane_pid},${state.panePid ?? launch.panePid}}`,
      "#{pane_dead}",
    ];
    const guard = checks.reduce((left, right) => `#{&&:${left},${right}}`);
    const result = await this.run(
      [
        "if-shell",
        "-F",
        "-t",
        launch.paneId,
        guard,
        `kill-pane -t ${launch.paneId}`,
        "display-message -p pi-job-identity-mismatch",
      ],
      false,
      launch.socketPath ?? this.store.socketPath,
    );
    if (result.stdout.includes("pi-job-identity-mismatch"))
      throw new Error("Pane ownership changed. Reap refused");
  }

  /**
   * A starter that crashed or failed after its launch leaves no launch.json, so only the pane's
   * job id tag finds it (#394). A dead pane runs nothing, and the id is set only by our launch.
   */
  async reapUnlaunched(id: string, jobDir: string): Promise<void> {
    const socket = await this.unlaunchedServer(jobDir);
    if (!socket) return;
    let panes = await this.panesOfJob(id, socket);
    for (let attempt = 0; panes.some((pane) => !pane.dead) && attempt < 20; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      panes = await this.panesOfJob(id, socket);
    }
    if (panes.some((pane) => !pane.dead))
      throw new Error(`Background job ${id} pane is still running. Cancel it first`);
    const guard = `#{&&:#{==:#{@pi_background_job_id},${id}},#{pane_dead}}`;
    for (const pane of panes) {
      const result = await this.run(
        [
          "if-shell",
          "-F",
          "-t",
          pane.paneId,
          guard,
          `kill-pane -t ${pane.paneId}`,
          "display-message -p pi-job-identity-mismatch",
        ],
        true,
        socket,
      );
      if (result.stdout.includes("pi-job-identity-mismatch"))
        throw new Error("Pane ownership changed. Reap refused");
    }
  }

  /**
   * The socket of the server an unlaunched job used, if that server still runs. A caller-pane
   * launch records its server in launch-intent.json before the split. Infrastructure jobs use
   * the private server.
   */
  private async unlaunchedServer(jobDir: string): Promise<string | undefined> {
    let intent: { socketPath?: unknown; serverEpoch?: unknown };
    try {
      intent = JSON.parse(await readFile(`${jobDir}/launch-intent.json`, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return this.store.socketPath;
      // A torn intent means the starter died before the split. There is no pane.
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
    const socket = intent.socketPath;
    const epoch = /^([0-9]+):([0-9]+)$/.exec(String(intent.serverEpoch));
    if (typeof socket !== "string" || !socket.startsWith("/") || !epoch) return undefined;
    const server = await this.run(["list-sessions", "-F", "#{pid}"], true, socket);
    const serverPid = server.stdout.split("\n")[0];
    if (server.code !== 0 || serverPid !== epoch[1]) return undefined;
    // A server that replaced the saved one never ran this job.
    if (await this.identityGone(Number(serverPid), `linux-proc:${epoch[2]}`)) return undefined;
    return socket;
  }

  private async panesOfJob(
    id: string,
    socket: string,
  ): Promise<{ paneId: string; dead: boolean }[]> {
    const result = await this.run(
      ["list-panes", "-a", "-F", "#{pane_id}|#{pane_dead}|#{@pi_background_job_id}"],
      true,
      socket,
    );
    if (result.code !== 0) return [];
    return result.stdout
      .split("\n")
      .map((line) => line.split("|"))
      .filter(([, , tag]) => tag === id)
      .map(([paneId, dead]) => ({ paneId: paneId!, dead: dead === "1" }));
  }

  attachCommand(launch?: JobLaunch): string {
    return (
      `tmux -S ${quote(launch?.socketPath ?? this.store.socketPath)} attach-session -t ` +
      `${quote(launch?.sessionId ?? SESSION)}`
    );
  }
}
