import { constants } from "node:fs";
import { renderPresentationConfig } from "../terminal/tmux.ts";
import { worktreeLock } from "../shared/worktree-lock.ts";
import { privateEvidenceDirectory } from "../shared/readonly-job-ancestry.ts";
import { step as completionStep } from "./completion-removal-machine.mjs";
import {
  initialState as initialReaderGate,
  step as readerGateStep,
  type State as ReaderGateState,
  type Event as ReaderGateEvent,
} from "./reader-gate-machine.ts";
import { ownerLockPath, takeOwnerLockAsync } from "../subagent/owner-lock.ts";
import { sweepWatchedOutput } from "./watch-output.mjs";
import { createHash, randomBytes } from "node:crypto";
const { hostname, machineId } = processIdentityEnvironment();
let delivery = {
  owner: { hostname, machineId, token: randomBytes(16).toString("hex") },
  locks: new Map<string, Promise<void>>(),
};
import { handoffRuntime, receiveRuntime } from "../shared/runtime-handoff.ts";
export function handoffJobDelivery(owner: object): void {
  handoffRuntime(owner, "job-delivery", delivery);
}
export function restoreJobDelivery(owner: object): Promise<boolean> {
  return receiveRuntime<typeof delivery>(owner, "job-delivery", (runtime) => {
    delivery = runtime;
  });
}
import { processStartToken } from "./tmux.ts";
import { validatePaneIdentity } from "./external-pane.ts";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { processIdentityEnvironment } from "../shared/process-identity.mjs";
import {
  JOB_ID_PATTERN,
  JOB_SCHEMA_VERSION,
  type JobLaunch,
  type JobMetadata,
  type JobProcess,
  type JobResult,
  type TmuxViewer,
} from "./types.ts";

import type { TerminalPresentation } from "../terminal/presentation.ts";

const MAX_JSON_BYTES = 128 * 1024;
const MAX_START_RESERVATIONS = 128;
const LOCK_WAIT_MS = 5_000;

type CompletionClaim = {
  version: 2;
  owner: typeof delivery.owner;
  sessionFile?: string;
};

const REMOVE_RETRIES = 5;
const REMOVE_RETRY_MS = 20;
const REMOVAL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE = /^(job-[0-9a-f]{24})\.removing-[0-9]+-[a-f0-9]{16}$/;

type ReaderGate = {
  state: ReaderGateState;
  idle?: () => void;
  waitingIdle?: () => void;
  open: (() => void)[];
  removeTail: Promise<void>;
};

const activeReaders = new Map<string, ReaderGate>();

type RemovalVerification = {
  metadata: JobMetadata;
  launch?: JobLaunch;
  result?: JobResult;
};

function matchesRemovalVerification(
  current: RemovalVerification,
  expected: RemovalVerification,
): boolean {
  return completionStep(
    { kind: "store", phase: "verification" },
    { type: "compare-verification", current, expected },
  ).value;
}

function object(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...required, ...optional]);
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new Error(`unknown field ${JSON.stringify(key)}`);
  }
  for (const key of required) {
    if (!(key in value)) throw new Error(`missing field ${JSON.stringify(key)}`);
  }
}

function string(value: unknown, label: string, maximum: number, empty = false): string {
  if (typeof value !== "string" || (!empty && value.length === 0)) {
    throw new Error(`${label} must be ${empty ? "a" : "a non-empty"} string`);
  }
  if (Buffer.byteLength(value, "utf8") > maximum) throw new Error(`${label} is oversized`);
  return value;
}

function integer(value: unknown, label: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum) {
    throw new Error(`${label} must be an integer >= ${minimum}`);
  }
  return value as number;
}

function iso(value: unknown, label: string): string {
  const text = string(value, label, 64);
  if (!Number.isFinite(Date.parse(text))) throw new Error(`${label} is not an ISO timestamp`);
  return text;
}

export function parseMetadata(value: unknown): JobMetadata {
  const data = object(value, "job metadata");
  exactKeys(
    data,
    ["schemaVersion", "id", "command", "cwd", "shell", "createdAt", "ownerPid"],
    [
      "name",
      "sessionId",
      "childId",
      "observed",
      "infrastructure",
      "verification",
      "pane",
      "ownerToken",
      "supervised",
    ],
  );
  if (data.schemaVersion !== JOB_SCHEMA_VERSION) throw new Error("unsupported job metadata schema");
  if (data.verification !== undefined && data.verification !== true)
    throw new Error("invalid verification job marker");
  const id = string(data.id, "job id", 64);
  if (!JOB_ID_PATTERN.test(id)) throw new Error("invalid job id");
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    id,
    ...(data.name === undefined ? {} : { name: string(data.name, "job name", 80) }),
    command: string(data.command, "job command", 32 * 1024),
    cwd: string(data.cwd, "job cwd", 4096),
    shell: string(data.shell, "job shell", 4096),
    createdAt: iso(data.createdAt, "job creation time"),
    ownerPid: integer(data.ownerPid, "owner pid", 1),
    ...(data.ownerToken === undefined
      ? {}
      : { ownerToken: string(data.ownerToken, "owner token", 256) }),
    ...(data.pane === undefined ? {} : { pane: validatePaneIdentity(data.pane) }),
    ...(data.sessionId === undefined
      ? {}
      : { sessionId: string(data.sessionId, "session id", 512) }),
    ...(data.childId === undefined ? {} : { childId: string(data.childId, "child id", 128) }),
    ...(data.observed === undefined ? {} : { observed: parseObserved(data.observed) }),
    ...(data.infrastructure === true ? { infrastructure: true } : {}),
    ...(data.verification === true ? { verification: true as const } : {}),
    ...(data.supervised === undefined ? {} : { supervised: parseSupervised(data.supervised) }),
  };
}

