import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { processStartToken } from "./tmux.ts";
import { TmuxTerminal } from "../terminal/tmux.ts";
import type { TerminalBackend, PaneMutationCondition } from "../terminal/types.ts";
const exec = promisify(execFile);
import type { PaneIdentity } from "./types.ts";
export type PaneObservation = {
  identity: PaneIdentity;
  dead: boolean;
  exitCode?: number;
  cwd: string;
  owner?: string;
  piPid?: number;
};
export class PaneGoneError extends Error {}
export class PaneAbsentError extends PaneGoneError {
  readonly scope: "socket" | "server" | "pane";
  constructor(scope: PaneAbsentError["scope"], message: string) {
    super(message);
    this.scope = scope;
  }
}
export function validatePaneIdentity(v: any): PaneIdentity {
  if (
    !v ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).some(
      (k) =>
        ![
          "socket",
          "sessionId",
          "windowId",
          "serverPid",
          "serverToken",
          "paneId",
          "panePid",
          "paneToken",
          "created",
          "controlToken",
          "job",
        ].includes(k),
    )
  )
    throw new Error("Invalid tmux identity fields");
  if (!/^\$[0-9]+$/.test(v.sessionId) || !/^@[0-9]+$/.test(v.windowId))
    throw new Error("Invalid tmux session/window identity");
  for (const k of ["serverPid", "panePid"])
    if (!Number.isSafeInteger(v[k]) || v[k] < 1) throw new Error("Invalid tmux process identity");
  if (
    typeof v.socket !== "string" ||
    !isAbsolute(v.socket) ||
    v.socket.includes("\0") ||
    Buffer.byteLength(v.socket) > 4096 ||
    !/^%[0-9]+$/.test(v.paneId)
  )
    throw new Error("Invalid tmux socket/pane identity");
  for (const k of ["serverToken", "created"])
    if (typeof v[k] !== "string" || v[k].length > 256 || (k === "serverToken" && !v[k]))
      throw new Error("Invalid tmux identity token");
  if (
    v.paneToken !== undefined &&
    (typeof v.paneToken !== "string" || !v.paneToken || v.paneToken.length > 256)
  )
    throw new Error("Invalid pane process token");
  if (
    v.job !== undefined &&
    (!v.job ||
      typeof v.job !== "object" ||
      Object.keys(v.job).some((k) => !["pid", "token"].includes(k)) ||
      !Number.isSafeInteger(v.job.pid) ||
      v.job.pid < 2 ||
      typeof v.job.token !== "string" ||
      !v.job.token ||
      v.job.token.length > 256)
  )
    throw new Error("Invalid adopted foreground job");
  if (v.controlToken !== undefined && !/^[a-f0-9]{32}$/.test(v.controlToken))
    throw new Error("Invalid pane management token");
  return { ...v, ...(v.job ? { job: { pid: v.job.pid, token: v.job.token } } : {}) };
}
function isLegacyPaneGone(message: string): boolean {
  return /can't find pane|no server running|no sessions|error connecting .*No such file/i.test(
    message,
  );
}
function isMissingPane(message: string, paneId: string | undefined): boolean {
  return paneId !== undefined && message.trim() === `can't find pane: ${paneId}`;
}
function isNoServerAtSocket(message: string, socket?: string): boolean {
  return socket !== undefined && message.trim() === `no server running on ${socket}`;
}
function isMissingSocket(message: string, socket?: string): boolean {
  return (
    socket !== undefined &&
    message.trim() === `error connecting to ${socket} (No such file or directory)`
  );
}
function terminal(tmux: string): TerminalBackend {
  return new TmuxTerminal(tmux, {
    maxBuffer: 256 * 1024,
    clearTmuxEnvironment: "explicitServer",
    trimOutput: false,
    commandError(error, socket, target) {
      const e = error as any;
      const stderr = String(e.stderr || e.message);
      const message = stderr.slice(0, 800);
      if (isMissingPane(stderr, target)) return new PaneAbsentError("pane", message);
      if (isNoServerAtSocket(stderr, socket)) return new PaneAbsentError("server", message);
      if (isMissingSocket(stderr, socket)) return new PaneAbsentError("socket", message);
      if (isLegacyPaneGone(message)) return new PaneGoneError(message);
      return new Error(`Could not inspect tmux: ${message}`);
    },
  });
}
export async function inspectPane(
  tmux: string,
  paneId: string,
  socket?: string,
): Promise<PaneObservation> {
  if (!/^%[0-9]+$/.test(paneId))
    throw new Error("pane_id must be an exact %number, not a tmux command or target expression");
  const supplied = socket ?? (await terminal(tmux).discoverServer()).trim();
  if (!isAbsolute(supplied) || supplied.includes("\0") || Buffer.byteLength(supplied) > 4096)
    throw new Error("Invalid tmux_socket");
  let canonical: string;
  try {
    canonical = await realpath(supplied);
  } catch (error) {
    if ((error as any).code === "ENOENT")
      throw new PaneAbsentError("socket", "Saved tmux socket no longer exists");
    throw error;
  }
  let info;
  try {
    info = await lstat(canonical);
  } catch (error) {
    if ((error as any).code === "ENOENT")
      throw new PaneAbsentError("socket", "Saved tmux socket no longer exists");
    throw error;
  }
  if (!info.isSocket() || info.uid !== process.getuid?.())
    throw new Error("tmux_socket must be a same-user Unix socket");
  const observed = await terminal(tmux).inspectPaneDetails(canonical, paneId, [
    "@pi_managed_job_token",
    "@pi_managed_job_owner",
    "@paseo_pi_agent_pid",
  ]);
  if (!observed) throw new PaneAbsentError("pane", "Tmux pane no longer exists");
  const serverPid = observed.serverProcessId;
  const dead = observed.exited!;
  const reportedPanePid = observed.processId;
  const panePid =
    dead && (!Number.isSafeInteger(reportedPanePid) || reportedPanePid < 1)
      ? serverPid
      : reportedPanePid;
  if (
    !Number.isSafeInteger(serverPid) ||
    serverPid < 1 ||
    !Number.isSafeInteger(panePid) ||
    panePid < 1
  )
    throw new Error("Invalid tmux process IDs");
  if (
    process.platform === "linux" &&
    (await lstat(`/proc/${serverPid}`)).uid !== process.getuid?.()
  )
    throw new Error("Tmux server belongs to another user");
  const identity: PaneIdentity = {
    socket: canonical,
    sessionId: observed.containerPath[0]!,
    windowId: observed.containerPath[1]!,
    serverPid,
    serverToken: await processStartToken(serverPid),
    paneId,
    panePid,
    created: observed.created,
    ...(observed.tags["@pi_managed_job_token"]
      ? { controlToken: observed.tags["@pi_managed_job_token"] }
      : {}),
    ...(dead ? {} : { paneToken: await processStartToken(panePid) }),
  };
  return {
    identity: validatePaneIdentity(identity),
    dead,
    cwd: observed.cwd,
    owner: observed.tags["@pi_managed_job_owner"] || undefined,
    piPid: /^[0-9]+$/.test(observed.tags["@paseo_pi_agent_pid"])
      ? Number(observed.tags["@paseo_pi_agent_pid"])
      : undefined,
    ...(dead && /^[0-9]+$/.test(observed.exitStatus)
      ? { exitCode: Number(observed.exitStatus) }
      : {}),
  };
}
export function requireSamePane(expected: PaneIdentity, actual: PaneObservation): void {
  validatePaneIdentity(expected);
  const got = actual.identity;
  // Session membership may change when the intact foreground window is promoted.
  // Require the same server-global window.
  if (
    expected.windowId !== got.windowId ||
    ["socket", "serverPid", "serverToken", "paneId", "created"].some(
      (k) => (expected as any)[k] !== (got as any)[k],
    ) ||
    (!actual.dead && expected.panePid !== got.panePid) ||
    (!actual.dead && expected.paneToken !== undefined && expected.paneToken !== got.paneToken) ||
    (expected.controlToken !== undefined && expected.controlToken !== got.controlToken)
  ) {
    throw new PaneGoneError(
      "Saved tmux server/pane identity changed. Refusing to target replacement work.",
    );
  }
}
export async function capturePane(tmux: string, identity: PaneIdentity): Promise<string> {
  const before = await inspectPane(tmux, identity.paneId, identity.socket);
  requireSamePane(identity, before);
  await requireSameJob(identity);
  const output = await terminal(tmux).capture(identity.socket, identity.paneId, 2000, true);
  requireSamePane(identity, await inspectPane(tmux, identity.paneId, identity.socket));
  // A capture taken while another job reached the foreground is discarded.
  await requireSameJob(identity);
  return output;
}
function expectedPane(id: PaneIdentity): PaneMutationCondition {
  return {
    serverProcessId: id.serverPid,
    processId: id.panePid,
    ...(id.sessionId && !id.windowId ? { rootContainerId: id.sessionId } : {}),
    ...(id.windowId ? { containerId: id.windowId } : {}),
    tags: { "@pi_managed_job_token": id.controlToken ?? "" },
  };
}
async function guardedPaneMutation(
  tmux: string,
  id: PaneIdentity,
  operation: (terminal: TerminalBackend, expected: PaneMutationCondition) => Promise<boolean>,
): Promise<void> {
  if (!(await operation(terminal(tmux), expectedPane(id))))
    throw new PaneGoneError("Pane management identity changed. Command was not sent");
}
export async function claimPane(
  tmux: string,
  pane: PaneObservation,
  controlToken: string,
): Promise<PaneIdentity> {
  if (!/^[a-f0-9]{32}$/.test(controlToken)) throw new Error("Invalid pane claim token");
  const owner = `${process.pid}:${createHash("sha256")
    .update(await processStartToken(process.pid))
    .digest("hex")}`;
  await guardedPaneMutation(tmux, pane.identity, (terminal, expected) =>
    terminal.setPaneTags(
      pane.identity.socket,
      pane.identity.paneId,
      { "@pi_managed_job_owner": owner, "@pi_managed_job_token": controlToken },
      expected,
    ),
  );
  const claimed = { ...pane.identity, controlToken };
  requireSamePane(claimed, await inspectPane(tmux, claimed.paneId, claimed.socket));
  return claimed;
}
async function requireGonePaneOnSameServer(tmux: string, id: PaneIdentity): Promise<void> {
  const identities = await terminal(tmux).listPaneIdentities(id.socket);
  if (identities.some(({ serverProcessId }) => serverProcessId !== id.serverPid))
    throw new Error("Saved tmux server identity changed");
  if ((await processStartToken(id.serverPid)) !== id.serverToken)
    throw new Error("Saved tmux server identity changed");
  if (identities.some(({ paneId }) => paneId === id.paneId))
    throw new Error("Saved pane remains present on its tmux server");
}
export async function reapPane(tmux: string, id: PaneIdentity): Promise<void> {
  if (!id.controlToken) throw new Error("Pane has no management claim");
  let pane: PaneObservation;
  try {
    pane = await inspectPane(tmux, id.paneId, id.socket);
  } catch (error) {
    if (!(error instanceof PaneAbsentError)) throw error;
    if (error.scope === "socket" || error.scope === "server") return;
    await requireGonePaneOnSameServer(tmux, id);
    return;
  }
  requireSamePane(id, pane);
  if (!pane.dead) throw new Error("Pane is still running. Cancel it before reap");
  await guardedPaneMutation(tmux, id, (terminal, expected) =>
    terminal.closePane(id.socket, id.paneId, { observation: expected }),
  );
}
/**
 * Give up the management claim on a pane whose adopted foreground job ended, without touching the
 * pane or its shell. A replaced or missing pane needs nothing.
 */
