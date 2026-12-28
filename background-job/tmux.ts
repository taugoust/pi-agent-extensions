import { realpath, lstat } from "node:fs/promises";
import {
  processStartTokenAsync as readProcessStartToken,
  type ProcessIdentityOptions,
} from "../shared/process-identity.mjs";
import type { JobPlacement } from "../shared/background-job.ts";
import { TmuxTerminal } from "../terminal/tmux.ts";
import type { JobLaunch } from "./types.ts";

export type PaneState = {
  exists: boolean | undefined;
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
  progress?(
    id: string,
    launch: JobLaunch,
  ): Promise<{ identity: string; cpuUsec: number } | undefined>;
  capture(id: string, launch: JobLaunch): Promise<string>;
  signal(id: string, launch: JobLaunch, signal: NodeJS.Signals): Promise<void>;
  kill(id: string, launch: JobLaunch): Promise<void>;
  /** Ask the runner to kill its command, leaving escalation to the caller. */
  requestKill?(id: string, launch: JobLaunch): Promise<void>;
  reap?(id: string, launch: JobLaunch): Promise<void>;
  /** Close an owned viewer created before launch.json was published. */
  reapUnpublished?(id: string): Promise<void>;
  attachCommand(launch?: JobLaunch): string;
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
  const observation = await new TmuxTerminal(tmux).inspectPane(socketPath, paneId);
  const [sessionId, windowId] = observation.containerPath;
  const { paneId: actualPane, processId: pid, exited } = observation;
  if (
    !/^[\$][0-9]+$/.test(sessionId ?? "") ||
    !/^@[0-9]+$/.test(windowId ?? "") ||
    actualPane !== paneId ||
    exited !== false ||
    !Number.isSafeInteger(pid) ||
    pid < 1
  )
    throw new Error("Caller tmux pane is missing or no longer running");
  return {
    socketPath,
    sessionId: sessionId!,
    windowId: windowId!,
    paneId,
    panePid: pid,
    paneStartToken: await processStartToken(pid),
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