function parseSupervised(value: unknown): NonNullable<JobMetadata["supervised"]> {
  const data = object(value, "supervised job");
  exactKeys(data, ["sessionId", "requestId", "cwd"], ["signal"]);
  if (data.signal !== undefined && data.signal !== true)
    throw new Error("invalid supervisor signal support");
  return {
    sessionId: string(data.sessionId, "supervisor session id", 512),
    requestId: string(data.requestId, "supervisor request id", 64),
    cwd: string(data.cwd, "supervisor cwd", 4096),
    ...(data.signal === true ? { signal: true as const } : {}),
  };
}

function parseObserved(value: unknown): NonNullable<JobMetadata["observed"]> {
  const data = object(value, "observed job");
  exactKeys(data, ["pid", "startToken", "logPath", "logDevice", "logInode"], ["supervised"]);
  if (data.supervised !== undefined && data.supervised !== true)
    throw new Error("invalid observed log source");
  return {
    pid: integer(data.pid, "pid", 1),
    startToken: string(data.startToken, "start token", 256),
    logPath: string(data.logPath, "log path", 4096),
    logDevice: integer(data.logDevice, "log device"),
    logInode: integer(data.logInode, "log inode"),
    ...(data.supervised === true ? { supervised: true as const } : {}),
  };
}

export function parseLaunch(value: unknown): JobLaunch {
  const data = object(value, "job launch");
  exactKeys(
    data,
    ["schemaVersion", "launchedAt", "unit", "outputPath"],
    ["invocationId", "viewerSocketPath", "paneId", "presentation"],
  );
  if (data.schemaVersion !== JOB_SCHEMA_VERSION) throw new Error("unsupported job launch schema");
  const unit = string(data.unit, "systemd unit", 128);
  const outputPath = string(data.outputPath, "output path", 4096);
  const tmux: TmuxViewer =
    "viewerSocketPath" in data || "paneId" in data
      ? {
          viewerSocketPath: string(data.viewerSocketPath, "viewer socket path", 4096),
          paneId: string(data.paneId, "viewer pane id", 64),
        }
      : {};
  if (
    !/^pi-job-job-[0-9a-f]{24}\.service$/.test(unit) ||
    !outputPath.startsWith("/") ||
    (tmux.paneId && (!tmux.viewerSocketPath.startsWith("/") || !/^%[0-9]+$/.test(tmux.paneId)))
  )
    throw new Error("invalid systemd launch identity");
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    unit,
    ...(data.invocationId === undefined
      ? {}
      : { invocationId: string(data.invocationId, "systemd invocation", 32) }),
    outputPath,
    ...tmux,
    ...(data.presentation === undefined
      ? {}
      : { presentation: parsePresentation(data.presentation) }),
    launchedAt: iso(data.launchedAt, "launch time"),
  };
}

function parsePresentation(value: unknown): TerminalPresentation {
  const data = object(value, "job presentation");
  const socketPath = string(data.socketPath, "presentation socket path", 4096);
  if (!socketPath.startsWith("/")) throw new Error("invalid presentation socket path");
  if (data.backend === "tmux") {
    exactKeys(data, ["backend", "socketPath", "serverPid", "serverStartToken", "paneId"]);
    const paneId = string(data.paneId, "presentation pane id", 64);
    if (!/^%[0-9]+$/.test(paneId)) throw new Error("invalid presentation pane id");
    return {
      backend: "tmux",
      socketPath,
      serverPid: integer(data.serverPid, "presentation server pid", 1),
      serverStartToken: string(data.serverStartToken, "presentation server start token", 256),
      paneId,
    };
  }
  if (data.backend !== "hc") throw new Error("invalid presentation backend");
  exactKeys(data, ["backend", "socketPath", "address"], ["herdr"]);
  let herdr: Extract<TerminalPresentation, { backend: "hc" }>["herdr"];
  if (data.herdr !== undefined) {
    const ref = object(data.herdr, "Herdr viewer");
    exactKeys(ref, ["backend", "socketPath", "socketInode", "workspaceId", "tabId", "paneId"]);
    const socketPath = string(ref.socketPath, "Herdr socket path", 4096);
    const socketInode = string(ref.socketInode, "Herdr socket inode", 64);
    if (ref.backend !== "herdr" || !socketPath.startsWith("/") || !/^[0-9]+$/.test(socketInode))
      throw new Error("invalid Herdr viewer");
    herdr = {
      backend: "herdr",
      socketPath,
      socketInode,
      workspaceId: string(ref.workspaceId, "Herdr workspace id", 512),
      tabId: string(ref.tabId, "Herdr tab id", 512),
      paneId: string(ref.paneId, "Herdr pane id", 512),
    };
  }
  return {
    backend: "hc",
    socketPath,
    address: string(data.address, "hc address", 512),
    ...(herdr ? { herdr } : {}),
  };
}

export function parseProcess(value: unknown): JobProcess {
  const data = object(value, "job process");
  exactKeys(data, ["schemaVersion", "pid", "startToken", "startedAt"]);
  if (data.schemaVersion !== JOB_SCHEMA_VERSION) throw new Error("unsupported job process schema");
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    pid: integer(data.pid, "process pid", 1),
    startToken: string(data.startToken, "process start token", 256),
    startedAt: iso(data.startedAt, "process start time"),
  };
}