export async function releasePane(tmux: string, id: PaneIdentity): Promise<void> {
  if (!id.controlToken) return;
  let pane: PaneObservation;
  try {
    pane = await inspectPane(tmux, id.paneId, id.socket);
    requireSamePane(id, pane);
  } catch (error) {
    if (error instanceof PaneGoneError) return;
    throw error;
  }
  await guardedPaneMutation(tmux, id, (terminal, expected) =>
    terminal.setPaneTags(
      id.socket,
      id.paneId,
      { "@pi_managed_job_owner": null, "@pi_managed_job_token": null },
      expected,
    ),
  );
}
export async function cancelPane(tmux: string, id: PaneIdentity): Promise<void> {
  if (!id.controlToken) throw new Error("Pane has no management claim");
  let pane = await inspectPane(tmux, id.paneId, id.socket);
  requireSamePane(id, pane);
  if (pane.dead) return;
  await guardedPaneMutation(tmux, id, (terminal, expected) =>
    terminal.setPresentation(
      id.socket,
      { kind: "pane", id: id.paneId, setting: "retainOnExit", exitText: "" },
      true,
      expected,
    ),
  );
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    pane = await inspectPane(tmux, id.paneId, id.socket);
    requireSamePane(id, pane);
    if (pane.dead) return;
    if (!id.paneToken || (await processStartToken(id.panePid)) !== id.paneToken)
      throw new Error("Pane process identity changed");
    // Signal the terminal's foreground group as well as its root shell, without
    // destroying the PTY/pane or touching any sibling pane.
    const { stdout } = await exec("ps", ["-o", "tpgid=", "-p", String(id.panePid)], {
      timeout: 5000,
      maxBuffer: 4096,
    });
    const group = Number(stdout.trim());
    requireSamePane(id, await inspectPane(tmux, id.paneId, id.socket));
    if (group > 1 && Number.isSafeInteger(group)) {
      try {
        process.kill(-group, signal);
      } catch {}
    }
    try {
      process.kill(id.panePid, signal);
    } catch (error) {
      if ((error as any).code !== "ESRCH") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, signal === "SIGTERM" ? 500 : 100));
  }
  pane = await inspectPane(tmux, id.paneId, id.socket);
  requireSamePane(id, pane);
  if (!pane.dead) throw new Error("Pane did not stop. Retained for inspection");
}
export async function signalPane(
  tmux: string,
  id: PaneIdentity,
  signal: "SIGINT" | "SIGTERM",
): Promise<void> {
  const pane = await inspectPane(tmux, id.paneId, id.socket);
  requireSamePane(id, pane);
  if (pane.dead) throw new Error("Pane has already finished");
  if (signal === "SIGINT")
    await guardedPaneMutation(tmux, id, (terminal, expected) =>
      terminal.sendKey(id.socket, id.paneId, "interrupt", expected),
    );
  else {
    if (!id.paneToken || (await processStartToken(id.panePid)) !== id.paneToken)
      throw new Error("Pane root process identity changed");
    process.kill(id.panePid, "SIGTERM");
  }
}
// Control and bidirectional formatting characters could disguise what an approval shows.
const DISPLAY_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
function displayText(value: string, maximum = 1024): string {
  return value.replace(DISPLAY_CONTROLS, " ").replace(/\s+/g, " ").trim().slice(0, maximum);
}
async function procStat(pid: number): Promise<string[]> {
  const { readFile } = await import("node:fs/promises");
  const text = await readFile(`/proc/${pid}/stat`, "utf8");
  return text
    .slice(text.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
}
/** What an adoption approval shows about a process: its command line and directory. */
export async function describeProcess(pid: number): Promise<{ commandLine: string; cwd: string }> {
  const { readFile, readlink } = await import("node:fs/promises");
  let commandLine = "";
  try {
    commandLine = (await readFile(`/proc/${pid}/cmdline`))
      .toString("utf8")
      .split("\0")
      .filter(Boolean)
      .join(" ");
  } catch {
    try {
      const { stdout } = await exec("ps", ["-o", "args=", "-p", String(pid)], {
        timeout: 5000,
        maxBuffer: 64 * 1024,
      });
      commandLine = stdout.trim();
    } catch {}
  }
  let cwd = "";
  try {
    cwd = await readlink(`/proc/${pid}/cwd`);
  } catch {}
  return { commandLine: displayText(commandLine), cwd: displayText(cwd, 4096) };
}
/**
 * The job in the foreground of a pane's terminal: its process group leader and start token, or
 * undefined when nothing identifiable runs there.
 */
export async function foregroundJob(
  panePid: number,
): Promise<{ pid: number; token: string } | undefined> {
  try {
    const group = Number((await procStat(panePid))[5]);
    if (!Number.isSafeInteger(group) || group < 2) return undefined;
    return { pid: group, token: await processStartToken(group) };
  } catch {
    return undefined;
  }
}
/** Every process of a foreground job, leader first. */
export async function foregroundMembers(job: {
  pid: number;
}): Promise<Array<{ pid: number; command: string; commandLine: string }>> {
  const { readdir, readFile } = await import("node:fs/promises");
  const members: Array<{ pid: number; command: string; commandLine: string }> = [];
  for (const name of await readdir("/proc").catch(() => [] as string[])) {
    if (!/^[0-9]+$/.test(name)) continue;
    const pid = Number(name);
    try {
      if (Number((await procStat(pid))[2]) !== job.pid) continue;
      const command = displayText((await readFile(`/proc/${pid}/comm`, "utf8")).trim(), 64);
      members.push({ pid, command, commandLine: (await describeProcess(pid)).commandLine });
    } catch {}
  }
  return members.sort((a, b) => Number(b.pid === job.pid) - Number(a.pid === job.pid));
}
/** Raised when an adopted pane's foreground job has ended or left the foreground. */
export class JobEndedError extends PaneGoneError {}
/**
 * Supervised adoption binds a pane to the job in its foreground. Once that job ends or another
 * takes the foreground, the adoption ends with it.
 */
export async function requireSameJob(id: PaneIdentity): Promise<void> {
  if (!id.job) return;
  const current = await foregroundJob(id.panePid);
  if (!current || current.pid !== id.job.pid || current.token !== id.job.token) throw jobEnded();
}
export function jobEnded(): JobEndedError {
  return new JobEndedError(
    "The adopted foreground job ended or left the foreground. The adoption ended with it " +
      "(exit status unavailable)",
  );
}
/** Signal only the adopted foreground job's process group. */
export async function signalJob(
  tmux: string,
  id: PaneIdentity,
  signal: NodeJS.Signals,
): Promise<void> {
  if (!id.job) throw new Error("Pane adoption is not bound to a foreground job");
  requireSamePane(id, await inspectPane(tmux, id.paneId, id.socket));
  await requireSameJob(id);
  process.kill(-id.job.pid, signal);
}
/** Stop the adopted foreground job, leaving the pane and its shell running. */
export async function cancelJob(tmux: string, id: PaneIdentity): Promise<void> {
  if (!id.job) throw new Error("Pane adoption is not bound to a foreground job");
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    try {
      await signalJob(tmux, id, signal);
    } catch (error) {
      // A job (or pane) that is already gone is cancelled.
      if (error instanceof PaneGoneError || (error as any)?.code === "ESRCH") return;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, signal === "SIGTERM" ? 500 : 100));
  }
  try {
    requireSamePane(id, await inspectPane(tmux, id.paneId, id.socket));
    await requireSameJob(id);
  } catch (error) {
    if (error instanceof PaneGoneError) return;
    throw error;
  }
  throw new Error("The adopted foreground job did not stop");
}
/**
 * What a pane adoption approval shows: the pane's foreground job (every process of it), its
 * title and its directory.
 */
export async function describePane(
  tmux: string,
  pane: PaneObservation,
  job: { pid: number },
): Promise<{ command: string; commandLine: string; title: string; cwd: string }> {
  const { paneId, socket } = pane.identity;
  const field = async (name: "title" | "command") =>
    displayText(await terminal(tmux).paneText(socket, paneId, name), 512);
  const title = await field("title");
  const members = await foregroundMembers(job);
  return {
    command: members[0]?.command || (await field("command")),
    commandLine: members
      .map((member) => member.commandLine || member.command)
      .join(" | ")
      .slice(0, 4096),
    title,
    cwd: displayText(pane.cwd, 4096),
  };
}
