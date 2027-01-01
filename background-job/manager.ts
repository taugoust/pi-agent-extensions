import { createHash, randomBytes, randomUUID } from "node:crypto";
import { processTreeProgress } from "./process-progress.ts";
import { stepProgress, JOB_STALL_MS } from "./progress.ts";
import {
  step as executionStep,
  type Event as ExecutionEvent,
  type State as ExecutionState,
} from "./execution-machine.mjs";
import type { AcceptedExecutionResult } from "./model-result.ts";
import { step as completionStep } from "./completion-removal-machine.mjs";
import type { AdoptionEvent } from "./execution-adoption.mjs";
import { retainWatchedOutput } from "./watch-output.mjs";
import { selectLines } from "./output-hints.ts";
import { StringDecoder } from "node:string_decoder";
import type { AgentSHReadFileOptions, AgentSHTransportAuthentication } from "../sandbox/api.ts";
import { authenticationBinding, supervisorAuthenticationHeaders } from "./supervisor-auth.mjs";
import {
  MAX_READONLY_SNAPSHOT_BYTES,
  privateEvidenceDirectory as privateDirectory,
  type JobOwner,
} from "../shared/readonly-job-ancestry.ts";
import type { JobPlacement } from "../shared/background-job.ts";
import { JOB_REAP_TIMEOUT_MS } from "../shared/job-reap-timeout.ts";
import {
  finishedAdopted,
  initial as cleanupInitial,
  step as cleanupStep,
  requireCleanup,
  type Owner as CleanupOwner,
} from "../shared/worker-job-cleanup-machine.ts";
import { redactCommandLine } from "../shared/redact-command.ts";
import { constants, writeFileSync } from "node:fs";
import { access, lstat, open, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { delimiter, isAbsolute, join, relative } from "node:path";
import { processStartToken, type JobProcessBackend } from "./tmux.ts";
import { inspectCleanupOwner } from "./cleanup-owner.ts";
import { publishAndReadWinner } from "./publication.ts";
import { JobStore } from "./store.ts";
import {
  initialReadLease,
  nextReadLease,
  READ_LEASE_REFUSED,
  readErrorCode,
  readLeaseTtl,
  recordReadLease,
  takeReadLeaseToken,
} from "./supervised-read.mjs";
import {
  inspectPane,
  describePane,
  describeProcess,
  foregroundJob,
  requireSameJob,
  signalJob,
  cancelJob,
  jobEnded,
  JobEndedError,
  capturePane,
  claimPane,
  cancelPane,
  reapPane,
  releasePane,
  signalPane,
  requireSamePane,
  PaneGoneError,
  type PaneObservation,
} from "./external-pane.ts";
import {
  JOB_SCHEMA_VERSION,
  type JobLaunch,
  type JobMetadata,
  type JobRecord,
  type JobResult,
  type OutputSnapshot,
} from "./types.ts";

const MAX_COMMAND_BYTES = 32 * 1024;
const MAX_ENVIRONMENT_BYTES = 1024 * 1024;
export const MAX_OUTPUT_BYTES = 50 * 1024;
export const STREAM_TAIL_BYTES = 16 * 1024;
const MAX_OUTPUT_LINES = 2000;
const MAX_RUNNING = 64;
const MAX_RUNNING_PER_CWD = 32;
const STARTING_GRACE_MS = 30_000;
function adoptionWithin(cwd: string, candidate: string): boolean {
  const rel = relative(cwd, candidate);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

export type StartRequest = {
  command: string;
  cwd: string;
  name?: string;
  sessionId?: string;
  childId?: string;
  infrastructure?: boolean;
  verification?: true;
  placement?: JobPlacement;
  supervised?: SupervisedLaunch;
};

/** One byte range of a log, read through the AgentSH supervisor (supervised-read.mjs). */
export type SupervisedByteRead = {
  path: string;
  realPath: string;
  size: number;
  byteOffset: number;
  nextByteOffset: number;
  eof: boolean;
  device: number;
  inode: number;
  content: Buffer;
  /** The read lease result, when the read asked for or presented one. */
  lease?: {
    status: string;
    token?: string;
    lease_id?: string;
    expires_at?: string;
    ttl_ms?: number;
    reason?: string;
    code?: string;
    refused_code?: string;
    limit?: string;
  };
};

/** Reads a log through the supervisor in process, so its approvals belong to the tool call. */
export type SupervisedLogReader = (
  path: string,
  byteOffset: number,
  maxBytes: number,
  options?: {
    /** AgentSH refuses to return content unless the opened file has this identity. */
    expect?: { device: number; inode: number };
    /** Who reads: merged into the read's actor. */
    actor?: Record<string, unknown>;
    /** Request a read lease ({ttl_ms}) or present one ({token, fallback, ttl_ms}). */
    lease?: AgentSHReadFileOptions["lease"];
  },
) => Promise<SupervisedByteRead>;

/**
 * What an adoption approval names, in AgentSH's request_approval terms. The approval is bound to
 * exactly this subject, including the start token.
 */
export type AdoptionSubject = {
  kind: "pane" | "process";
  /** At most 500 bytes. */
  summary: string;
  subject: Record<string, string>;
};

/**
 * Adoption in a supervised session: an explicit approval of the exact pane or process, and logs
 * read through the supervisor instead of the host.
 */
export type AdoptionGate = {
  /** Resolves to the subject AgentSH approved, which equals the one sent. */
  approve(subject: AdoptionSubject): Promise<Record<string, unknown>>;
  /** The log path as the supervisor sees it. */
  logPath(path: string): string;
  read: SupervisedLogReader;
  /** AgentSH read leases: when supported, an adopted log is leased by its first read. */
  leases?(): { supported: boolean; maxTtlMs?: number } | undefined;
};

/** Read lease state of an adopted log (supervised-read.mjs); kept only in 0600 job state. */
type ReadLeaseState = Record<string, unknown>;

function readLeaseRefused(error: unknown): boolean {
  const code = readErrorCode(error);
  return READ_LEASE_REFUSED.some((refused) => refused === code);
}

const LOG_READ_BYTES = 64 * 1024;

/** Where and how AgentSH runs a supervised job's command. */
export type SupervisedLaunch = {
  socketPath: string;
  sessionId: string;
  authentication: AgentSHTransportAuthentication;
  /** The working directory as the supervisor sees it. */
  cwd: string;
  actor: Record<string, unknown>;
  /** The supervisor delivers SIGINT/SIGTERM to the command without cancelling it. */
  signal?: boolean;
};

function result(
  status: JobResult["status"],
  exitCode: number | null,
  reason?: string,
  signal?: string,
): JobResult {
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    status,
    exitCode,
    finishedAt: new Date().toISOString(),
    ...(reason === undefined ? {} : { reason }),
    ...(signal === undefined ? {} : { signal }),
  };
}

function abortError(): Error {
  const error = new Error("Wait cancelled");
  error.name = "AbortError";
  return error;
}

function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(finish, milliseconds);
    function finish() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(abortError());
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function supervisedRequest(launch: SupervisedLaunch, request: StartRequest) {
  if (!isAbsolute(launch.socketPath))
    throw new Error("AgentSH supervisor socket path must be absolute");
  if (!launch.sessionId || Buffer.byteLength(launch.sessionId, "utf8") > 512)
    throw new Error("AgentSH supervisor session id is invalid");
  if (!launch.cwd || Buffer.byteLength(launch.cwd, "utf8") > 4096)
    throw new Error("AgentSH supervisor cwd is invalid");
  const binding = authenticationBinding(launch.authentication);
  supervisorAuthenticationHeaders({ ...launch, ...binding, authentication: launch.authentication });
  if (binding.socketPath !== launch.socketPath || binding.sessionId !== launch.sessionId)
    throw new Error("Supervisor launch authentication binding changed");
  const requestId = randomUUID();
  return {
    metadata: {
      sessionId: launch.sessionId,
      requestId,
      cwd: launch.cwd,
      ...(launch.signal ? { signal: true as const } : {}),
    },
    request: {
      ...binding,
      authentication: launch.authentication,
      requestId,
      cwd: launch.cwd,
      actor: launch.actor,
      command: request.command,
      signal: launch.signal === true,
    },
  };
}

/** The approval subject for a pane: where it is, what runs in it and its exact identity. */
async function paneSubject(
  tmux: string,
  pane: PaneObservation,
  job: { pid: number; token: string },
): Promise<AdoptionSubject> {
  const id = pane.identity;
  const description = await describePane(tmux, pane, job);
  return {
    kind: "pane",
    summary:
      `Let Pi read tmux pane ${id.paneId} while its foreground job runs, and signal or cancel ` +
      "that job only",
    subject: {
      tmux_socket: id.socket,
      pane_id: id.paneId,
      pane_start: startTicks(id.paneToken),
      pid: String(job.pid),
      start_token: startTicks(job.token),
      command: redactCommandLine(description.command),
      // Every process of the foreground job, leader first, separated by " | ".
      cmdline: redactCommandLine(description.commandLine),
      cwd: description.cwd,
      title: redactCommandLine(description.title),
    },
  };
}

/** A process start token as the decimal start time AgentSH expects in approval subjects. */
function startTicks(token: string | undefined): string {
  const match = /^linux-proc:([0-9]+)$/.exec(token ?? "");
  if (!match) throw new Error("Supervised adoption needs a running Linux process to identify");
  return match[1]!;
}

/**
 * Read a log once through the supervisor and record its identity for later reads. With read
 * leases the read also leases the log for four hours (capped at the server's maximum), so later
 * output reads present the token instead of asking again.
 */
async function openSupervisedLog(
  gate: AdoptionGate,
  path: string,
  pid: number,
  startToken: string,
): Promise<{ observed: NonNullable<JobMetadata["observed"]>; lease?: ReadLeaseState }> {
  const logPath = gate.logPath(path);
  const leases = gate.leases?.();
  const ttl = leases?.supported ? readLeaseTtl(undefined, leases.maxTtlMs) : undefined;
  const first = await gate.read(logPath, 0, 1, ttl ? { lease: { ttl_ms: ttl } } : undefined);
  return {
    observed: {
      pid,
      startToken,
      logPath,
      logDevice: first.device,
      logInode: first.inode,
      supervised: true,
    },
    ...(ttl ? { lease: initialReadLease(first.lease, ttl) } : {}),
  };
}

function sanitizeJobName(name: string): string {
  return name
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function sanitizeOutput(text: string): string {
  return text
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b[P_^][\s\S]*?\x1b\\/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export function boundedTail(
  text: string,
  from: "start" | "end" = "end",
): { text: string; truncated: boolean } {
  const clean = sanitizeOutput(text);
  const lines = clean.split("\n");
  const selected =
    lines.length > MAX_OUTPUT_LINES
      ? from === "start"
        ? lines.slice(0, MAX_OUTPUT_LINES)
        : lines.slice(-MAX_OUTPUT_LINES)
      : lines;
  let value = selected.join("\n");
  let truncated = selected.length !== lines.length;
  let bytes = Buffer.from(value, "utf8");
  if (bytes.length > MAX_OUTPUT_BYTES) {
    bytes =
      from === "start" ? bytes.subarray(0, MAX_OUTPUT_BYTES) : bytes.subarray(-MAX_OUTPUT_BYTES);
    if (from === "start") {
      let start = bytes.length - 1;
      while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start--;
      const first = bytes[start]!;
      const codePointBytes = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc2 ? 2 : 1;
      if (start + codePointBytes > bytes.length) bytes = bytes.subarray(0, start);
    } else {
      while (bytes.length > 0 && (bytes[0]! & 0xc0) === 0x80) bytes = bytes.subarray(1);
    }
    value = bytes.toString("utf8");
    truncated = true;
  }
  return { text: value, truncated };
}

/** Read backwards only as far as the response can use. The size is frozen by the caller. */
async function selectLogTail(
  size: number,
  read: (offset: number, maximum: number) => Promise<Buffer>,
  options: { lines?: number } = {},
): Promise<OutputSnapshot> {
  const chunks: Buffer[] = [];
  const lineLimit = Math.min(options.lines ?? MAX_OUTPUT_LINES, MAX_OUTPUT_LINES);
  let offset = size;
  let bytes = 0;
  let newlines = 0;
  while (offset > 0 && bytes < MAX_OUTPUT_BYTES && newlines < lineLimit) {
    const start = Math.max(0, offset - LOG_READ_BYTES);
    const parts: Buffer[] = [];
    let position = start;
    while (position < offset) {
      const chunk = await read(position, offset - position);
      if (!chunk.length) break;
      parts.push(chunk);
      position += chunk.length;
    }
    if (!parts.length) break;
    const chunk = Buffer.concat(parts);
    chunks.unshift(chunk);
    bytes += chunk.length;
    for (const byte of chunk) if (byte === 10) newlines++;
    offset = start;
  }
  let content = Buffer.concat(chunks);
  if (offset > 0)
    while (content.length && (content[0]! & 0xc0) === 0x80) content = content.subarray(1);
  const selected = selectLines(content.toString("utf8"), options);
  const bounded = boundedTail(selected.text);
  return {
    ...bounded,
    truncated: bounded.truncated || (offset > 0 && newlines < lineLimit),
    source: "log",
    selected: true,
  };
}

/** Select across the retained file without retaining the file or an unbounded line in memory. */
async function selectLogChunks(
  chunks: AsyncIterable<Buffer>,
  options: { lines?: number; from?: "start" | "end"; match?: string } = {},
): Promise<OutputSnapshot> {
  const from = options.from ?? "end";
  const decoder = new StringDecoder("utf8");
  const kept: { text: string; bytes: number; truncated: boolean }[] = [];
  const lineLimit = Math.min(options.lines ?? MAX_OUTPUT_LINES, MAX_OUTPUT_LINES);
  let bytes = 0;
  let matched = 0;
  let line = "";
  let overlap = "";
  let matches = options.match === undefined;
  let lineTruncated = false;
  const part = (text: string) => {
    if (options.match !== undefined) {
      const window = overlap + text;
      matches ||= window.includes(options.match);
      overlap = options.match.length > 1 ? window.slice(1 - options.match.length) : "";
    }
    const points = Array.from(line + text);
    if (points.length > MAX_OUTPUT_BYTES) lineTruncated = true;
    line = (
      from === "start" ? points.slice(0, MAX_OUTPUT_BYTES) : points.slice(-MAX_OUTPUT_BYTES)
    ).join("");
  };
  const endLine = () => {
    if (matches) {
      matched++;
      if (from === "end" || (kept.length < lineLimit && bytes <= MAX_OUTPUT_BYTES)) {
        const entry = { text: line, bytes: Buffer.byteLength(line) + 1, truncated: lineTruncated };
        kept.push(entry);
        bytes += entry.bytes;
        while (
          kept.length > lineLimit ||
          (from === "end" && kept.length > 1 && bytes - kept[0]!.bytes > MAX_OUTPUT_BYTES)
        )
          bytes -= kept.shift()!.bytes;
      }
    }
    line = "";
    overlap = "";
    matches = options.match === undefined;
    lineTruncated = false;
  };
  const accept = (text: string) => {
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index++) {
      part(lines[index]!);
      if (index < lines.length - 1) endLine();
    }
  };
  for await (const chunk of chunks) accept(decoder.write(chunk));
  accept(decoder.end());
  endLine();
  const bounded = boundedTail(kept.map((entry) => entry.text).join("\n"), from);
  return {
    ...bounded,
    truncated:
      bounded.truncated ||
      kept.some((entry) => entry.truncated) ||
      kept.length < Math.min(matched, options.lines ?? matched),
    source: "log",
    selected: true,
    ...(options.match === undefined ? {} : { matched }),
  };
}

export function snapshotEnvironment(environment: NodeJS.ProcessEnv = process.env): Buffer {
  const entries: Buffer[] = [];
  for (const [name, value] of Object.entries(environment).sort(([a], [b]) => a.localeCompare(b))) {
    // Host helpers receive scoped credentials in a private spec, never a guest shell's env.
    if (
      value === undefined ||
      name === "TMUX" ||
      name === "TMUX_PANE" ||
      name === "AGENTSH_DETACHED_CONTROL_TOKEN"
    )
      continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value.includes("\0")) continue;
    entries.push(Buffer.from(`${name}=${value}\0`, "utf8"));
  }
  const bytes = Buffer.concat(entries);
  if (bytes.length > MAX_ENVIRONMENT_BYTES)
    throw new Error("Background job environment exceeds 1 MiB");
  return bytes;
}

/** The node that runs job runners. A Pi on node is one. A worker pane's PATH may have none. */
export async function nodeExecutable(): Promise<string> {
  return process.versions.bun === undefined ? process.execPath : await resolveExecutable("node");
}

export async function resolveExecutable(
  name: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  if (isAbsolute(name)) {
    await access(name, constants.X_OK);
    return await realpath(name);
  }
  for (const directory of (environment.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return await realpath(candidate);
    } catch {}
  }
  throw new Error(`Required executable not found in PATH: ${name}`);
}

/** Above this many owner sessions, a listing may read the job root instead of each owner index. */
const MANY_JOB_OWNERS = 64;

export class BackgroundJobNotFoundError extends Error {
  readonly code = "BACKGROUND_JOB_NOT_FOUND";

  constructor() {
    super("Background job was not found or has already been reaped");
    this.name = "BackgroundJobNotFoundError";
  }
}

export class BackgroundJobManager {
  private readonly paneCaptureAt = new Map<string, number>();
  /** Last authorized size of supervised adopted logs, reused by progress observations. */
  private readonly supervisedLogSize = new Map<string, number>();
  /** Set in supervised sessions: adopted logs are then only read through AgentSH. */
  supervisedLogs?: SupervisedLogReader;
  /** Gives an adopted log's AgentSH read lease back; errors are swallowed. */
  releaseReadLease?: (token: string) => Promise<boolean>;
  constructor(
    readonly store: JobStore,
    readonly backend: JobProcessBackend,
    private readonly progressClock: () => number = Date.now,
    private readonly stallMs = JOB_STALL_MS,
    private readonly treeProgress = processTreeProgress,
  ) {}

  /** Observe native cgroup/descendant CPU. External supervised CPU stays unknown. */
  async observeProgress(record: JobRecord): Promise<boolean> {
    if (record.result) return false;
    const id = record.metadata.id;
    return await this.store.withJobLock(id, async () => {
      let sample;
      if (record.status === "running") {
        try {
          const { observed, pane } = record.metadata;
          if (observed && (observed.supervised || this.supervisedLogs)) {
            // Reuse authorized read evidence. Monitoring must not request a new log approval.
            const size = this.supervisedLogSize.get(id);
            if (size !== undefined)
              sample = {
                identity: `${observed.pid}:${observed.startToken}`,
                outputBytes: size,
                cpuUsec: undefined,
              };
          } else if (observed) {
            const info = await stat(observed.logPath);
            if (info.dev === observed.logDevice && info.ino === observed.logInode) {
              const cpu = await this.treeProgress(observed);
              sample = {
                identity: `${observed.pid}:${observed.startToken}`,
                outputBytes: info.size,
                outputVersion: JSON.stringify([info.ino, info.mtimeMs, cpu?.outputVersion]),
                cpuUsec: cpu?.cpuUsec,
                cpuEpoch: cpu?.identity,
                cpuWaitedTicks: cpu?.waitedTicks,
                cpuSource: "adopted-process-tree" as const,
              };
            }
          } else if (pane) {
            const root = pane.job
              ? { pid: pane.job.pid, startToken: pane.job.token }
              : pane.paneToken
                ? { pid: pane.panePid, startToken: pane.paneToken }
                : undefined;
            const text = await readFile(this.store.path(id, "output.log"));
            const cpu = root ? await this.treeProgress(root) : undefined;
            sample = {
              identity: `${pane.socket}:${pane.paneId}:${root?.startToken}`,
              outputBytes: text.length,
              outputVersion: JSON.stringify([
                createHash("sha256").update(text).digest("hex"),
                cpu?.outputVersion,
              ]),
              cpuUsec: cpu?.cpuUsec,
              cpuEpoch: cpu?.identity,
              cpuWaitedTicks: cpu?.waitedTicks,
              cpuSource: "adopted-process-tree" as const,
            };
          } else if (record.launch) {
            const info = await stat(this.store.path(id, "output.log"));
            const position = JSON.parse(
              await readFile(this.store.path(id, "output-position.json"), "utf8"),
            );
            if (position.inode === info.ino && position.size === info.size) {
              const cgroup = record.metadata.supervised
                ? undefined
                : await this.backend.progress?.(id, record.launch);
              const command = cgroup ? await this.store.readProcess(id) : undefined;
              // The runner's own idle GC is not command progress. Bind the unit, then sample
              // only the recorded command and descendants, never an arbitrary CPU tolerance.
              const cpu = command ? await this.treeProgress(command) : undefined;
              sample = {
                identity: `${record.launch.unit}:${record.launch.invocationId}`,
                outputBytes: position.start + position.size,
                outputVersion: cpu?.outputVersion,
                cpuUsec: cpu?.cpuUsec,
                cpuEpoch: cpu?.identity,
                cpuWaitedTicks: cpu?.waitedTicks,
                cpuSource: "command-process-tree" as const,
                cgroupCpuUsec: cgroup?.cpuUsec,
              };
            }
          }
        } catch {
          // Missing or inconsistent evidence breaks continuity, never proves a stall.
        }
      }
      const prior = await this.store.readProgress(id);
      const next = stepProgress(prior, sample, this.progressClock(), this.stallMs);
      // Sampling never consumes the owner's alert. Only durable enqueue does that.
      await this.store.writeProgress(id, {
        ...next,
        reported: next.notify ? false : next.reported,
      });
      record.stall = next.stall;
      return next.notify;
    });
  }

  async markStallNotified(id: string, since: number): Promise<void> {
    await this.store.withJobLock(id, async () => {
      const state = await this.store.readProgress(id);
      if (state?.stall?.since === since)
        await this.store.writeProgress(id, { ...state, reported: true, notify: false });
    });
  }

  async start(request: StartRequest, signal?: AbortSignal): Promise<JobRecord> {
    if (signal?.aborted) throw abortError();
    if (!request.command || Buffer.byteLength(request.command, "utf8") > MAX_COMMAND_BYTES) {
      throw new Error("Background job command must be between 1 and 32768 UTF-8 bytes");
    }
    if (request.name !== undefined && Buffer.byteLength(request.name, "utf8") > 80) {
      throw new Error("Background job name must be between 1 and 80 UTF-8 bytes");
    }
    const name = request.name === undefined ? undefined : sanitizeJobName(request.name);
    if (request.name !== undefined && (!name || Buffer.byteLength(name, "utf8") > 80)) {
      throw new Error("Background job name must be between 1 and 80 printable UTF-8 bytes");
    }
    const cwd = await realpath(request.cwd);
    const shell = await resolveExecutable("bash");
    const environment = snapshotEnvironment();

    const excluded = await this.reconcileStartCandidates();
    let execution: any = { status: "empty" };
    const decide = (event: any) => {
      const transition = executionStep(execution, event);
      if (transition.rejected) throw new Error(transition.rejected);
      execution = transition.state;
      return transition.effect;
    };
    decide({
      type: "start-begin",
      request: {
        infrastructure: request.infrastructure,
        cwd,
        maxRunning: MAX_RUNNING,
        maxPerCwd: MAX_RUNNING_PER_CWD,
      },
    });
    const publishStartCandidate = async (id: string) => {
      const candidate = execution.startCandidate;
      return this.store.publishResult(
        id,
        result(candidate.status, candidate.exitCode, candidate.reason, candidate.signal),
      );
    };
    const metadata = await this.store.withSessionLock(request.sessionId ?? "", () => {
      decide({ type: "start-session-locked" });
      return this.store.withLock(async (assertOwned) => {
        decide({ type: "start-state-locked" });
        const candidates = (await this.store.readStartReservations()) ?? [];
        for (const id of candidates) {
          if (
            decide({ type: "start-candidate", excluded: excluded.has(id) }) === "scan-reservations"
          )
            continue;
          let existing: JobMetadata;
          try {
            existing = await this.store.readMetadata(id);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              decide({ type: "start-candidate-metadata" });
              continue;
            }
            throw error;
          }
          if (
            decide({ type: "start-candidate-metadata", metadata: existing }) ===
            "read-candidate-result"
          )
            decide({ type: "start-candidate-result", result: await this.store.readResult(id) });
        }
        decide({ type: "start-scan-finished" });
        await assertOwned();
        await this.store.writeStartReservations(execution.reservations);
        if (decide({ type: "start-reservations-written" }) === "start-refused")
          throw new Error(execution.startError);

        const id = `job-${randomBytes(12).toString("hex")}`;
        const supervised = request.supervised && supervisedRequest(request.supervised, request);
        const reserved: JobMetadata = {
          schemaVersion: JOB_SCHEMA_VERSION,
          id,
          ...(name === undefined ? {} : { name }),
          command: request.command,
          cwd,
          shell,
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
          ownerToken: await processStartToken(process.pid),
          ...(request.sessionId ? { sessionId: request.sessionId } : {}),
          ...(request.childId ? { childId: request.childId } : {}),
          ...(request.infrastructure ? { infrastructure: true } : {}),
          ...(request.verification ? { verification: true as const } : {}),
          ...(supervised ? { supervised: supervised.metadata } : {}),
        };
        if (decide({ type: "start-allocated", metadata: reserved }) === "write-new-reservation") {
          await assertOwned();
          await this.store.writeStartReservations(execution.reservations);
          decide({ type: "start-new-reservation-written" });
        }
        try {
          await assertOwned();
          await this.store.create(reserved, request.command, environment, supervised?.request);
          await assertOwned();
          decide({ type: "start-created" });
        } catch (error) {
          try {
            await assertOwned();
          } catch {
            const outcome = decide({
              type: "start-create-failed",
              lockOwned: false,
              directoryExists: await this.store.exists(this.store.jobDir(id)),
            });
            if (outcome === "publish-lock-failure")
              await publishStartCandidate(id).catch(() => false);
            throw error;
          }
          if (decide({ type: "start-create-failed", lockOwned: true }) === "rollback-reservation")
            await this.store.writeStartReservations(execution.reservations);
          throw error;
        }
        return reserved;
      });
    });
    const id = metadata.id;
    const cancelPath = join(this.store.jobDir(id), "cancel-requested");
    let acceptingAbort = true;
    const onAbort = () => {
      if (!acceptingAbort) return;
      try {
        writeFileSync(cancelPath, "start aborted\n", { mode: 0o600, flag: "wx" });
      } catch {}
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const removeStartArtifacts = async () =>
      await Promise.all([
        import("node:fs/promises")
          .then(({ rm }) => rm(this.store.path(id, "environment"), { force: true }))
          .catch(() => undefined),
        import("node:fs/promises")
          .then(({ rm }) => rm(this.store.path(id, "command"), { force: true }))
          .catch(() => undefined),
        import("node:fs/promises")
          .then(({ rm }) => rm(this.store.path(id, "supervised-request.json"), { force: true }))
          .catch(() => undefined),
      ]);
    // A pane launched but not yet in launch.json is only this start's to close.
    try {
      if (
        decide({ type: "start-before-launch", aborted: !!signal?.aborted }) ===
        "abort-before-launch"
      ) {
        onAbort();
        await publishStartCandidate(id);
        await removeStartArtifacts();
        throw abortError();
      }
      const launch = await this.backend.launch(id, cwd, this.store.jobDir(id), shell, {
        placement: request.placement,
        infrastructure: request.infrastructure,
        name: metadata.name,
      });
      decide({ type: "start-launched", launch });
      await this.store.writeLaunch(id, launch);
      decide({ type: "start-launch-written" });
      const cancelled = await this.store.readResult(id);
      let launchAction = decide({
        type: "start-launch-guard",
        result: cancelled,
        aborted: !!signal?.aborted,
      });
      if (launchAction === "read-launch-cancel")
        launchAction = decide({
          type: "start-launch-marker",
          cancelled: await this.store.exists(cancelPath),
        });
      if (launchAction === "cancel-launch") {
        await this.backend.kill(id, launch).catch(() => undefined);
        await removeStartArtifacts();
        if (execution.startCandidate) await publishStartCandidate(id);
        if (decide({ type: "start-cancel-return", aborted: !!signal?.aborted }) === "throw-abort")
          throw abortError();
        return await this.get(id);
      }
      await writeFile(join(this.store.jobDir(id), "launch-ready"), "ready\n", {
        mode: 0o600,
        flag: "wx",
      });
      let gateAction = decide({ type: "start-gate-opened", aborted: !!signal?.aborted });
      if (gateAction === "read-gate-cancel")
        gateAction = decide({
          type: "start-gate-marker",
          cancelled: await this.store.exists(cancelPath),
        });
      if (gateAction === "cancel-open-gate") {
        await this.backend.kill(id, launch).catch(() => undefined);
        await publishStartCandidate(id);
        if (decide({ type: "start-cancel-return", aborted: !!signal?.aborted }) === "throw-abort")
          throw abortError();
        return await this.get(id);
      }
      return { metadata, launch, status: "running" };
    } catch (error) {
      // The job may have been cancelled and reaped during launch (#394).
      let rollback = decide({
        type: "start-launch-error",
        abortError: error instanceof Error && error.name === "AbortError",
        reason: error instanceof Error ? error.message : String(error),
      });
      if (rollback === "close-unrecorded-pane") {
        await this.closeUnrecordedPane(id, execution.unrecordedLaunch);
        rollback = decide({ type: "start-unrecorded-closed" });
      }
      if (rollback === "publish-launch-failure") {
        await removeStartArtifacts();
        await publishStartCandidate(id);
        // The caller gets this error instead of a job id, so a later completion notice for the
        // same job would only be a stray duplicate (#673).
        await this.store.markNotified(id).catch(() => undefined);
      }
      await this.releaseStartReservation(id);
      throw error;
    } finally {
      acceptingAbort = false;
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Stop the runner and close its pane. Errors leave the pane, as a failed reap would. */
  private async closeUnrecordedPane(id: string, launch: JobLaunch): Promise<void> {
    await this.backend.kill(id, launch).catch(() => undefined);
    await this.backend.reap?.(id, launch).catch(() => undefined);
  }

  /** Slow reconciliation of reserved jobs never holds State. */
  private async reconcileStartCandidates(): Promise<Set<string>> {
    const candidates = (await this.store.readStartReservations()) ?? [];
    const excluded = new Set<string>();
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, candidates.length) }, async () => {
        while (next < candidates.length) {
          const id = candidates[next++];
          try {
            // Results are final. Retained finished jobs need no metadata or backend probes.
            if (await this.store.readResult(id)) {
              excluded.add(id);
              continue;
            }
            const metadata = await this.store.readMetadata(id);
            let selection = executionStep(
              { status: "empty" },
              { type: "start-reconcile-metadata", metadata },
            );
            if (selection.effect === "reconcile-result")
              selection = executionStep(selection.state!, {
                type: "start-reconcile-result",
                result: await this.store.readResult(id),
              });
            if (selection.effect === "reconcile-inspect")
              selection = executionStep(selection.state!, {
                type: "start-reconcile-inspected",
                result: (await this.get(id)).result,
              });
            if (selection.rejected) throw new Error(selection.rejected);
            if (selection.effect === "exclude-candidate") excluded.add(id);
          } catch (error) {
            if (error instanceof BackgroundJobNotFoundError) continue;
            // A job that cannot be checked still counts as running. It must not block
            // unrelated new jobs (#323).
            await this.rethrowUnlessGone(id, error).catch(() => undefined);
          }
        }
      }),
    );
    return excluded;
  }

  private async releaseStartReservation(id: string): Promise<void> {
    await this.store.withLock(async (assertOwned) => {
      const reservations = (await this.store.readStartReservations()) ?? [];
      const released = executionStep(
        { status: "empty" },
        { type: "start-release-reservation", reservations, id },
      );
      if (released.rejected) throw new Error(released.rejected);
      if (released.effect === "release-done") return;
      await assertOwned();
      await this.store.writeStartReservations(released.state!.reservations);
    });
  }

  private async ownerIsAlive(metadata: JobMetadata): Promise<boolean | undefined> {
    if (!metadata.ownerToken) return undefined;
    try {
      return (await processStartToken(metadata.ownerPid)) === metadata.ownerToken;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return false;
      return undefined;
    }
  }

  private async commandProcess(id: string): Promise<{ pid: number } | undefined> {
    const identity = await this.store.readProcess(id);
    if (!identity) return undefined;
    try {
      return (await processStartToken(identity.pid)) === identity.startToken
        ? { pid: identity.pid }
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async signalCommandProcess(id: string, signal: NodeJS.Signals): Promise<boolean> {
    const processIdentity = await this.commandProcess(id);
    if (!processIdentity) return false;
    try {
      process.kill(-processIdentity.pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  async adoptPane(request: {
    paneId: string;
    socket?: string;
    logPath?: string;
    cwd: string;
    sessionId: string;
    childId?: string;
    name?: string;
    gate?: AdoptionGate;
  }): Promise<JobRecord> {
    let adoptionState: any = { status: "empty" };
    function decide<E extends AdoptionEvent>(
      event: E,
    ): AcceptedExecutionResult<ExecutionState, { type: "adoption"; event: E }>;
    function decide(event: AdoptionEvent) {
      const transition = executionStep(adoptionState, { type: "adoption", event });
      if (transition.rejected) {
        if (transition.errorKind === "pane-gone") throw new PaneGoneError(transition.rejected);
        throw new Error(transition.rejected);
      }
      adoptionState = transition.state;
      return transition;
    }
    decide({
      type: "request",
      kind: "pane",
      request: {
        paneId: request.paneId,
        cwd: request.cwd,
        sessionId: request.sessionId,
        childId: request.childId,
        name: request.name,
        logPath: request.logPath,
      },
      gated: !!request.gate,
      hasLogPath: !!request.logPath,
    });
    const tmux = await resolveExecutable("tmux");
    let pane = await inspectPane(tmux, request.paneId, request.socket);
    const cwd = await realpath(request.cwd);
    const currentSocket = process.env.TMUX?.split(",")[0];
    const resolvedCurrentSocket =
      process.env.TMUX_PANE === pane.identity.paneId && currentSocket
        ? await realpath(currentSocket).catch(() => currentSocket)
        : undefined;
    decide({
      type: "pane-host",
      currentPaneId: process.env.TMUX_PANE,
      currentSocket: resolvedCurrentSocket,
      paneSocket: pane.identity.socket,
    });
    const checkPaneAvailability = async (observation: PaneObservation) => {
      let piPidToken: string | undefined;
      if (observation.piPid) {
        try {
          piPidToken = await processStartToken(observation.piPid);
        } catch {}
      }
      decide({
        type: "pane-controller",
        piPid: observation.piPid,
        piPidToken,
      });
      const ownerProbe = decide({
        type: "pane-owner-probe",
        owner: observation.owner,
        controlToken: observation.identity.controlToken,
        currentPid: process.pid,
      });
      if (ownerProbe.effect === "probe-pane-owner") {
        let ownerProcessToken: string | undefined;
        try {
          ownerProcessToken = await processStartToken(ownerProbe.ownerPid);
        } catch {}
        decide({ type: "pane-owner-result", ownerProcessToken });
      }
    };
    await checkPaneAvailability(pane);
    const withinFact = (value: string) => {
      const rel = relative(cwd, value);
      return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
    };
    let supervisedLog: JobMetadata["observed"] | undefined;
    // The log's read lease, kept with a new adoption and given back otherwise.
    let lease: ReadLeaseState | undefined;
    // Supervised adoption covers the job in the pane's foreground, not the shell around it.
    let job: { pid: number; token: string } | undefined;
    // Fail on a supervisor that can't read the log before asking for approval.
    if (request.gate && request.logPath) {
      try {
        request.gate.logPath(request.logPath);
      } catch (error) {
        executionStep(adoptionState, {
          type: "adoption",
          event: {
            type: "pane-log-authorization",
            authorized: false,
            reason: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
      decide({ type: "pane-log-authorization", authorized: true });
    }
    const ownershipRecords = request.gate ? await this.list(1000) : [];
    let paneAuthorization = decide({
      type: "pane-authorization",
      gated: !!request.gate,
      records: ownershipRecords,
      paneIdentity: pane.identity,
      paneDead: pane.dead,
      currentPid: process.pid,
    });
    if (paneAuthorization.effect === "probe-pane-owned-job") {
      let currentPaneJob: { pid: number; token: string } | undefined;
      try {
        currentPaneJob = await foregroundJob(pane.identity.panePid);
      } catch {}
      paneAuthorization = decide({ type: "pane-job-owner", currentJob: currentPaneJob });
    }
    const needsApproval = paneAuthorization.effect === "check-pane-approval-cwd";
    if (needsApproval) {
      decide({
        type: "pane-approval-cwd",
        within: !pane.cwd || withinFact(await realpath(pane.cwd)),
      });
    }
    if (needsApproval) {
      // The approval names this exact pane and job. A replaced pane or a new foreground job
      // fails the identity checks below.
      job = pane.dead ? undefined : await foregroundJob(pane.identity.panePid);
      decide({ type: "pane-approval-job", job });
      let approvedSubject: Record<string, unknown>;
      let gate: AdoptionGate;
      try {
        gate = request.gate!;
        approvedSubject = await gate.approve(await paneSubject(tmux, pane, job!));
      } catch (error) {
        executionStep(adoptionState, {
          type: "adoption",
          event: {
            type: "pane-approval-refused",
            reason: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
      const approvedPane = pane.identity;
      pane = await inspectPane(tmux, request.paneId, request.socket);
      let paneIdentity = executionStep(adoptionState, {
        type: "adoption",
        event: {
          type: "pane-recheck",
          approvedPane,
          currentPane: pane.identity,
          paneDead: pane.dead,
        },
      });
      if (paneIdentity.rejected) throw new PaneGoneError(paneIdentity.rejected);
      adoptionState = paneIdentity.state;
      const firstJob = pane.dead ? undefined : await foregroundJob(pane.identity.panePid);
      const firstJobCheck = executionStep(adoptionState, {
        type: "adoption",
        event: { type: "pane-job-rechecked", approvedJob: job, firstJob },
      });
      if (firstJobCheck.rejected) throw jobEnded();
      adoptionState = firstJobCheck.state;
      const current = pane.dead ? undefined : await foregroundJob(pane.identity.panePid);
      const approval = executionStep(adoptionState, {
        type: "adoption",
        event: {
          type: "pane-approved",
          currentPane: pane.identity,
          currentJob: current,
          approvedSubject,
        },
      });
      if (approval.rejected) throw new PaneGoneError(approval.rejected);
      adoptionState = approval.state;
      await checkPaneAvailability(pane);
      if (request.logPath)
        ({ observed: supervisedLog, lease } = await openSupervisedLog(
          gate,
          request.logPath,
          pane.identity.panePid,
          pane.identity.paneToken ?? "(ended pane)",
        ));
    }
    // Lock both the requested and prior owners so session preservation cannot race transfer.
    const sessionIds = new Set([request.sessionId]);
    for (const id of await this.store.listIds()) {
      try {
        const candidate = decide({
          type: "pane-lock-candidate",
          metadata: await this.store.readMetadata(id),
          paneIdentity: pane.identity,
        });
        if (candidate.sessionId !== undefined) sessionIds.add(candidate.sessionId);
      } catch {
        // Ignore records that cannot identify this pane.
      }
    }
    // A lease not kept with a new adoption (one reused, or a failure) is given back.
    const paneLockKey = `${pane.identity.socket}\0${pane.identity.paneId}`;
    const adoption: Promise<JobRecord> = this.withSessionLocks([...sessionIds], () =>
      this.store.withPaneLock(paneLockKey, async (assertOwned) => {
        // An ended supervised adoption doesn't stand in for the job approved now.
        const records = await this.list(1000);
        const deduplication = decide({
          type: "pane-deduplication",
          records,
          excludeCompleted: !!request.gate,
          paneIdentity: pane.identity,
          paneDead: pane.dead,
          lockedSessions: [...sessionIds],
        });
        const existing = deduplication.record;
        if (pane.dead && !pane.cwd && !existing?.metadata.cwd)
          throw new Error("Cannot adopt finished pane without a known working directory");
        const existingCwd = await realpath(pane.cwd || existing?.metadata.cwd || "");
        const cwdDecision = decide({ type: "pane-cwd", within: withinFact(existingCwd) });
        if (cwdDecision.effect === "create-pane") {
          // Continue with a new adopted pane record below.
        } else {
          const existing = cwdDecision.record;
          let liveOwnerToken: string | undefined;
          if (existing) {
            try {
              liveOwnerToken = await processStartToken(existing.metadata.ownerPid);
            } catch {}
          }
          const ownerDecision = decide({
            type: "pane-owner",
            lockedSessions: [...sessionIds],
            currentPid: process.pid,
            liveOwnerToken,
          });
          if (ownerDecision.effect === "return-existing") return existing;
          const metadata = {
            ...existing.metadata,
            sessionId: request.sessionId,
            childId: request.childId,
            ownerPid: process.pid,
            ownerToken: await processStartToken(process.pid),
          };
          return await this.store.withJobLock(metadata.id, async (assertJobOwned) => {
            const current = await this.store.readMetadata(metadata.id);
            decide({ type: "pane-update-record", current });
            await assertOwned();
            await assertJobOwned();
            const claimed = await claimPane(tmux, pane, randomBytes(16).toString("hex"));
            const boundJob = job ?? existing.metadata.pane?.job;
            metadata.pane = boundJob ? { ...claimed, job: boundJob } : claimed;
            await assertOwned();
            await assertJobOwned();
            await this.store.replaceMetadata(metadata);
            return await this.get(metadata.id);
          });
        }
        let observed: JobMetadata["observed"] = supervisedLog;
        if (request.logPath && !request.gate) {
          const logPath = await realpath(request.logPath);
          decide({ type: "pane-log-path", within: withinFact(logPath) });
          const info = await lstat(logPath);
          decide({
            type: "pane-log-facts",
            uid: info.uid,
            currentUid: process.getuid?.(),
            regular: info.isFile(),
          });
          observed = {
            pid: pane.identity.panePid,
            startToken: pane.identity.paneToken ?? "(ended pane)",
            logPath,
            logDevice: info.dev,
            logInode: info.ino,
          };
        }
        const id = `job-${randomBytes(12).toString("hex")}`;
        await assertOwned();
        const claimed = await claimPane(tmux, pane, randomBytes(16).toString("hex"));
        const identity = job ? { ...claimed, job } : claimed;
        const metadata: JobMetadata = {
          schemaVersion: 1,
          id,
          name: request.name ?? `Tmux pane ${pane.identity.paneId}`,
          command: `(adopted tmux pane ${pane.identity.paneId})`,
          shell: "(existing)",
          cwd,
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
          ownerToken: await processStartToken(process.pid),
          sessionId: request.sessionId,
          childId: request.childId,
          pane: identity,
          observed,
        };
        const adopted = executionStep({ status: "empty" }, { type: "adopt-pane", metadata });
        if (adopted.rejected) throw new Error(adopted.rejected);
        await assertOwned();
        await this.store.create(adopted.state!.metadata, "", Buffer.alloc(0));
        if (lease) {
          await assertOwned();
          await this.store.writeReadLease(id, lease);
        }
        lease = undefined;
        return await this.get(id);
      }),
    );
    return await adoption.finally(() => this.giveBackReadLease(lease));
  }

  private async cachePane(metadata: JobMetadata, tmux: string): Promise<void> {
    if (!metadata.pane || Date.now() - (this.paneCaptureAt.get(metadata.id) ?? 0) < 2000) return;
    this.paneCaptureAt.set(metadata.id, Date.now());
    const text = boundedTail(await capturePane(tmux, metadata.pane)).text;
    await writeFile(this.store.path(metadata.id, "output.log"), text, { mode: 0o600 });
  }

  async adopt(request: {
    pid: number;
    logPath: string;
    cwd: string;
    sessionId: string;
    childId?: string;
    name?: string;
    gate?: AdoptionGate;
  }): Promise<JobRecord> {
    let adoptionState: any = { status: "empty" };
    function decide<E extends AdoptionEvent>(
      event: E,
    ): AcceptedExecutionResult<ExecutionState, { type: "adoption"; event: E }>;
    function decide(event: AdoptionEvent) {
      const transition = executionStep(adoptionState, { type: "adoption", event });
      if (transition.rejected) throw new Error(transition.rejected);
      adoptionState = transition.state;
      return transition;
    }
    decide({
      type: "request",
      kind: "process",
      request: {
        pid: request.pid,
        logPath: request.logPath,
        cwd: request.cwd,
        sessionId: request.sessionId,
        childId: request.childId,
        name: request.name,
      },
      linux: process.platform === "linux",
      gated: !!request.gate,
      hasLogPath: !!request.logPath,
    });
    const cwd = await realpath(request.cwd);
    const gate = request.gate;
    // In a supervised session the log is only read through AgentSH, never on the host.
    let logPath: string;
    if (gate) {
      try {
        logPath = gate.logPath(request.logPath);
      } catch (error) {
        executionStep(adoptionState, {
          type: "adoption",
          event: {
            type: "process-log-authorization",
            authorized: false,
            reason: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
      decide({ type: "process-log-authorization", authorized: true });
    } else {
      logPath = await realpath(request.logPath);
    }
    const processCwd = await realpath(`/proc/${request.pid}/cwd`);
    decide({
      type: "process-paths",
      processWithin: adoptionWithin(cwd, processCwd),
      logWithin: !!gate || adoptionWithin(cwd, logPath),
    });
    const owner = await lstat(`/proc/${request.pid}`);
    const log = gate ? undefined : await lstat(logPath);
    decide({
      type: "process-facts",
      ownerUid: owner.uid,
      currentUid: process.getuid?.(),
      logStat: log && { uid: log.uid, regular: log.isFile() },
      supervised: !!gate,
    });
    const startToken = await processStartToken(request.pid);
    let supervisedLog: JobMetadata["observed"] | undefined;
    let lease: ReadLeaseState | undefined;
    if (gate) {
      // Only this Pi process's own live adoption is reused without a new approval.
      const reuse = decide({
        type: "process-reuse",
        records: await this.list(1000),
        currentPid: process.pid,
        startToken,
        logPath,
      });
      if (reuse.effect === "return-existing") return reuse.record;
      const description = await describeProcess(request.pid);
      let approvedSubject: Record<string, unknown>;
      try {
        approvedSubject = await gate.approve({
          kind: "process",
          summary: `Let Pi check that pid ${request.pid} is alive and read its log through AgentSH`,
          subject: {
            pid: String(request.pid),
            start_token: startTicks(startToken),
            cmdline: redactCommandLine(description.commandLine),
            cwd: description.cwd || processCwd,
            log_path: logPath,
          },
        });
      } catch (error) {
        executionStep(adoptionState, {
          type: "adoption",
          event: {
            type: "process-approval-refused",
            reason: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
      const firstApprovalToken = await processStartToken(request.pid);
      decide({
        type: "process-approval-identity",
        originalToken: startToken,
        firstToken: firstApprovalToken,
      });
      const approvedSubjectToken = await processStartToken(request.pid);
      const approval = decide({
        type: "process-approved",
        currentToken: approvedSubjectToken,
        approvedSubject,
        logPath,
      });
      ({ observed: supervisedLog, lease } = await openSupervisedLog(
        gate,
        logPath,
        request.pid,
        startToken,
      ));
    }
    // A lease not kept with a new adoption (one reused, or a failure) is given back.
    const adoption: Promise<JobRecord> = this.store.withSessionLock(
      request.sessionId,
      async (assertOwned) => {
        const records = await this.list(1000);
        const deduplication = decide({
          type: "process-deduplication",
          records,
          startToken,
          logPath,
        });
        if (deduplication.effect === "return-existing") return deduplication.record;
        const metadata: JobMetadata = {
          schemaVersion: 1,
          id: `job-${randomBytes(12).toString("hex")}`,
          name: request.name,
          command: "(adopted process. Observation only)",
          shell: "",
          cwd,
          createdAt: new Date().toISOString(),
          ownerPid: process.pid,
          sessionId: request.sessionId,
          childId: request.childId,
          observed: supervisedLog ?? {
            pid: request.pid,
            startToken,
            logPath,
            logDevice: log!.dev,
            logInode: log!.ino,
          },
        };
        // shell remains nonempty for compatibility with the existing metadata schema.
        metadata.shell = "(external)";
        decide({
          type: "process-cwd",
          expectedToken: startToken,
          currentToken: await processStartToken(request.pid),
          within: adoptionWithin(cwd, processCwd),
        });
        const adopted = executionStep({ status: "empty" }, { type: "adopt-process", metadata });
        if (adopted.rejected) throw new Error(adopted.rejected);
        await assertOwned();
        await this.store.create(adopted.state!.metadata, "", Buffer.alloc(0));
        if (lease) {
          await assertOwned();
          await this.store.writeReadLease(metadata.id, lease);
        }
        lease = undefined;
        return { metadata, status: adopted.state!.status as JobRecord["status"] };
      },
    );
    return await adoption.finally(() => this.giveBackReadLease(lease));
  }

  /** `proofs` collects every path this read attempts, for a caller that caches the result. */
  async get(
    id: string,
    reconcile = true,
    authorize?: (metadata: JobMetadata) => void,
    proofs?: Set<string>,
  ): Promise<JobRecord> {
    try {
      let readLiveMetadata = false;
      const record = await this.inspect(
        id,
        reconcile,
        authorize,
        () => {
          readLiveMetadata = true;
        },
        proofs,
      );
      try {
        await this.store.readMetadata(id);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        if (readLiveMetadata) throw new BackgroundJobNotFoundError();
        proofs?.add(this.store.removalIntentPath(id));
        const intent = await this.store.readRemovalIntent(id);
        if (
          !intent?.result ||
          this.store.isRemovalReceiptExpired(intent) ||
          JSON.stringify(intent.metadata) !== JSON.stringify(record.metadata)
        )
          throw new BackgroundJobNotFoundError();
      }
      // An adopted log's read lease ends with its job: finished, lost or cancelled.
      if (reconcile && record.result && record.metadata.observed) await this.endReadLease(id);
      if (record.status === "running") {
        proofs?.add(this.store.path(id, "progress.json"));
        record.stall = (await this.store.readProgress(id))?.stall;
      }
      return record;
    } catch (error) {
      return await this.rethrowUnlessGone(id, error);
    }
  }

  /** Only a missing job, not a missing external log or an existing job's IO error, is gone. */
  private async rethrowUnlessGone(id: string, error: unknown): Promise<never> {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        await this.store.readMetadata(id);
      } catch (metadataError) {
        if ((metadataError as NodeJS.ErrnoException).code === "ENOENT")
          throw new BackgroundJobNotFoundError();
        throw metadataError;
      }
    }
    throw error;
  }

  /** Give an adopted log's read lease back and forget it. */
  private async endReadLease(id: string): Promise<void> {
    let state: ReadLeaseState | undefined;
    try {
      state = await this.store.readReadLease(id);
      if (state) await this.store.removeReadLease(id);
    } catch {
      return;
    }
    await this.giveBackReadLease(state);
  }

  /** Release the lease in this state, if it holds one. An unreleased lease still expires. */
  private async giveBackReadLease(state: ReadLeaseState | undefined): Promise<void> {
    const token = takeReadLeaseToken(state);
    if (token) await this.releaseReadLease?.(token).catch(() => false);
  }

  private async inspect(
    id: string,
    reconcile: boolean,
    authorize?: (metadata: JobMetadata) => void,
    onLiveMetadata?: () => void,
    proofs?: Set<string>,
  ): Promise<JobRecord> {
    let metadata: JobMetadata;
    try {
      proofs?.add(this.store.path(id, "metadata.json"));
      metadata = await this.store.readMetadata(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      proofs?.add(this.store.removalIntentPath(id));
      const intent = await this.store.readRemovalIntent(id);
      if (!intent || this.store.isRemovalReceiptExpired(intent))
        throw new BackgroundJobNotFoundError();
      if (!intent.result) throw new BackgroundJobNotFoundError();
      authorize?.(intent.metadata);
      return {
        metadata: intent.metadata,
        ...(intent.launch ? { launch: intent.launch } : {}),
        result: intent.result,
        status: intent.result.status,
      };
    }
    onLiveMetadata?.();
    authorize?.(metadata);
    proofs?.add(this.store.path(id, "result.json")).add(this.store.path(id, "launch.json"));
    const terminal = await this.store.readResult(id);
    const launch = await this.store.readLaunch(id);
    let decision = executionStep(
      { status: "empty" },
      {
        type: "restore",
        record: { metadata, launch, result: terminal },
        reconcile,
      },
    );
    const advance = (event: ExecutionEvent) => {
      const next = executionStep(decision.state!, event);
      if (next.rejected) throw new Error(next.rejected);
      decision = next;
    };
    for (;;) {
      const state = decision.state!;
      if (decision.effect === "return") {
        return {
          metadata,
          ...(state.includeLaunch ? { launch } : {}),
          ...(state.result
            ? { result: state.result }
            : state.candidate
              ? {
                  result: result(
                    state.candidate.status,
                    state.candidate.exitCode,
                    state.candidate.reason,
                  ),
                }
              : {}),
          status: state.status as JobRecord["status"],
          ...(state.observationError ? { observationError: state.observationError } : {}),
        };
      }
      if (decision.effect === "publish") {
        const candidate = result(
          state.candidate.status,
          state.candidate.exitCode,
          state.candidate.reason,
        );
        try {
          const winner = await publishAndReadWinner(this.store, id, candidate);
          if (state.releasePane)
            await releasePane(await resolveExecutable("tmux"), metadata.pane!).catch(
              () => undefined,
            );
          advance({ type: "published", winner });
        } catch (error) {
          if (!state.publicationErrorsUnavailable) throw error;
          advance({ type: "publication-error", reason: String(error) });
        }
        continue;
      }
      if (decision.effect === "pane") {
        if (!metadata.pane) throw new Error("Missing pane observation identity");
        try {
          const tmux = await resolveExecutable("tmux");
          const pane = await inspectPane(tmux, metadata.pane.paneId, metadata.pane.socket);
          requireSamePane(metadata.pane, pane);
          // A supervised adoption ends with its foreground job, and nothing is captured after.
          if (metadata.pane.job) {
            if (pane.dead) throw jobEnded();
            await requireSameJob(metadata.pane);
          }
          let observationError: string | undefined;
          if (reconcile) {
            try {
              await this.cachePane(metadata, tmux);
            } catch (e) {
              if (e instanceof JobEndedError) throw e;
              observationError = String(e);
            }
          }
          advance({ type: "pane", dead: pane.dead, exitCode: pane.exitCode, observationError });
        } catch (error) {
          advance({
            type: "pane",
            unknown: !(error instanceof PaneGoneError),
            gone: error instanceof PaneGoneError,
            jobEnded: error instanceof JobEndedError,
            reason: String(error),
          });
        }
        continue;
      }
      if (decision.effect === "process") {
        if (!metadata.observed) throw new Error("Missing process observation identity");
        let alive: boolean | undefined;
        try {
          alive = (await processStartToken(metadata.observed.pid)) === metadata.observed.startToken;
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? ""))
            alive = false;
        }
        advance({ type: "process", alive });
        continue;
      }
      if (decision.effect === "owner") {
        const expired = Date.now() - Date.parse(metadata.createdAt) > STARTING_GRACE_MS;
        advance({
          type: "owner",
          expired,
          alive: reconcile && expired ? await this.ownerIsAlive(metadata) : true,
        });
        continue;
      }
      if (decision.effect === "runner") {
        const pane = await this.backend.paneState(id, launch!);
        advance({ type: "runner", exists: pane.exists, dead: pane.dead });
        continue;
      }
      if (decision.effect === "late-result") {
        await sleep(50);
        advance({ type: "late-result", result: await this.store.readResult(id) });
        continue;
      }
      if (decision.effect === "command-process") {
        proofs?.add(this.store.path(id, "process.json"));
        advance({ type: "command-process", alive: !!(await this.commandProcess(id)) });
        continue;
      }
      throw new Error("Invalid execution effect");
    }
  }

  async list(limit = 50, reconcile = true): Promise<JobRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("List limit must be between 1 and 1000");
    const ids = await this.store.listIds();
    // Retained jobs are unbounded. Bound concurrency to avoid flooding the filesystem or
    // spawning one tmux client per record.
    const scanned: (JobRecord | undefined)[] = new Array(ids.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, ids.length) }, async () => {
        while (next < ids.length) {
          const index = next++;
          try {
            scanned[index] = await this.get(ids[index], reconcile);
          } catch {}
        }
      }),
    );
    const records = scanned.filter((record): record is JobRecord => record !== undefined);
    records.sort((a, b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt));
    return records.slice(0, limit);
  }

  /** One session's non-infrastructure jobs, reconciled. Other sessions' jobs are not probed. */
  async listSession(sessionId: string, limit = 50, signal?: AbortSignal): Promise<JobRecord[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("List limit must be between 1 and 1000");
    const owned: Array<{ id: string; createdAt: string }> = [];
    for (const id of await this.store.listOwnerIds(sessionId)) {
      if (signal?.aborted) return [];
      try {
        const metadata = await this.store.readMetadata(id);
        if (metadata.id === id && metadata.sessionId === sessionId && !metadata.infrastructure)
          owned.push({ id, createdAt: metadata.createdAt });
      } catch {
        /* Unreadable records belong to no session here. */
      }
    }
    owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const records: JobRecord[] = [];
    for (const { id } of owned.slice(0, limit)) {
      if (signal?.aborted) break;
      try {
        const record = await this.get(id, true, (metadata) => {
          if (metadata.id !== id || metadata.sessionId !== sessionId || metadata.infrastructure)
            throw new Error("Job ownership changed");
        });
        records.push(record);
      } catch {
        /* Removed or unreadable jobs drop out, as in list(). */
      }
    }
    return records;
  }

  async listReadOnly(sessionId: string, limit = 50): Promise<JobRecord[]> {
    if (!sessionId || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new Error("Invalid read-only list scope or limit");
    const ids = await this.store.listOwnerIds(sessionId);
    // Establish ownership from metadata before any pane/process observation.
    const owned: Array<{ id: string; createdAt: string }> = [];
    for (const id of ids) {
      try {
        const metadata = await this.store.readMetadata(id);
        if (
          metadata.id === id &&
          metadata.sessionId === sessionId &&
          !metadata.childId &&
          !metadata.infrastructure
        )
          owned.push({ id, createdAt: metadata.createdAt });
      } catch {
        /* Invalid retained records cannot authorize observation. */
      }
    }
    owned.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const ownedIds = owned.slice(0, limit).map((record) => record.id);
    const scanned: (JobRecord | undefined)[] = new Array(ownedIds.length);
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(8, ownedIds.length) }, async () => {
        while (next < ownedIds.length) {
          const index = next++;
          try {
            const id = ownedIds[index];
            scanned[index] = await this.get(id, false, (metadata) => {
              if (
                metadata.id !== id ||
                metadata.sessionId !== sessionId ||
                metadata.childId ||
                metadata.infrastructure
              )
                throw new Error("Read-only job ownership changed");
            });
          } catch {}
        }
      }),
    );
    const records = scanned.filter(
      (record): record is JobRecord =>
        record !== undefined &&
        record.metadata.sessionId === sessionId &&
        !record.metadata.childId &&
        !record.metadata.infrastructure,
    );
    records.sort((a, b) => b.metadata.createdAt.localeCompare(a.metadata.createdAt));
    return records.slice(0, limit);
  }

  async listReadOnlyOwners(
    owners: JobOwner[],
    maxBytes = MAX_READONLY_SNAPSHOT_BYTES,
    strict = false,
    proofs?: Set<string>,
  ): Promise<JobRecord[]> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READONLY_SNAPSHOT_BYTES)
      throw new Error("Invalid read-only jobs byte bound");
    try {
      proofs?.add(this.store.jobsRoot);
      privateDirectory(this.store.jobsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const sessions = [...new Set(owners.map((owner) => owner.sessionId))];
    // A long-lived Main reaches thousands of retained worker sessions but holds few jobs. Reading
    // every job's metadata then beats one owner index per session. Ownership is decided below
    // from each job's own metadata either way; the jobs root is already a change proof.
    const stored =
      sessions.length > MANY_JOB_OWNERS ? await this.store.listIdsReadOnly() : undefined;
    const ids =
      stored && sessions.length > stored.length
        ? stored
        : [
            ...new Set(
              (
                await Promise.all(
                  sessions.map((sessionId) => this.store.listOwnerIds(sessionId, proofs)),
                )
              ).flat(),
            ),
          ];
    if (ids.length > 20000) throw new Error("Read-only jobs capacity exceeded");
    const records: JobRecord[] = [];
    const scope = new Set(
      owners.map((owner) => JSON.stringify([owner.sessionId, owner.childId ?? null])),
    );
    const owned = (metadata: JobMetadata) =>
      !metadata.infrastructure &&
      scope.has(JSON.stringify([metadata.sessionId, metadata.childId ?? null]));
    let next = 0,
      bytes = 0,
      capacityExceeded = false;
    await Promise.all(
      Array.from({ length: Math.min(8, ids.length) }, async () => {
        while (next < ids.length && !capacityExceeded) {
          const id = ids[next++]!;
          try {
            proofs?.add(this.store.jobDir(id));
            proofs?.add(this.store.path(id, "metadata.json"));
            let metadata: JobMetadata;
            try {
              privateDirectory(this.store.jobDir(id));
              metadata = await this.store.readMetadata(id);
            } catch (error) {
              // An owner index entry outlives a reaped job, and precedes one being created.
              if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
              throw error;
            }
            if (strict && metadata.id !== id) throw new Error("Job progress identity changed");
            if (metadata.id !== id || !owned(metadata)) continue;
            bytes += Buffer.byteLength(JSON.stringify(metadata));
            if (bytes > maxBytes) {
              capacityExceeded = true;
              continue;
            }
            const record = await this.get(
              id,
              false,
              (current) => {
                if (current.id !== id || !owned(current))
                  throw new Error("Read-only job belongs to another owner");
              },
              proofs,
            );
            if (owned(record.metadata)) {
              bytes += Buffer.byteLength(
                JSON.stringify([record.result ?? null, record.stall ?? null]),
              );
              if (bytes > maxBytes) {
                capacityExceeded = true;
                continue;
              }
              // Lists do not retain launch/control identities or backend diagnostics.
              records.push({
                metadata: record.metadata,
                status: record.status,
                ...(record.result ? { result: record.result } : {}),
                ...(record.stall ? { stall: record.stall } : {}),
              });
            } else if (strict) throw new Error("Job progress ownership changed");
          } catch (error) {
            if (strict) throw error;
            /* Missing or invalid job metadata grants no observation authority. */
          }
        }
      }),
    );
    if (capacityExceeded) throw new Error("Read-only jobs snapshot byte capacity exceeded");
    return records.sort(
      (a, b) =>
        b.metadata.createdAt.localeCompare(a.metadata.createdAt) ||
        a.metadata.id.localeCompare(b.metadata.id),
    );
  }

  async streamOutput(id: string): Promise<{
    available: boolean;
    stdout: string;
    stderr: string;
    stdout_truncated?: true;
    stderr_truncated?: true;
  }> {
    return await this.store.withReader(id, async () => {
      const record = await this.get(id, false);
      if (record.metadata.observed || record.metadata.pane || !record.launch)
        return { available: false, stdout: "", stderr: "" };
      const readStream = async (name: "stdout.log" | "stderr.log") => {
        try {
          const path = this.store.path(id, name);
          const info = await lstat(path);
          if (!info.isFile() || info.isSymbolicLink() || info.size > 1024 * 1024)
            return { available: false as const, text: "" };
          const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const current = await file.stat();
            if (!current.isFile() || current.size > 1024 * 1024)
              return { available: false as const, text: "" };
            const limit = STREAM_TAIL_BYTES,
              offset = Math.max(0, current.size - limit);
            const buffer = Buffer.alloc(Math.min(current.size, limit));
            const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
            let start = 0;
            if (offset > 0) while (start < bytesRead && (buffer[start]! & 0xc0) === 0x80) start++;
            return {
              available: true as const,
              text: buffer.subarray(start, bytesRead).toString("utf8"),
              truncated: offset > 0,
            };
          } finally {
            await file.close();
          }
        } catch {
          return { available: false as const, text: "" };
        }
      };
      const [stdout, stderr] = await Promise.all([
        readStream("stdout.log"),
        readStream("stderr.log"),
      ]);
      return stdout.available && stderr.available
        ? {
            available: true,
            stdout: stdout.text,
            stderr: stderr.text,
            ...(stdout.truncated ? { stdout_truncated: true as const } : {}),
            ...(stderr.truncated ? { stderr_truncated: true as const } : {}),
          }
        : { available: false, stdout: "", stderr: "" };
    });
  }

  /** actor names the tool call (and subagent) reading a supervised log. */
  async output(
    id: string,
    options: {
      actor?: Record<string, unknown>;
      notify?: boolean;
      lines?: number;
      from?: "start" | "end";
      match?: string;
    } = {},
  ): Promise<OutputSnapshot> {
    return await this.store.withJobLock(id, async () => {
      try {
        return await this.readOutput(
          id,
          options.notify !== false,
          undefined,
          options.actor,
          options,
        );
      } catch (error) {
        return await this.rethrowUnlessGone(id, error);
      }
    });
  }

  /** Read existing output without result reconciliation or notification writes. */
  async outputReadOnly(
    id: string,
    authorize?: (metadata: JobMetadata) => void,
  ): Promise<OutputSnapshot> {
    return await this.store.withReader(id, async () => {
      try {
        privateDirectory(this.store.jobDir(id));
        const snapshot = await this.readOutput(id, false, authorize);
        await this.store.readMetadata(id);
        return snapshot;
      } catch (error) {
        return await this.rethrowUnlessGone(id, error);
      }
    });
  }

  private async readOutput(
    id: string,
    notify: boolean,
    authorize?: (metadata: JobMetadata) => void,
    actor?: Record<string, unknown>,
    selection?: { lines?: number; from?: "start" | "end"; match?: string },
  ): Promise<OutputSnapshot> {
    const record = await this.get(id, notify, authorize);
    if (record.metadata.observed && (this.supervisedLogs || record.metadata.observed.supervised))
      return await this.readSupervisedLog(
        id,
        record.metadata.observed,
        {
          ...(record.metadata.childId
            ? { kind: "subagent", subagent_id: record.metadata.childId }
            : {}),
          ...actor,
        },
        // Only a running job's output reads use and renew its lease.
        notify && !record.result,
        selection,
      );
    if (record.metadata.observed) {
      const observed = record.metadata.observed;
      const fd = await open(
        observed.logPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await fd.stat();
        if (!info.isFile() || info.dev !== observed.logDevice || info.ino !== observed.logInode)
          throw new Error("Adopted log identity changed. Re-adopt explicitly");
        if ((selection?.from ?? "end") === "end" && selection?.match === undefined)
          return await selectLogTail(
            info.size,
            async (offset, maximum) => {
              const bytes = Buffer.alloc(maximum);
              const { bytesRead } = await fd.read(bytes, 0, maximum, offset);
              return bytes.subarray(0, bytesRead);
            },
            selection,
          );
        async function* chunks() {
          const bytes = Buffer.alloc(LOG_READ_BYTES);
          let offset = 0;
          while (offset < info.size) {
            const { bytesRead } = await fd.read(
              bytes,
              0,
              Math.min(bytes.length, info.size - offset),
              offset,
            );
            if (!bytesRead) break;
            offset += bytesRead;
            yield bytes.subarray(0, bytesRead);
          }
        }
        return await selectLogChunks(chunks(), selection);
      } finally {
        await fd.close();
      }
    }
    let raw = "";
    let source: OutputSnapshot["source"] = "none";
    const snapshotWasTerminal = Boolean(record.result);
    try {
      const outputPath = this.store.path(id, "output.log");
      const fd = await open(
        outputPath,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await fd.stat();
        if (
          !info.isFile() ||
          info.mode & 0o077 ||
          (process.getuid && info.uid !== process.getuid())
        )
          throw new Error("Background job output is not a private regular file");
        if (info.size > 1024 * 1024)
          throw new Error("Background job output exceeds its persistent 1 MiB bound");
        const bytes = Buffer.alloc(1024 * 1024 + 1);
        const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
        if (bytesRead > 1024 * 1024)
          throw new Error("Background job output exceeds its persistent 1 MiB bound");
        raw = bytes.subarray(0, bytesRead).toString("utf8");
        source = "log";
      } finally {
        await fd.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!raw && record.launch) {
      raw = await this.backend.capture(id, record.launch);
      source = raw ? "pane" : "none";
    }
    const selected = selection ? selectLines(raw, selection) : undefined;
    const bounded = boundedTail(selected?.text ?? raw, selection?.from);
    const acknowledgement = completionStep(
      { kind: "manager", phase: "reading" },
      { type: "output-notify", notify, terminal: snapshotWasTerminal },
    );
    if (acknowledgement.effects.includes("mark-notified")) {
      await this.store.markNotified(id);
      // The snapshot must have started in terminal state. Completion during a
      // running read does not authorize disposal of output we may not have seen.
      const retrieval = completionStep(
        { kind: "retention", phase: "unread" },
        {
          type: "output-read",
          terminal: snapshotWasTerminal,
          launch: !!record.launch,
          pane: !!record.metadata.pane,
          infrastructure: !!record.metadata.infrastructure,
          verification: !!record.metadata.verification,
        },
      );
      if (retrieval.effects.includes("mark-retrieved")) await this.store.markRetrieved(id);
    }
    return {
      ...bounded,
      source,
      ...(selected?.matched === undefined ? {} : { matched: selected.matched }),
      ...(selected ? { selected: true as const } : {}),
    };
  }

  /**
   * An adopted log, read through the supervisor. A log leased at adoption presents its
   * token (fallback "fail"), so reads need no approvals. When AgentSH refuses the token (expired,
   * ended or a changed policy), one read leases the log again through the approval fallback.
   */
  private async readSupervisedLog(
    id: string,
    observed: NonNullable<JobMetadata["observed"]>,
    actor: Record<string, unknown>,
    leasing = false,
    selection?: { lines?: number; from?: "start" | "end"; match?: string },
  ): Promise<OutputSnapshot> {
    const read = this.supervisedLogs;
    if (!read)
      throw new Error(
        "This adopted log is read through the AgentSH supervisor, which is unavailable",
      );
    const state = leasing ? await this.store.readReadLease(id) : undefined;
    const leasedRead = async (offset: number) => {
      const once = (lease: ReturnType<typeof nextReadLease>) =>
        read(observed.logPath, offset, LOG_READ_BYTES, {
          expect: { device: observed.logDevice, inode: observed.logInode },
          actor,
          ...(lease ? { lease } : {}),
        });
      let asked = nextReadLease(state);
      let chunk: SupervisedByteRead;
      try {
        chunk = await once(asked);
      } catch (error) {
        if (!state || !asked || !readLeaseRefused(error)) throw error;
        state.relet = true;
        asked = nextReadLease(state);
        chunk = await once(asked);
      }
      if (state && asked) {
        const before = JSON.stringify(state);
        recordReadLease(state, asked, chunk.lease);
        // A symlink swapped while AgentSH granted the lease: lease the new target next time.
        if (asked.ttl_ms && chunk.lease?.reason === "target_changed") state.relet = true;
        if (JSON.stringify(state) !== before) {
          try {
            await this.store.writeReadLease(id, state);
          } catch (error) {
            // An unsaved lease is given back.
            await this.giveBackReadLease(state);
            throw error;
          }
        }
      }
      return chunk;
    };
    const readChunk = async (offset: number) => {
      const chunk = await leasedRead(offset);
      if (chunk.device !== observed.logDevice || chunk.inode !== observed.logInode)
        throw new Error("Adopted log identity changed. Re-adopt explicitly");
      return chunk;
    };
    const tail = (selection?.from ?? "end") === "end" && selection?.match === undefined;
    const firstOffset = tail
      ? Math.max(0, (this.supervisedLogSize.get(id) ?? 0) - LOG_READ_BYTES)
      : 0;
    const first = await readChunk(firstOffset);
    this.supervisedLogSize.set(id, first.size);
    if (tail)
      return await selectLogTail(
        first.size,
        async (offset, maximum) => {
          const chunk = offset === firstOffset ? first : await readChunk(offset);
          return chunk.content.subarray(0, maximum);
        },
        selection,
      );
    async function* chunks() {
      let chunk = first;
      let offset = 0;
      // Freeze the read boundary. Appended output belongs to the next snapshot.
      while (offset < first.size) {
        const content = chunk.content.subarray(0, first.size - offset);
        if (!content.length) break;
        yield content;
        offset += content.length;
        if (offset < first.size) chunk = await readChunk(offset);
      }
    }
    return await selectLogChunks(chunks(), selection);
  }

  async signal(id: string, signal: "SIGINT" | "SIGTERM"): Promise<JobRecord> {
    const record = await this.get(id);
    if (record.metadata.pane?.job) {
      // Only the adopted foreground job's process group, and only while it runs.
      if (record.result) throw new Error(`Adopted foreground job of ${id} has ended`);
      await signalJob(await resolveExecutable("tmux"), record.metadata.pane, signal);
      return await this.get(id);
    }
    if (record.metadata.pane) {
      await signalPane(await resolveExecutable("tmux"), record.metadata.pane, signal);
      return await this.get(id);
    }
    if (record.metadata.observed)
      throw new Error("Adopted jobs are observation-only. No signal authority was acquired");
    if (record.status !== "running" || !record.launch)
      throw new Error(`Background job ${id} is not running`);
    // An older supervisor can only cancel; the client would turn the signal into a kill.
    if (record.metadata.supervised && !record.metadata.supervised.signal)
      throw new Error(
        "The AgentSH supervisor can't signal background commands without cancelling them. " +
          "Update AgentSH. cancel still stops the job.",
      );
    try {
      await this.backend.signal(id, record.launch, signal);
    } catch (error) {
      if (!(await this.signalCommandProcess(id, signal))) throw error;
    }
    return record;
  }

  /**
   * Stop a job and return its final record. A job removed while this runs, for example by a
   * reap running alongside once the job's result exists, is reported as not found.
   */
  async cancel(id: string): Promise<JobRecord> {
    try {
      return await this.cancelPresent(id);
    } catch (error) {
      if (await this.removedMeanwhile(id, error)) throw new BackgroundJobNotFoundError();
      throw error;
    }
  }

  private async cancelPresent(id: string): Promise<JobRecord> {
    const record = await this.get(id);
    let cancellation: any = { status: "empty" };
    const decide = (event: any) => {
      const transition = executionStep(cancellation, event);
      if (transition.rejected) throw new Error(transition.rejected);
      cancellation = transition.state;
      return transition.effect;
    };
    const publishCancellation = async () => {
      const candidate = cancellation.candidate;
      await this.store.publishResult(
        id,
        result(candidate.status, candidate.exitCode, candidate.reason, candidate.signal),
      );
    };
    const target = decide({ type: "cancel-begin", record });
    if (target === "return-record") return record;
    if (target === "cancel-job") {
      const tmux = await resolveExecutable("tmux");
      await this.cachePane(record.metadata, tmux).catch(() => undefined);
      await cancelJob(tmux, record.metadata.pane!);
      decide({ type: "cancel-adopted-signalled" });
      await publishCancellation();
      await releasePane(tmux, record.metadata.pane!).catch(() => undefined);
      return await this.get(id);
    }
    if (target === "cancel-pane") {
      const tmux = await resolveExecutable("tmux");
      await this.cachePane(record.metadata, tmux).catch(() => undefined);
      await cancelPane(tmux, record.metadata.pane!);
      decide({ type: "cancel-adopted-signalled" });
      await publishCancellation();
      return await this.get(id);
    }
    if (target === "probe-lost-process") {
      if (
        decide({ type: "cancel-lost-process", alive: !!(await this.commandProcess(id)) }) ===
        "kill-lost-process"
      ) {
        await this.signalCommandProcess(id, "SIGKILL");
        if (
          decide({ type: "cancel-lost-killed", alive: !!(await this.commandProcess(id)) }) ===
          "lost-kill-failed"
        )
          throw new Error(`Failed to terminate lost background job ${id}`);
      }
      return record;
    }
    try {
      const marker = await open(join(this.store.jobDir(id), "cancel-requested"), "wx", 0o600);
      await marker.close();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const markerOutcome = decide({ type: "cancel-marker-written" });
    if (markerOutcome === "publish-cancel") await publishCancellation();
    if (markerOutcome === "publish-cancel" || markerOutcome === "get-record")
      return await this.get(id);
    try {
      await this.backend.signal(id, record.launch!, "SIGTERM");
      decide({ type: "cancel-term-signalled", succeeded: true });
    } catch {
      decide({ type: "cancel-term-signalled", succeeded: false });
      await this.signalCommandProcess(id, "SIGTERM");
      decide({ type: "cancel-command-term-signalled" });
    }
    const settled = async (milliseconds: number) => {
      const deadline = Date.now() + milliseconds;
      while (Date.now() < deadline) {
        if (await this.store.readResult(id)) return true;
        // Removed meanwhile: stop waiting, and still make sure the command is killed.
        if (!(await this.store.exists(this.store.jobDir(id)))) return false;
        await sleep(100);
      }
      return false;
    };
    let escalation = decide({
      type: "cancel-settled",
      settled: await settled(cancellation.waitMilliseconds),
    });
    if (escalation === "get-record") return await this.get(id);
    if (escalation === "request-supervised-kill") {
      // SIGUSR2 makes the client cancel the request, and AgentSH kills the command's group.
      // Killing the client below only drops its connection, which AgentSH also treats as cancel.
      await this.backend.requestKill?.(id, record.launch!).catch(() => undefined);
      decide({ type: "cancel-supervised-requested" });
      escalation = decide({
        type: "cancel-settled",
        settled: await settled(cancellation.waitMilliseconds),
      });
      if (escalation === "get-record") return await this.get(id);
    }
    await this.signalCommandProcess(id, "SIGKILL");
    await this.backend.kill(id, record.launch!).catch(() => undefined);
    if (
      decide({ type: "cancel-native-killed", alive: !!(await this.commandProcess(id)) }) ===
      "native-kill-failed"
    )
      throw new Error(`Failed to terminate background job ${id}`);
    await publishCancellation();
    return await this.get(id);
  }

  async prune(records: JobRecord[], assertOwned: () => Promise<void>): Promise<void> {
    const decision = completionStep(
      { kind: "manager", phase: "pruning" },
      { type: "prune", records, now: Date.now() },
    );
    for (const id of decision.ids) {
      try {
        await assertOwned();
        await this.reap(id);
      } catch {
        /* retain on uncertain identity */
      }
    }
  }

  /** Complete owner inventory. Unreadable member metadata fails closed. */
  async sessionInventory(
    sessionId: string,
    assertAvailable: () => void = () => {},
  ): Promise<JobRecord[]> {
    const records: JobRecord[] = [];
    for (const id of await this.store.listOwnerIds(sessionId)) {
      assertAvailable();
      const record = await this.sessionRecord(id, sessionId);
      if (record) records.push(record);
    }
    return records;
  }

  /** The job if it belongs to the session. Jobs removed meanwhile by others are skipped. */
  private async sessionRecord(id: string, sessionId: string): Promise<JobRecord | undefined> {
    let metadata: JobMetadata;
    try {
      metadata = await this.store.readMetadata(id);
    } catch (error) {
      // Removed meanwhile, or another session's job still being created. Creators hold
      // their own session's lock, so a job without metadata is never this session's.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    if (metadata.id !== id) throw new Error("Job cleanup identity changed");
    const cleanup = cleanupInitial("session", sessionId);
    if (cleanupStep(cleanup, { type: "metadata", metadata }).effect === "skip") return undefined;
    let record: JobRecord;
    try {
      record = await this.get(id, true, (metadata) => {
        if (metadata.id !== id || metadata.sessionId !== sessionId)
          throw new Error("Job cleanup ownership changed");
      });
    } catch (error) {
      if (await this.removedMeanwhile(id, error)) return undefined;
      throw error;
    }
    requireCleanup(cleanupStep(cleanup, { type: "record", record, adoptedAllowed: true }));
    return record;
  }

  private async removedMeanwhile(id: string, error: unknown): Promise<boolean> {
    const missing =
      error instanceof BackgroundJobNotFoundError ||
      (error as NodeJS.ErrnoException)?.code === "ENOENT";
    return missing && !(await this.store.exists(this.store.jobDir(id)));
  }

  /** The caller must first prove the worker dead. A resumed session's live owner blocks cleanup. */
  async cancelDeadSession(sessionId: string): Promise<void> {
    await this.store.withSessionLock(sessionId, () => this.cancelDeadSessionLocked(sessionId));
  }

  /** A human may discard adopted records without granting authority over their pane/process. */
  async cancelDeadSessionWithAdoptedCleanup(
    sessionId: string,
    confirm: (records: Array<{ id: string; kind: "pane" | "observed" }>) => Promise<boolean>,
  ): Promise<void> {
    await this.store.withSessionLock(sessionId, async () => {
      const records = await this.sessionInventory(sessionId);
      const decision = requireCleanup(
        cleanupStep(cleanupInitial("session", sessionId), {
          type: "inventory",
          mode: "discard",
          records,
          owners: await this.cleanupOwners(records),
        }),
      );
      if (decision.ids.length) {
        const adopted = records.filter((record) => decision.ids.includes(record.metadata.id));
        const summary = adopted.map((record) => ({
          id: record.metadata.id,
          kind: record.metadata.pane ? ("pane" as const) : ("observed" as const),
        }));
        const confirmed = requireCleanup(
          cleanupStep(decision.state, {
            type: "confirmed-discard",
            confirmed: await confirm(summary),
          }),
        );
        for (const record of adopted) {
          await this.store.withJobLock(record.metadata.id, async () => {
            const current = await this.sessionRecord(record.metadata.id, sessionId);
            const discard = requireCleanup(
              cleanupStep(confirmed.state, {
                type: "discard-record",
                record: current,
              }),
            );
            if (discard.effect === "skip") return;
            if (discard.effect === "end-lease-discard-record")
              await this.endReadLease(current!.metadata.id);
            await this.removeRecord(current!);
          });
        }
      }
      await this.cancelDeadSessionLocked(sessionId);
    });
  }

  /**
   * Cancel and reap one child's brokered jobs in its parent's session. The caller must first
   * prove the child gone. Adopted panes and processes are never stopped. Their records stay
   * with keepAdopted, go only after a human confirms with confirm, and otherwise refuse cleanup.
   */
  async cleanupChildJobs(
    sessionId: string,
    childId: string,
    options: {
      keepAdopted?: boolean;
      confirm?: (records: Array<{ id: string; kind: "pane" | "observed" }>) => Promise<boolean>;
    } = {},
  ): Promise<void> {
    const inventory = async () =>
      (await this.sessionInventory(sessionId)).filter(
        (record) => record.metadata.childId === childId,
      );
    await this.store.withSessionLock(sessionId, async () => {
      if (options.confirm) {
        const records = await inventory();
        const decision = requireCleanup(
          cleanupStep(cleanupInitial("session", sessionId), {
            type: "inventory",
            mode: "discard",
            records,
            childId,
          }),
        );
        if (decision.ids.length) {
          const adopted = records.filter((record) => decision.ids.includes(record.metadata.id));
          const confirmed = requireCleanup(
            cleanupStep(decision.state, {
              type: "confirmed-discard",
              confirmed: await options.confirm(
                adopted.map((record) => ({
                  id: record.metadata.id,
                  kind: record.metadata.pane ? ("pane" as const) : ("observed" as const),
                })),
              ),
            }),
          );
          for (const record of adopted)
            await this.store.withJobLock(record.metadata.id, async () => {
              const current = await this.sessionRecord(record.metadata.id, sessionId);
              const discard = requireCleanup(
                cleanupStep(confirmed.state, { type: "discard-record", record: current }),
              );
              if (discard.effect === "skip") return;
              if (discard.effect === "end-lease-discard-record")
                await this.endReadLease(current!.metadata.id);
              await this.removeRecord(current!);
            });
        }
      }
      const decision = requireCleanup(
        cleanupStep(cleanupInitial("session", sessionId), {
          type: "inventory",
          mode: "child",
          records: await inventory(),
          childId,
          keepAdopted: options.keepAdopted,
        }),
      );
      for (const id of decision.ids) {
        const effect = await this.store.withJobLock(id, async () => {
          const current = await this.sessionRecord(id, sessionId);
          const step = requireCleanup(
            cleanupStep(decision.state, { type: "child-record", record: current }),
          );
          if (step.effect === "cancel-reap") await this.cancel(id);
          return step.effect;
        });
        if (effect !== "skip") await this.reap(id, sessionId);
      }
    });
  }

  private async cancelDeadSessionLocked(sessionId: string): Promise<void> {
    const records = await this.sessionInventory(sessionId);
    // Check the whole inventory before stopping anything. Adoption never grants host cleanup.
    const decision = requireCleanup(
      cleanupStep(cleanupInitial("session", sessionId), {
        type: "inventory",
        mode: "dead",
        records,
        owners: await this.cleanupOwners(records),
      }),
    );
    for (const record of records) {
      await this.store.withJobLock(record.metadata.id, async () => {
        const current = await this.sessionRecord(record.metadata.id, sessionId);
        const cancellation = requireCleanup(
          cleanupStep(decision.state, {
            type: "dead-record",
            record: current,
            owner: current ? await this.cleanupOwner(current.metadata) : "absent",
          }),
        );
        if (cancellation.effect === "cancel") await this.cancel(record.metadata.id);
      });
    }
  }

  private async cleanupOwner(metadata: JobMetadata): Promise<CleanupOwner> {
    return inspectCleanupOwner(metadata, processStartToken);
  }

  private async cleanupOwners(records: JobRecord[]): Promise<Record<string, CleanupOwner>> {
    const owners: Record<string, CleanupOwner> = {};
    for (const record of records)
      if (!record.metadata.pane && !record.metadata.observed)
        owners[record.metadata.id] = await this.cleanupOwner(record.metadata);
    return owners;
  }

  /** A proven dead worker cannot read its jobs. Retain their output before removing them. */
  async reapDeadSession(
    sessionId: string,
    preserve: (records: unknown) => Promise<void>,
  ): Promise<void> {
    await this.store.withSessionLock(sessionId, async () => {
      await this.cancelDeadSessionLocked(sessionId);
      await this.reapSessionLocked(sessionId, preserve, () => {});
    });
  }

  /** Caller must reserve local creators, including watch recovery, throughout. */
  async reapSession(
    sessionId: string,
    preserve: (records: unknown) => Promise<void>,
    assertAvailable: () => void = () => {},
  ): Promise<void> {
    // Only the session and per-job locks: the host-wide retention lock is held just
    // around each removal, so one slow session cannot block every other session.
    return await this.store.withSessionLock(sessionId, () =>
      this.reapSessionLocked(sessionId, preserve, assertAvailable),
    );
  }

  private async reapSessionLocked(
    sessionId: string,
    preserve: (records: unknown) => Promise<void>,
    assertAvailable: () => void,
  ): Promise<void> {
    assertAvailable();
    const records = await this.sessionInventory(sessionId, assertAvailable);
    let cleanup = requireCleanup(
      cleanupStep(cleanupInitial("session", sessionId), {
        type: "inventory",
        mode: "reap",
        records,
      }),
    ).state;
    for (const record of records) {
      assertAvailable();
      const snapshot = await this.store.withJobLock(record.metadata.id, async () => {
        if (!(await this.store.exists(this.store.jobDir(record.metadata.id)))) return undefined;
        const current = await this.get(record.metadata.id);
        requireCleanup(
          cleanupStep(cleanup, {
            type: "record",
            record: current,
            adoptedAllowed: true,
          }),
        );
        return {
          record: current,
          output: await this.readOutput(record.metadata.id, false),
          retrievedAt: await this.store.readRetrieved(record.metadata.id),
        };
      });
      if (!snapshot) continue;
      cleanup = requireCleanup(cleanupStep(cleanup, { type: "snapshot", ...snapshot })).state;
    }
    assertAvailable();
    cleanup = requireCleanup(cleanupStep(cleanup, { type: "publish-evidence" })).state;
    await preserve(cleanup.evidence);
    const removal = requireCleanup(cleanupStep(cleanup, { type: "evidence-saved" }));
    cleanup = removal.state;
    for (const id of removal.ids) {
      const record = records.find((record) => record.metadata.id === id)!;
      assertAvailable();
      await this.store.withJobLock(record.metadata.id, async () => {
        if (!(await this.store.exists(this.store.jobDir(record.metadata.id)))) return;
        const current = await this.get(record.metadata.id);
        assertAvailable();
        const dropRecord = finishedAdopted(current);
        requireCleanup(
          cleanupStep(cleanup, {
            type: "record",
            record: current,
            adoptedAllowed: dropRecord,
          }),
        );
        // A finished adopted job's pane or process was never ours: drop only its record.
        if (dropRecord) {
          if (current.metadata.observed) await this.endReadLease(current.metadata.id);
          await this.removeRecord(current);
        } else await this.reapLocked(record.metadata.id);
      });
    }
    assertAvailable();
    const remainingJobs = await this.sessionInventory(sessionId, assertAvailable);
    const remainingIds: string[] = [];
    for (const record of remainingJobs) {
      await this.store.withJobLock(record.metadata.id, async () => {
        if (await this.store.exists(this.store.jobDir(record.metadata.id)))
          remainingIds.push(record.metadata.id);
      });
    }
    assertAvailable();
    cleanup = requireCleanup(
      cleanupStep(cleanup, {
        type: "final-inventory",
        ids: remainingIds,
      }),
    ).state;
    requireCleanup(cleanupStep(cleanup, { type: "seal" }));
  }

  /** Session precedes State -> Job. Never take State below Job. */
  private async withSessionLocks<T>(ids: string[], operation: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(ids)].sort();
    const acquire = async (index: number): Promise<T> => {
      if (index >= ordered.length) return await operation();
      return await this.store.withSessionLock(ordered[index], () => acquire(index + 1));
    };
    return await acquire(0);
  }

  async reapExpired(id: string, now: number, retentionMs: number): Promise<void> {
    // Most records are unread. Avoid serial lock churn on every polling tick;
    // this is only a hint, and the authoritative timestamp is checked below.
    const cancelPath = join(this.store.jobDir(id), "cancel-requested");
    // A job its owner cancelled is never read. Its owner's cancel answers it instead.
    const candidate =
      (await this.store.readRetrieved(id)) ??
      ((await this.store.exists(cancelPath)) ? 0 : undefined);
    const hint = completionStep(
      { kind: "retention", phase: "retrieved" },
      { type: "retention-due", retrieved: candidate, now, retentionMs },
    );
    if (!hint.accepted) return;
    await this.withDestructiveLock(id, async () => {
      const record = await this.get(id);
      // This timestamp must be observed under the destructive lock, not reused from the hint.
      const retrieved =
        (await this.store.readRetrieved(id)) ??
        (record.result?.status === "cancelled" && (await this.store.exists(cancelPath))
          ? Date.parse(record.result.finishedAt)
          : undefined);
      const decision = completionStep(
        { kind: "retention", phase: "retrieved" },
        {
          type: "reap",
          retrieved,
          now,
          retentionMs,
          terminal: !!record.result,
          launch: !!record.launch,
          infrastructure: !!record.metadata.infrastructure,
          verification: !!record.metadata.verification,
          observed: !!record.metadata.observed,
          pane: !!record.metadata.pane,
        },
      );
      if (decision.effects.includes("reap")) await this.reapLocked(id);
    });
  }

  /** Session -> Job. */
  private async withDestructiveLock<T>(
    id: string,
    operation: () => Promise<T>,
    reserveSession = true,
  ): Promise<T> {
    const prior = await this.get(id, false);
    const acquire = () =>
      this.store.withJobLock(id, async () => {
        const current = await this.get(id, false);
        const admission = completionStep(
          { kind: "manager", phase: "locking" },
          {
            type: "owner-recheck",
            currentSession: current.metadata.sessionId,
            priorSession: prior.metadata.sessionId,
          },
        );
        if (!admission.accepted)
          throw new Error(`Background job ${id} changed owner during cleanup`);
        return await operation();
      });
    // Manual deletion must not block unrelated starts in the same session.
    const lock = completionStep(
      { kind: "manager", phase: "locking" },
      { type: "destructive-lock", reserveSession },
    );
    return lock.effects.includes("session-lock")
      ? await this.store.withSessionLock(prior.metadata.sessionId ?? "", acquire)
      : await acquire();
  }

  async reap(id: string, expectedSessionId?: string): Promise<void> {
    await this.store.sweepWatchedOutput(id);
    await this.awaitCancellation(id);
    await this.withDestructiveLock(
      id,
      async () => {
        if (expectedSessionId !== undefined) {
          const current = await this.get(id);
          const admission = completionStep(
            { kind: "manager", phase: "locking" },
            {
              type: "expected-owner",
              expectedSession: expectedSessionId,
              currentSession: current.metadata.sessionId,
            },
          );
          if (!admission.accepted)
            throw new Error(`Background job ${id} changed owner during reap`);
        }
        await this.reapLocked(id);
      },
      false,
    );
  }

  /** A reap issued alongside cancel waits for that cancel to finish instead of failing. */
  private async awaitCancellation(id: string, timeoutMs = 5000): Promise<void> {
    const cancelPath = join(this.store.jobDir(id), "cancel-requested");
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const result = await this.store.readResult(id).catch(() => undefined);
      const observation = completionStep(
        { kind: "manager", phase: "waiting" },
        { type: "cancellation-result", terminal: !!result },
      );
      if (!observation.effects.includes("probe-cancellation")) return;
      const wait = completionStep(
        { kind: "manager", phase: "waiting" },
        {
          type: "cancellation-wait",
          terminal: false,
          cancelling: await this.store.exists(cancelPath),
          now: Date.now(),
          deadline,
        },
      );
      if (!wait.effects.includes("wait")) return;
      await sleep(100);
    }
  }

  private async reapLocked(id: string): Promise<void> {
    const record = await this.get(id);
    const terminal = completionStep(
      { kind: "manager", phase: "checking" },
      { type: "manual-reap", record, cancelling: false },
    );
    if (!terminal.accepted) {
      const cancelling = await this.store.exists(join(this.store.jobDir(id), "cancel-requested"));
      const rejected = completionStep(
        { kind: "manager", phase: "checking" },
        { type: "manual-reap", record, cancelling },
      );
      throw new Error(
        rejected.reason === "still cancelling"
          ? `Background job ${id} is still being cancelled. Reap it again once it has stopped`
          : `Background job ${id} is still running. Cancel it before reaping`,
      );
    }
    const intent = await this.store.readRemovalIntent(id);
    const admission = completionStep(
      { kind: "manager", phase: "checking" },
      {
        type: "manual-reap",
        record,
        intent,
        receiptExpired: intent ? this.store.isRemovalReceiptExpired(intent) : false,
      },
    );
    if (admission.effects.includes("remove-record")) {
      await this.removeRecord(record);
      return;
    }
    const command = completionStep(
      { kind: "manager", phase: "checking" },
      { type: "command-recheck", running: !!(await this.commandProcess(id)) },
    );
    if (!command.accepted)
      throw new Error(`Background job ${id} command is still running. Cancel it first`);
    // A supervised adoption covered a job, not the pane: reaping leaves the pane and its shell.
    const cleanup = completionStep(
      { kind: "manager", phase: "closing" },
      { type: "pane-cleanup", record },
    );
    for (const effect of cleanup.effects) {
      if (effect === "release-pane")
        await releasePane(await resolveExecutable("tmux"), record.metadata.pane!);
      if (effect === "reap-pane")
        await reapPane(await resolveExecutable("tmux"), record.metadata.pane!);
      if (effect === "close-job-pane") await this.closeJobPane(record);
      if (effect === "end-read-lease") await this.endReadLease(id);
      if (effect === "remove-record") {
        try {
          await this.removeRecord(record);
        } catch (error) {
          if (!(await this.launchLandedSince(record))) throw error;
          // The starter wrote launch.json after the check. Check the job again with its launch.
          await this.reapLocked(id);
        }
      }
    }
  }

  /** Close a native viewer through launch.json or its backend's unpublished launch evidence. */
  private async closeJobPane(record: JobRecord): Promise<void> {
    const id = record.metadata.id;
    const decision = completionStep(
      { kind: "manager", phase: "closing" },
      {
        type: "close-pane",
        record,
        canReap: !!this.backend.reap,
        canReapUnpublished: !!this.backend.reapUnpublished,
      },
    );
    if (!decision.accepted) throw new Error("Backend does not support explicit pane reap");
    for (const effect of decision.effects) {
      if (effect === "reap-launch") await this.backend.reap!(id, record.launch!);
      if (effect === "reap-unpublished") await this.backend.reapUnpublished!(id);
    }
  }

  private async launchLandedSince(record: JobRecord): Promise<boolean> {
    const probe = completionStep(
      { kind: "manager", phase: "rechecking" },
      { type: "launch-probe", priorLaunch: record.launch },
    );
    if (!probe.effects.includes("read-launch")) return false;
    const launch = await this.store.readLaunch(record.metadata.id).catch(() => undefined);
    return completionStep(
      { kind: "manager", phase: "rechecking" },
      { type: "launch-recheck", priorLaunch: record.launch, currentLaunch: launch },
    ).effects.includes("retry-reap");
  }

  private async removeRecord(record: JobRecord): Promise<void> {
    const decision = completionStep(
      { kind: "manager", phase: "removing" },
      { type: "remove-record" },
    );
    if (decision.effects.includes("retain-watched-output"))
      retainWatchedOutput(this.store.root, record.metadata.id, record.metadata.sessionId);
    if (decision.effects.includes("remove-files"))
      await this.store.remove(record.metadata.id, {
        metadata: record.metadata,
        launch: record.launch,
        result: record.result,
      });
  }
}

/** In-process exclusion: enter/reserve run before callers' first await. */
export class ReapReservation {
  private state = cleanupInitial("admission");
  private nextOperation = 0;
  private resolveIdle?: () => void;
  private readonly interruptible = new Map<string, () => void>();

  get available(): boolean {
    return cleanupStep(this.state, { type: "available" }).accepted;
  }

  /** An interrupt callback marks routine work (the poll) that cleanup may stop early. */
  enter(interrupt?: () => void): () => void {
    const id = String(++this.nextOperation);
    this.state = requireCleanup(
      cleanupStep(this.state, {
        type: "enter",
        id,
        routine: !!interrupt,
      }),
    ).state;
    if (interrupt) this.interruptible.set(id, interrupt);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // The old callback set deduplicated equal callbacks and removed them on either release.
      for (const [key, callback] of this.interruptible)
        if (callback === interrupt) this.interruptible.delete(key);
      const decision = requireCleanup(cleanupStep(this.state, { type: "leave", id }));
      this.state = decision.state;
      if (decision.effect === "idle") this.resolveIdle?.();
    };
  }

  private interruptRoutineWork(ids: string[]): void {
    const callbacks = new Set(ids.map((id) => this.interruptible.get(id)));
    for (const interrupt of callbacks) {
      try {
        interrupt?.();
      } catch {
        /* Cleanup still waits for the operation to end. */
      }
    }
  }

  async prepare(
    cleanup: () => Promise<void>,
    timeoutMs = JOB_REAP_TIMEOUT_MS,
  ): Promise<() => void> {
    const prepared = requireCleanup(cleanupStep(this.state, { type: "prepare" }));
    this.state = prepared.state;
    let released = false;
    const idle = new Promise<void>((resolve) => {
      this.resolveIdle = resolve;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      if (!released) {
        released = true;
        this.state = requireCleanup(cleanupStep(this.state, { type: "release" })).state;
      }
    };
    try {
      this.interruptRoutineWork(prepared.ids);
      if (requireCleanup(cleanupStep(this.state, { type: "drain" })).effect === "wait-idle") {
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(new Error("Background job operations did not finish before cleanup deadline")),
            timeoutMs,
          );
        });
        await Promise.race([idle, timeout]);
      }
      if (timer !== undefined) clearTimeout(timer);
      this.resolveIdle = undefined;
      await cleanup();
      this.state = requireCleanup(cleanupStep(this.state, { type: "cleanup-complete" })).state;
      this.state = requireCleanup(cleanupStep(this.state, { type: "seal" })).state;
      return release;
    } catch (error) {
      this.state = requireCleanup(cleanupStep(this.state, { type: "failed" })).state;
      release();
      throw error;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.resolveIdle = undefined;
    }
  }
}

export async function withReapReservation<T>(
  reservation: ReapReservation,
  operation: () => Promise<T>,
): Promise<T> {
  const release = await reservation.prepare(async () => {});
  try {
    return await operation();
  } finally {
    release();
  }
}