export function parseResult(value: unknown): JobResult {
  const data = object(value, "job result");
  exactKeys(
    data,
    ["schemaVersion", "status", "exitCode", "finishedAt"],
    ["signal", "reason", "output"],
  );
  if (data.schemaVersion !== JOB_SCHEMA_VERSION) throw new Error("unsupported job result schema");
  if (!["completed", "failed", "cancelled", "lost"].includes(String(data.status))) {
    throw new Error("invalid job result status");
  }
  if (data.exitCode !== null) integer(data.exitCode, "exit code", 0);
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    status: data.status as JobResult["status"],
    exitCode: data.exitCode as number | null,
    finishedAt: iso(data.finishedAt, "finish time"),
    ...(data.signal === undefined ? {} : { signal: string(data.signal, "signal", 32) }),
    ...(data.reason === undefined ? {} : { reason: string(data.reason, "reason", 1024, true) }),
    ...(data.output === undefined ? {} : { output: parseOutputTiming(data.output) }),
  };
}

function parseOutputTiming(value: unknown): NonNullable<JobResult["output"]> {
  const data = object(value, "job output timing");
  exactKeys(data, ["bytes", "finalSecondBytes", "durationMs"], []);
  return {
    bytes: integer(data.bytes, "output bytes", 0),
    finalSecondBytes: integer(data.finalSecondBytes, "final-second output bytes", 0),
    durationMs: integer(data.durationMs, "job duration", 0),
  };
}

async function readJson(path: string): Promise<unknown> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.mode & 0o077 || (process.getuid && info.uid !== process.getuid()))
      throw new Error(`${path} is not a private regular file`);
    if (info.size > MAX_JSON_BYTES) throw new Error(`${path} is oversized`);
    // Keep an overflow sentinel, but allocate only for this opened record's size.
    const bytes = Buffer.alloc(info.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    const after = await file.stat();
    if (bytesRead > MAX_JSON_BYTES) throw new Error(`${path} is oversized`);
    // publishResult links a candidate into place and then removes the candidate name. That
    // unlink lowers the link count and moves ctime without touching the content (#1353).
    const unlinkedOnly = after.nlink < info.nlink;
    if (
      bytesRead !== info.size ||
      after.size !== info.size ||
      after.mtimeMs !== info.mtimeMs ||
      (after.ctimeMs !== info.ctimeMs && !unlinkedOnly) ||
      after.mode & 0o077 ||
      (process.getuid && after.uid !== process.getuid())
    )
      throw new Error(`${path} changed during bounded read`);
    return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown;
  } finally {
    await file.close();
  }
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  // Every caller owns an initialized parent. Never recreate a removed job.
  const temporary = `${path}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function savedCompletion(
  sessionFile: string | undefined,
  id: string,
): Promise<boolean | undefined> {
  if (!sessionFile) return undefined;
  try {
    const contents = await readFile(sessionFile, "utf8");
    for (const line of contents.split("\n")) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (
        entry.type === "custom_message" &&
        entry.customType === "harness-state" &&
        Array.isArray(entry.details?.updates) &&
        entry.details.updates.some(
          (update: any) => update.kind === "job" && update.id === id && update.completion === true,
        )
      )
        return true;
      if (
        entry.type === "custom" &&
        entry.customType === "harness-state-receipt" &&
        ["delivered", "consumed"].includes(entry.data?.state) &&
        entry.data?.update?.kind === "job" &&
        entry.data.update.id === id &&
        entry.data.update.completion === true
      )
        return true;
    }
    return false;
  } catch {
    return undefined;
  }
}

export class JobStore {
  readonly root: string;
  readonly runtimeRoot: string;

  constructor(root: string, runtimeRoot?: string) {
    this.root = root;
    this.runtimeRoot = runtimeRoot ?? join(root, "runtime");
  }

  get jobsRoot(): string {
    return join(this.root, "jobs");
  }
  get socketPath(): string {
    return join(this.runtimeRoot, "tmux.sock");
  }
  get tmuxConfigPath(): string {
    return join(this.runtimeRoot, "tmux.conf");
  }

  jobDir(id: string): string {
    if (!JOB_ID_PATTERN.test(id)) throw new Error(`Invalid background job ID: ${id}`);
    return join(this.jobsRoot, id);
  }

  path(
    id: string,
    name:
      | "metadata.json"
      | "launch.json"
      | "process.json"
      | "result.json"
      | "command"
      | "environment"
      | "supervised-request.json"
      | "output.log"
      | "output-position.json"
      | "stdout.log"
      | "stderr.log"
      | "notified"
      | "delivery-claim.json"
      | "progress.json"
      | "retrieved-at"
      | "read-lease.json"
      | "terminal.json",
  ): string {
    return join(this.jobDir(id), name);
  }

  async initialize(maintenance = true): Promise<void> {
    await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
    await Promise.all([
      this.assertPrivateDirectory(this.root),
      this.assertPrivateDirectory(this.jobsRoot),
    ]);
    await this.initializeMembership();
    if (maintenance) {
      await this.cleanupPendingRemovals(await this.inventory());
      await this.sweepWatchedOutput();
    }
  }

  get ownersRoot(): string {
    return join(this.root, "owners");
  }

  ownerDirectory(sessionId: string): string {
    return join(this.ownersRoot, createHash("sha256").update(sessionId).digest("hex"));
  }

  private async addMembership(metadata: JobMetadata): Promise<void> {
    const directory = this.ownerDirectory(metadata.sessionId ?? "");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    privateEvidenceDirectory(directory);
    await writeAtomic(join(directory, metadata.id), true);
  }

  private async removeMembership(metadata: JobMetadata): Promise<void> {
    await rm(join(this.ownerDirectory(metadata.sessionId ?? ""), metadata.id), { force: true });
  }

  private async initializeMembership(): Promise<void> {
    const marker = join(this.ownersRoot, "ready.json");
    if (await this.exists(marker)) return;
    await this.withOwnedLock(".membership-lock", "membership", async () => {
      if (await this.exists(marker)) return;
      if ((await readdir(this.jobsRoot)).length || (await this.exists(this.ownersRoot)))
        throw new Error("Retained background jobs require the shared upgrade floor migration");
      await mkdir(this.ownersRoot, { mode: 0o700 });
      await writeAtomic(marker, true);
    });
  }

  /** The shared upgrade floor establishes quiescence before calling this migration. */
  async migrateMembership(): Promise<void> {
    await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
    await this.assertPrivateDirectory(this.root);
    await this.assertPrivateDirectory(this.jobsRoot);
    const marker = join(this.ownersRoot, "ready.json");
    if (await this.exists(marker)) return;
    await this.withOwnedLock(".membership-lock", "membership", async () => {
      if (await this.exists(marker)) return;
      await mkdir(this.ownersRoot, { recursive: true, mode: 0o700 });
      await this.assertPrivateDirectory(this.ownersRoot);
      const inventory = await this.inventory();
      for (const id of inventory.ids) {
        try {
          const metadata = await this.readMetadata(id);
          if (metadata.id !== id) throw new Error("Job membership identity changed");
          await this.addMembership(metadata);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          if (
            (await this.readLaunch(id)) ||
            (await this.readProcess(id)) ||
            (await this.readResult(id))
          )
            throw error;
        }
      }
      for (const [id, tombstones] of inventory.removals) {
        const intent = await this.readRemovalIntent(id);
        if (!intent) continue;
        await this.addMembership(intent.metadata);
        await writeAtomic(this.removalIntentPath(id), {
          ...intent,
          tombstones: [...new Set([...(intent.tombstones ?? []), ...tombstones])],
        });
      }
      await writeAtomic(marker, true);
    });
  }

  /** A committed namespace certifies completeness. Reads never build or repair membership. */
  async listOwnerIds(sessionId: string, proofs?: Set<string>): Promise<string[]> {
    const marker = join(this.ownersRoot, "ready.json");
    proofs?.add(this.ownersRoot).add(marker);
    privateEvidenceDirectory(this.ownersRoot);
    if ((await readJson(marker)) !== true) throw new Error("Job membership is unavailable");
    const directory = this.ownerDirectory(sessionId);
    proofs?.add(directory);
    try {
      privateEvidenceDirectory(directory);
      return (await readdir(directory)).filter((id) => JOB_ID_PATTERN.test(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async sweepWatchedOutput(id?: string): Promise<void> {
    await sweepWatchedOutput(
      this.root,
      async (id: string) => {
        if (await this.readResult(id)) return false;
        const process = await this.readProcess(id);
        if (!process) return false;
        try {
          return (await processStartToken(process.pid)) === process.startToken;
        } catch {
          return false;
        }
      },
      (id: string, operation: () => Promise<void>) => this.withJobLock(id, operation),
      id,
    );
  }

  async initializeRuntime(): Promise<void> {
    await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
    await this.assertPrivateDirectory(this.runtimeRoot);
    await writeFile(
      this.tmuxConfigPath,
      renderPresentationConfig({
        retainOnExit: true,
        exitFooter: "",
        historyLimit: 2000,
        status: false,
      }),
      { mode: 0o600 },
    );
  }

  private async assertPrivateDirectory(path: string): Promise<void> {
    const info = await lstat(path);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`${path} is not a directory`);
    if (process.getuid && info.uid !== process.getuid())
      throw new Error(`${path} is owned by another user`);
    if ((info.mode & 0o077) !== 0)
      throw new Error(`${path} must not be accessible by group or other users`);
  }

  async create(
    metadata: JobMetadata,
    command: string,
    environment: Buffer,
    supervisedRequest?: Record<string, unknown>,
  ): Promise<void> {
    const dir = this.jobDir(metadata.id);
    await this.addMembership(metadata);
    await mkdir(dir, { mode: 0o700 });
    try {
      await writeFile(this.path(metadata.id, "command"), command, { mode: 0o600, flag: "wx" });
      if (supervisedRequest)
        await writeFile(
          this.path(metadata.id, "supervised-request.json"),
          `${JSON.stringify(supervisedRequest)}\n`,
          { mode: 0o600, flag: "wx" },
        );
      await writeFile(this.path(metadata.id, "environment"), environment, {
        mode: 0o600,
        flag: "wx",
      });
      await writeAtomic(this.path(metadata.id, "metadata.json"), metadata);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      await this.removeMembership(metadata);
      throw error;
    }
  }

  async writeLaunch(id: string, launch: JobLaunch): Promise<void> {
    await writeAtomic(this.path(id, "launch.json"), launch);
  }

  async readMetadata(id: string): Promise<JobMetadata> {
    return parseMetadata(await readJson(this.path(id, "metadata.json")));
  }

  async readLaunch(id: string): Promise<JobLaunch | undefined> {
    try {
      return parseLaunch(await readJson(this.path(id, "launch.json")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async readProcess(id: string): Promise<JobProcess | undefined> {
    try {
      return parseProcess(await readJson(this.path(id, "process.json")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async readResult(id: string): Promise<JobResult | undefined> {
    try {
      return parseResult(await readJson(this.path(id, "result.json")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async publishResult(id: string, result: JobResult): Promise<boolean> {
    const target = this.path(id, "result.json");
    const temporary = `${target}.candidate-${process.pid}-${Math.random().toString(16).slice(2)}`;
    await writeFile(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600, flag: "wx" });
    try {
      await link(temporary, target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      await rm(temporary, { force: true });
    }
  }

  /**
   * The AgentSH read lease state of a supervised adopted log (see supervised-read.mjs). It holds
   * the lease token, so it stays in this private (0600) file and is never shown or logged.
   */
  async readReadLease(id: string): Promise<Record<string, unknown> | undefined> {
    try {
      const value = await readJson(this.path(id, "read-lease.json"));
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("Invalid read lease state");
      return value as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async writeReadLease(id: string, state: Record<string, unknown>): Promise<void> {
    await writeAtomic(this.path(id, "read-lease.json"), state);
  }

  async removeReadLease(id: string): Promise<void> {
    await rm(this.path(id, "read-lease.json"), { force: true });
  }

  async readStartReservations(): Promise<string[] | undefined> {
    try {
      const value = await readJson(join(this.root, ".start-reservations.json"));
      if (
        !Array.isArray(value) ||
        value.length > MAX_START_RESERVATIONS ||
        value.some((id) => typeof id !== "string" || !JOB_ID_PATTERN.test(id))
      )
        throw new Error("Invalid background-job start reservations");
      return [...new Set(value)];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async writeStartReservations(ids: string[]): Promise<void> {
    const unique = [...new Set(ids)];
    if (
      unique.length > MAX_START_RESERVATIONS ||
      unique.some((id) => !JOB_ID_PATTERN.test(id)) ||
      Buffer.byteLength(JSON.stringify(unique), "utf8") > MAX_JSON_BYTES
    )
      throw new Error("Background-job start reservations exceed their capacity");
    await writeAtomic(join(this.root, ".start-reservations.json"), unique);
  }

  async readProgress(id: string): Promise<import("./progress.ts").ProgressState | undefined> {
    try {
      return (await readJson(
        this.path(id, "progress.json"),
      )) as import("./progress.ts").ProgressState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async writeProgress(id: string, state: import("./progress.ts").ProgressState): Promise<void> {
    await writeAtomic(this.path(id, "progress.json"), state);
  }

  async readRetrieved(id: string): Promise<number | undefined> {
    try {
      const raw = await readFile(this.path(id, "retrieved-at"), "utf8");
      const value = Number(raw.trim());
      if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid retrieval timestamp");
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  /** Caller must hold the job lock from snapshot through this write. */
  async markRetrieved(id: string, at = Date.now()): Promise<void> {
    await writeAtomic(this.path(id, "retrieved-at"), at);
  }

  /** Cross-process exclusion for retention-wide maintenance. */
  async withRetentionLock<T>(
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return await this.withOwnedLock(".retention-lock", "retention", operation);
  }

  /** Serialize session creation, ownership transfer and cleanup across Pi processes. */
  async withSessionLock<T>(
    sessionId: string,
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const key = createHash("sha256").update(sessionId).digest("hex");
    return await this.withOwnedLockAt(
      join(this.jobsRoot, `.session-lock-${key}`),
      "session",
      operation,
    );
  }

  /** Serialize reads and destructive retention for one job across Pi processes. */
  async withJobLock<T>(
    id: string,
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    this.jobDir(id);
    return await this.withOwnedLockAt(join(this.jobsRoot, `.job-lock-${id}`), "job", operation);
  }

  async withPaneLock<T>(
    key: string,
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const hash = createHash("sha256").update(key).digest("hex");
    return await this.withOwnedLockAt(join(this.jobsRoot, `.pane-lock-${hash}`), "pane", operation);
  }

  async claimDelivery(
    id: string,
    sessionId: string,
    sessionFile: string | undefined,
  ): Promise<"send" | "retry later" | "already delivered"> {
    const owner = delivery.owner;
    return await this.withJobLock(id, async (assertOwned) => {
      const decide = (facts: Record<string, unknown>) =>
        completionStep(
          { kind: "completion", phase: "unclaimed" },
          {
            type: "claim",
            exists: true,
            notified: false,
            sameSession: true,
            valid: true,
            prior: false,
            ours: false,
            saved: undefined,
            dead: false,
            ...facts,
          },
        );
      const earlyResult = (facts: Record<string, unknown>) =>
        decide(facts).accepted ? ("already delivered" as const) : ("retry later" as const);
      try {
        await access(this.jobDir(id), constants.F_OK);
      } catch (error) {
        return earlyResult({
          exists: (error as NodeJS.ErrnoException).code === "ENOENT" ? false : "unknown",
        });
      }
      if (await this.isNotified(id)) return earlyResult({ notified: true });
      const metadata = await this.readMetadata(id);
      const sameSession = completionStep(
        { kind: "store", phase: "unclaimed" },
        { type: "claim-session", storedSession: metadata.sessionId, currentSession: sessionId },
      ).value;
      if (!sameSession) return earlyResult({ sameSession });
      let prior: CompletionClaim | undefined;
      try {
        const value = await readJson(this.path(id, "delivery-claim.json"));
        const valueCheck = completionStep(
          { kind: "store", phase: "unclaimed" },
          { type: "claim-value", value },
        );
        if (!valueCheck.value) return earlyResult({ valid: false });
        prior = value as CompletionClaim;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          return earlyResult({ valid: false });
      }
      const valid = completionStep(
        { kind: "store", phase: "unclaimed" },
        { type: "claim-validity", prior },
      ).value;
      let ours = false;
      let saved: boolean | undefined;
      let dead = false;
      const probe = completionStep(
        { kind: "store", phase: "unclaimed" },
        { type: "claim-probe", prior: !!prior, valid },
      );
      if (probe.effects.includes("read-saved-completion")) {
        ours = completionStep(
          { kind: "store", phase: "unclaimed" },
          { type: "compare-owner", prior: prior!.owner, current: owner },
        ).value;
        saved = await savedCompletion(prior!.sessionFile, id);
        const death = completionStep(
          { kind: "store", phase: "unclaimed" },
          { type: "claim-death-probe", saved, ours },
        );
        if (death.effects.includes("probe-owner-death"))
          dead = await this.deliveryOwnerIsDead(prior!.owner);
      }
      const decision = decide({ valid, prior: !!prior, ours, saved, dead });
      if (!decision.accepted) return "retry later";
      if (decision.effects.includes("mark-notified")) {
        await assertOwned();
        await this.markNotified(id);
        return "already delivered";
      }
      await this.holdDeliveryOwner();
      await assertOwned();
      await writeAtomic(this.path(id, "delivery-claim.json"), { version: 2, owner, sessionFile });
      return "send";
    });
  }

  async isNotified(id: string): Promise<boolean> {
    return await this.exists(this.path(id, "notified"));
  }

  /** True when marked, false when already marked, undefined when the job was reaped. */
  async markNotified(id: string): Promise<boolean | undefined> {
    let error: unknown;
    let errorCode: string | undefined;
    let succeeded = false;
    try {
      const handle = await open(this.path(id, "notified"), "wx", 0o600);
      await handle.close();
      succeeded = true;
    } catch (failure) {
      error = failure;
      errorCode = (failure as NodeJS.ErrnoException).code;
    }
    const decision = completionStep(
      { kind: "store", phase: "unclaimed" },
      { type: "notified-result", succeeded, errorCode },
    );
    if (!decision.accepted) throw error;
    return decision.value;
  }

  async listIds(): Promise<string[]> {
    await this.initialize(false);
    const entries = await readdir(this.jobsRoot, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && JOB_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  }

  /** Enumerate already-initialized retained jobs without creating/changing state. */
  async listIdsReadOnly(): Promise<string[]> {
    const entries = await readdir(this.jobsRoot, { withFileTypes: true });
    return entries
      .filter(
        (entry) =>
          entry.isDirectory() && !entry.isSymbolicLink() && JOB_ID_PATTERN.test(entry.name),
      )
      .map((entry) => entry.name);
  }

  private readerGate(id: string): ReaderGate {
    const key = this.path(id, "metadata.json");
    let gate = activeReaders.get(key);
    if (!gate) {
      gate = {
        state: initialReaderGate(),
        open: [],
        removeTail: Promise.resolve(),
      };
      activeReaders.set(key, gate);
    }
    return gate;
  }

  private stepReaderGate(id: string, gate: ReaderGate, event: ReaderGateEvent) {
    const result = readerGateStep(gate.state, event);
    if (!result.accepted) throw new Error("Invalid reader gate transition");
    gate.state = result.state;
    for (const effect of result.effects) {
      switch (effect) {
        case "wake-idle":
          gate.idle?.();
          break;
        case "wake-waiting-idle":
          gate.waitingIdle?.();
          break;
        case "wake-open":
          for (const open of gate.open.splice(0)) open();
          break;
        case "forget":
          activeReaders.delete(this.path(id, "metadata.json"));
      }
    }
    return result.effects;
  }

  async withReader<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const gate = this.readerGate(id);
    while (this.stepReaderGate(id, gate, { type: "reader-enter" }).includes("wait-open")) {
      try {
        await new Promise<void>((resolve) => gate.open.push(resolve));
      } finally {
        this.stepReaderGate(id, gate, { type: "reader-woke" });
      }
    }
    try {
      return await operation();
    } finally {
      this.stepReaderGate(id, gate, { type: "reader-leave" });
    }
  }

  private async withRemovalGate<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const gate = this.readerGate(id);
    let release!: () => void;
    const previous = gate.removeTail;
    const queued = this.stepReaderGate(id, gate, { type: "removal-enqueue" });
    if (queued.includes("append-tail")) {
      gate.removeTail = new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    await previous;
    const entered = this.stepReaderGate(id, gate, { type: "removal-enter" });
    try {
      if (entered.includes("wait-readers")) {
        await new Promise<void>((resolve) => {
          gate.idle = resolve;
        });
      }
      return await operation();
    } finally {
      const left = this.stepReaderGate(id, gate, { type: "removal-leave" });
      if (left.includes("wait-waiters")) {
        await new Promise<void>((resolve) => {
          gate.waitingIdle = resolve;
        });
        const drained = this.stepReaderGate(id, gate, { type: "waiters-drained" });
        if (drained.includes("wait-readers")) {
          await new Promise<void>((resolve) => {
            gate.idle = resolve;
          });
        }
      }
      const released = this.stepReaderGate(id, gate, { type: "removal-release" });
      if (released.includes("release-tail")) release();
    }
  }

  removalIntentPath(id: string): string {
    this.jobDir(id);
    return join(this.jobsRoot, `.${id}.removal.json`);
  }

  /** One complete host discovery. Recovery below only opens known paths. */
  async inventory(): Promise<{ ids: string[]; removals: Map<string, string[]> }> {
    const ids: string[] = [];
    const removals = new Map<string, string[]>();
    const entries = await readdir(this.jobsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && JOB_ID_PATTERN.test(entry.name)) ids.push(entry.name);
      const intent = /^\.(job-[0-9a-f]{24})\.removal\.json$/.exec(entry.name);
      const tombstone = TOMBSTONE.exec(entry.name);
      const id = intent?.[1] ?? tombstone?.[1];
      if (id) {
        const paths = removals.get(id) ?? [];
        if (tombstone) paths.push(entry.name);
        removals.set(id, paths);
      }
    }
    return { ids, removals };
  }

  async cleanupPendingRemovals(
    inventory: Awaited<ReturnType<JobStore["inventory"]>>,
  ): Promise<void> {
    for (const [id, tombstones] of inventory.removals) {
      try {
        await this.withRemovalLock(id, async () => {
          const intent = await this.readRemovalIntent(id);
          if (!intent) return;
          // Observe the source before opening the durable rename targets.
          const sourceRemains = await this.exists(this.jobDir(id));
          const paths = [...new Set([...(intent.tombstones ?? []), ...tombstones])];
          let complete = true;
          for (const path of paths)
            complete = (await this.removeTree(join(this.jobsRoot, path))) && complete;
          const recovery = completionStep(
            { kind: "removal", phase: "decided" },
            {
              type: "recovery",
              complete,
              sourceRemains,
              tombstoneRemains: !complete,
              cleanedAt: intent.cleanedAt,
              now: Date.now(),
              receiptTtl: REMOVAL_RECEIPT_TTL_MS,
              reapVerified: !!intent.reapVerified,
            },
          );
          for (const effect of recovery.effects) {
            if (effect === "write-receipt")
              await writeAtomic(this.removalIntentPath(id), { ...intent, cleanedAt: Date.now() });
            if (effect === "remove-intent") {
              await this.removeMembership(intent.metadata);
              await rm(this.removalIntentPath(id), { force: true });
            }
          }
        });
      } catch {
        /* Keep the durable intent and its exact targets for the next maintenance pass. */
      }
    }
  }

  private async withRemovalLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    return await this.withOwnedLockAt(
      join(this.jobsRoot, `.removal-lock-${id}`),
      "removal",
      operation,
    );
  }

  isRemovalReceiptExpired(intent: { cleanedAt?: number }): boolean {
    return (
      completionStep(
        { kind: "removal", phase: "receipt" },
        {
          type: "recovery",
          complete: true,
          sourceRemains: false,
          tombstoneRemains: false,
          cleanedAt: intent.cleanedAt,
          now: Date.now(),
          receiptTtl: REMOVAL_RECEIPT_TTL_MS,
          reapVerified: false,
        },
      ).state.phase === "expired"
    );
  }

  async readRemovalIntent(id: string): Promise<
    | {
        metadata: JobMetadata;
        launch?: JobLaunch;
        result?: JobResult;
        reapVerified?: true;
        cleanedAt?: number;
        tombstones?: string[];
      }
    | undefined
  > {
    try {
      const raw = object(await readJson(this.removalIntentPath(id)), "job removal intent");
      exactKeys(raw, ["metadata"], ["launch", "result", "reapVerified", "cleanedAt", "tombstones"]);
      const tombstones = raw.tombstones;
      if (
        tombstones !== undefined &&
        (!Array.isArray(tombstones) ||
          tombstones.some((name) => typeof name !== "string" || TOMBSTONE.exec(name)?.[1] !== id))
      )
        throw new Error("Invalid job removal targets");
      const metadata = parseMetadata(raw.metadata);
      const result = raw.result === undefined ? undefined : parseResult(raw.result);
      const launch = raw.launch === undefined ? undefined : parseLaunch(raw.launch);
      if (raw.reapVerified !== undefined && raw.reapVerified !== true)
        throw new Error("Invalid reap authorization in removal intent");
      const cleanedAt =
        raw.cleanedAt === undefined ? undefined : integer(raw.cleanedAt, "cleanup time", 1);
      if (metadata.id !== id) throw new Error("job removal intent ID mismatch");
      return {
        metadata,
        ...(launch ? { launch } : {}),
        ...(result ? { result } : {}),
        ...(raw.reapVerified === true ? { reapVerified: true as const } : {}),
        ...(cleanedAt === undefined ? {} : { cleanedAt }),
        ...(tombstones === undefined ? {} : { tombstones: tombstones as string[] }),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async remove(id: string, verification?: RemovalVerification): Promise<void> {
    await this.withRemovalGate(id, () =>
      this.withRemovalLock(id, () => this.removeLocked(id, verification)),
    );
  }

  private async removeLocked(id: string, verification?: RemovalVerification): Promise<void> {
    const source = this.jobDir(id);
    const intentPath = this.removalIntentPath(id);
    let intent = await this.readRemovalIntent(id);
    if (intent) {
      const inspection = completionStep(
        { kind: "store", phase: "intent" },
        {
          type: "inspect-intent",
          cleaned: intent.cleanedAt !== undefined,
          sourceExists: await this.exists(source),
        },
      );
      if (inspection.effects.includes("remove-intent")) {
        if (inspection.state.phase === "done") await this.removeMembership(intent.metadata);
        await rm(intentPath, { force: true });
        if (inspection.state.phase === "done") return;
        intent = undefined;
      }
    }
    const admitIntent = () =>
      completionStep(
        { kind: "store", phase: "intent" },
        { type: "intent-admission", intent: !!intent, verification: !!verification },
      );
    if (admitIntent().effects.includes("verify-intent")) {
      const admittedIntent = intent!;
      const verificationDecision = completionStep(
        { kind: "store", phase: "intent" },
        {
          type: "verify-intent",
          matches: matchesRemovalVerification(admittedIntent, verification!),
          reapVerified: !!admittedIntent.reapVerified,
        },
      );
      if (verificationDecision.effects.includes("remove-intent")) {
        await rm(intentPath, { force: true });
        intent = undefined;
      } else if (verificationDecision.effects.includes("upgrade-intent")) {
        intent = { ...admittedIntent, reapVerified: true };
        await writeAtomic(intentPath, intent);
      }
    }
    if (admitIntent().effects.includes("create-intent")) {
      const metadata = await this.readMetadata(id);
      const result = await this.readResult(id);
      const launch = await this.readLaunch(id);
      if (verification) {
        const decision = completionStep(
          { kind: "store", phase: "snapshot" },
          {
            type: "verify-snapshot",
            matches: matchesRemovalVerification({ metadata, launch, result }, verification),
          },
        );
        if (!decision.accepted) throw new Error(`Background job ${id} changed during cleanup`);
      }
      intent = {
        metadata,
        ...(launch ? { launch } : {}),
        ...(result ? { result } : {}),
        ...(verification ? { reapVerified: true as const } : {}),
      };
      await writeAtomic(intentPath, intent);
    }

    const renameDecision = completionStep(
      { kind: "store", phase: "intent-written" },
      { type: "rename-source", sourceExists: await this.exists(source) },
    );
    if (renameDecision.effects.includes("rename-source")) {
      const target = `${id}.removing-${process.pid}-${randomBytes(8).toString("hex")}`;
      intent = { ...intent!, tombstones: [...(intent?.tombstones ?? []), target] };
      await writeAtomic(intentPath, intent);
      await rename(source, join(this.jobsRoot, target));
    }
    let complete = true;
    for (const name of intent!.tombstones ?? []) {
      if (!(await this.removeTree(join(this.jobsRoot, name)))) {
        complete = false;
        break;
      }
    }
    const deleted = completionStep(
      { kind: "store", phase: "renamed" },
      { type: "delete-tombstones", complete },
    );
    if (deleted.effects.includes("remove-intent")) {
      await this.removeMembership(intent!.metadata);
      await rm(intentPath, { force: true });
    }
  }

  protected async removeOnce(path: string): Promise<void> {
    await rm(path, { recursive: true, force: true });
  }

  protected async removeTree(path: string): Promise<boolean> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.removeOnce(path);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const decision = completionStep(
          { kind: "store", phase: "remove-tree" },
          { type: "remove-tree-failure", code, attempt, maxRetries: REMOVE_RETRIES },
        );
        if (!decision.accepted) throw error;
        if (decision.state.phase === "removed") return true;
        if (decision.state.phase === "incomplete") return false;
        await new Promise((resolve) => setTimeout(resolve, REMOVE_RETRY_MS * (attempt + 1)));
      }
    }
  }

  async replaceMetadata(metadata: JobMetadata): Promise<void> {
    const valid = parseMetadata(metadata);
    const prior = await this.readMetadata(valid.id);
    await this.addMembership(valid);
    await writeAtomic(this.path(valid.id, "metadata.json"), valid);
    if (prior.sessionId !== valid.sessionId) await this.removeMembership(prior);
  }

  async withLock<T>(operation: (assertOwned: () => Promise<void>) => Promise<T>): Promise<T> {
    await this.initialize(false);
    return await this.withOwnedLock(".lock", "state", operation);
  }

  async withRuntimeLock<T>(
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    await this.initialize(false);
    return await this.withOwnedLock(".runtime-lock", "runtime", operation);
  }

  private async withOwnedLock<T>(
    lockName: string,
    label: "state" | "retention" | "runtime" | "membership",
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return await this.withOwnedLockAt(join(this.root, lockName), label, operation);
  }

  private async withOwnedLockAt<T>(
    lock: string,
    label:
      | "state"
      | "retention"
      | "runtime"
      | "membership"
      | "session"
      | "job"
      | "pane"
      | "removal",
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    await mkdir(dirname(lock), { recursive: true, mode: 0o700 });
    const release = await worktreeLock(lock, { waitMs: LOCK_WAIT_MS });
    if (!release)
      throw new Error(`Timed out acquiring the background-job ${label} lock at ${lock}`);
    try {
      await release.assertOwned();
      try {
        const result = await operation(release.assertOwned);
        await release.assertOwned();
        return result;
      } catch (error) {
        await release.assertOwned();
        throw error;
      }
    } finally {
      try {
        await release.assertOwned();
      } finally {
        await release();
      }
    }
  }

  private async deliveryLockRoot(): Promise<string> {
    const runtime = process.env.XDG_RUNTIME_DIR;
    if (!runtime || !isAbsolute(runtime))
      throw new Error("Background-job delivery needs an absolute XDG_RUNTIME_DIR");
    await this.assertPrivateDirectory(runtime);
    const canonicalRoot = await realpath(this.root);
    const key = createHash("sha256")
      .update(JSON.stringify([canonicalRoot, delivery.owner.hostname, delivery.owner.machineId]))
      .digest("hex");
    const root = join(runtime, `pi-job-delivery-${process.getuid!()}-${key}`);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await this.assertPrivateDirectory(root);
    return root;
  }

  private async holdDeliveryOwner(): Promise<void> {
    const root = await this.deliveryLockRoot();
    let held = delivery.locks.get(root);
    if (!held) {
      held = (async () => {
        if (!delivery.owner.machineId || !delivery.owner.hostname)
          throw new Error("Background-job delivery needs a host identity");
        const release = await takeOwnerLockAsync(ownerLockPath(root, delivery.owner.token));
        if (!release) throw new Error("Background-job delivery owner lock is already held");
        // This descriptor belongs to the Pi process, including across runtime reloads.
      })();
      delivery.locks.set(root, held);
    }
    await held;
  }

  private async deliveryOwnerIsDead(owner: CompletionClaim["owner"]): Promise<boolean> {
    if (owner.machineId !== delivery.owner.machineId || owner.hostname !== delivery.owner.hostname)
      return false;
    const root = await this.deliveryLockRoot();
    const release = await takeOwnerLockAsync(ownerLockPath(root, owner.token));
    release?.();
    return !!release;
  }

  async exists(path: string): Promise<boolean> {
    try {
      await access(path, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }
}

export async function migrateBackgroundJobMembership(root: string): Promise<void> {
  await new JobStore(root).migrateMembership();
}
