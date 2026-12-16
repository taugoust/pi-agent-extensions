import { constants } from "node:fs";
import { step as completionStep } from "./completion-removal-machine.mjs";
import {
  initialState as initialReaderGate,
  step as readerGateStep,
  type State as ReaderGateState,
  type Event as ReaderGateEvent,
} from "./reader-gate-machine.ts";
import {
  step as lockStep,
  ownerIsDead,
  type State as LockState,
  type OwnerProof,
} from "./owned-lock-machine.ts";
import { sweepWatchedOutput } from "./watch-output.mjs";
import { createHash, randomBytes } from "node:crypto";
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
  rename,
  rm,
  rmdir,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { constants as osConstants } from "node:os";
import { processIdentityEnvironment } from "../shared/process-identity.mjs";
import {
  JOB_ID_PATTERN,
  JOB_SCHEMA_VERSION,
  type JobLaunch,
  type JobMetadata,
  type JobProcess,
  type JobResult,
} from "./types.ts";

const MAX_JSON_BYTES = 128 * 1024;
const MAX_START_RESERVATIONS = 128;
const LOCK_WAIT_MS = 5_000;
const LOCK_EMPTY_STALE_MS = 30_000;
const RETIRED_LOCK_SWEEP_INTERVAL_MS = 60_000;
const CANDIDATE_SWEEP_INTERVAL_MS = 60_000;
// Waiters give up after LOCK_WAIT_MS; anything this old has no live waiter.
const CANDIDATE_STALE_MS = 10 * 60_000;
const LOCK_CANDIDATE_PATTERN = /^\.[A-Za-z0-9._-]*lock[A-Za-z0-9._-]*-candidate-([a-f0-9]{32})$/;
const LOCK_OWNER_PATTERN = /^owner-[a-f0-9]{32}$/;
const LOCK_RETIRED_PATTERN =
  /^\.(?:lock|retention-lock|runtime-lock|job-lock|session-lock|pane-lock)-retired-[a-f0-9]{32}$/;

function isLockContention(error: unknown): boolean {
  const failure = error as NodeJS.ErrnoException;
  const staleErrno = osConstants.errno.ESTALE;
  return (
    ["EEXIST", "ENOTEMPTY", "ENOENT", "ESTALE"].includes(failure.code ?? "") ||
    (typeof staleErrno === "number" &&
      (failure.errno === -staleErrno || failure.errno === staleErrno))
  );
}

type CompletionClaim = {
  version: 1;
  owner: LockOwner;
  sessionFile?: string;
};

type LockOwner = {
  hostname: string;
  machineId: string;
  bootId: string;
  pidNamespace: string;
  pid: number;
  startToken: string;
  token: string;
  createdAt: number;
};

function validLockOwner(value: unknown, token: string): value is LockOwner {
  const owner = value as Partial<LockOwner> | undefined;
  return (
    !!owner &&
    typeof owner.hostname === "string" &&
    !!owner.hostname.trim() &&
    typeof owner.machineId === "string" &&
    !!owner.machineId.trim() &&
    Number.isSafeInteger(owner.pid) &&
    owner.pid! >= 1 &&
    owner.token === token &&
    typeof owner.startToken === "string" &&
    !!owner.startToken &&
    typeof owner.bootId === "string" &&
    !!owner.bootId.trim() &&
    typeof owner.pidNamespace === "string" &&
    !!owner.pidNamespace.trim() &&
    Number.isSafeInteger(owner.createdAt)
  );
}

function parseJson(contents: string): unknown {
  try {
    return JSON.parse(contents);
  } catch {
    return undefined;
  }
}

const REMOVE_RETRIES = 5;
const REMOVE_RETRY_MS = 20;
const REMOVAL_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
const TOMBSTONE = /^(job-[0-9a-f]{24})\.removing-[0-9]+(?:-[a-f0-9]{16})?$/;

type ReaderGate = {
  state: ReaderGateState;
  idle?: () => void;
  waitingIdle?: () => void;
  open: (() => void)[];
  removeTail: Promise<void>;
};

const activeReaders = new Map<string, ReaderGate>();
const retiredLockSweeps = new Map<string, number>();
const candidateSweeps = new Map<string, number>();

type RemovalVerification = {
  metadata: JobMetadata;
  launch?: JobLaunch;
  result?: JobResult;
};

/** True for a `<id>.removing-<pid>[-<nonce>]` directory left by an interrupted removal. */
function isTombstoneOf(id: string, name: string): boolean {
  return TOMBSTONE.exec(name)?.[1] === id;
}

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
    ["schemaVersion", "launchedAt"],
    [
      "windowId",
      "paneId",
      "panePid",
      "paneStartToken",
      "socketPath",
      "sessionId",
      "serverPid",
      "serverStartToken",
      "ownershipToken",
      "unit",
      "outputPath",
      "viewerSocketPath",
    ],
  );
  if (data.unit !== undefined) {
    const unit = string(data.unit, "systemd unit", 128);
    const outputPath = string(data.outputPath, "output path", 4096);
    const viewerSocketPath = string(data.viewerSocketPath, "viewer socket path", 4096);
    const paneId = string(data.paneId, "viewer pane id", 64);
    if (
      !/^pi-job-job-[0-9a-f]{24}\\.service$/.test(unit) ||
      !outputPath.startsWith("/") ||
      !viewerSocketPath.startsWith("/") ||
      !/^%[0-9]+$/.test(paneId)
    )
      throw new Error("invalid systemd launch identity");
    return {
      schemaVersion: JOB_SCHEMA_VERSION,
      unit,
      outputPath,
      viewerSocketPath,
      paneId,
      launchedAt: iso(data.launchedAt, "launch time"),
    };
  }
  if (
    data.socketPath === undefined &&
    ["sessionId", "serverPid", "serverStartToken", "ownershipToken"].some(
      (key) => data[key] !== undefined,
    )
  )
    throw new Error("Incomplete saved tmux placement");
  const placement =
    data.socketPath === undefined
      ? {}
      : {
          socketPath: string(data.socketPath, "socket path", 4096),
          sessionId: string(data.sessionId, "tmux session id", 64),
          serverPid: integer(data.serverPid, "tmux server pid", 1),
          serverStartToken: string(data.serverStartToken, "server start token", 256),
          ownershipToken: string(data.ownershipToken, "ownership token", 64),
        };
  if (
    data.socketPath !== undefined &&
    (!String(data.socketPath).startsWith("/") ||
      String(data.socketPath).includes("\0") ||
      !/^\$[0-9]+$/.test(String(data.sessionId)) ||
      !/^[a-f0-9]{32}$/.test(String(data.ownershipToken)))
  )
    throw new Error("Invalid saved tmux placement");
  if (data.schemaVersion !== JOB_SCHEMA_VERSION) throw new Error("unsupported job launch schema");
  const windowId = string(data.windowId, "window id", 64);
  const paneId = string(data.paneId, "pane id", 64);
  if (!/^@[0-9]+$/.test(windowId) || !/^%[0-9]+$/.test(paneId))
    throw new Error("invalid tmux identity");
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    ...placement,
    windowId,
    paneId,
    panePid: integer(data.panePid, "pane pid", 1),
    paneStartToken: string(data.paneStartToken, "pane start token", 256),
    launchedAt: iso(data.launchedAt, "launch time"),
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
    const bytes = Buffer.alloc(MAX_JSON_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_JSON_BYTES) throw new Error(`${path} is oversized`);
    return JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as unknown;
  } finally {
    await file.close();
  }
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  // Every caller owns an initialized parent. Never recreate a job removed by an old controller.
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
  readonly runtimeRoot: string;

  constructor(
    readonly root: string,
    runtimeRoot?: string,
  ) {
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
      | "result.lock"
      | "command"
      | "environment"
      | "supervised-request.json"
      | "output.log"
      | "output-position.json"
      | "stdout.log"
      | "stderr.log"
      | "notified"
      | "delivery-claim.json"
      | "retrieved-at"
      | "read-lease.json"
      | "terminal.json",
  ): string {
    return join(this.jobDir(id), name);
  }

  async initialize(): Promise<void> {
    await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
    await Promise.all([
      this.assertPrivateDirectory(this.root),
      this.assertPrivateDirectory(this.jobsRoot),
    ]);
    await this.cleanupPendingRemovals();
    await this.cleanupLegacyRemovals();
    await this.sweepWatchedOutput();
  }

  async sweepWatchedOutput(): Promise<void> {
    await sweepWatchedOutput(
      this.root,
      async (id: string) => {
        if (await this.readResult(id)) return false;
        const process = await this.readProcess(id);
        const launch = process ? undefined : await this.readLaunch(id);
        const pid = process?.pid ?? launch?.panePid;
        const token = process?.startToken ?? launch?.paneStartToken;
        if (!pid || !token) return false;
        try {
          return (await processStartToken(pid)) === token;
        } catch {
          return false;
        }
      },
      (id: string, operation: () => Promise<void>) => this.withJobLock(id, operation),
    );
  }

  async initializeRuntime(): Promise<void> {
    await mkdir(this.runtimeRoot, { recursive: true, mode: 0o700 });
    await this.assertPrivateDirectory(this.runtimeRoot);
    await writeFile(
      this.tmuxConfigPath,
      "set-option -g @pi_background_server v1\nset-option -g remain-on-exit on\nset-option -g " +
        "remain-on-exit-format ''\nset-option -g history-limit 2000\nset-option -g status off\n",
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

  /** Legacy cross-process exclusion for retention-wide maintenance.
   * Publish a nonempty lock directory atomically. Never steal a live owner's
   * lock based on age (a paused process may still be inside its critical section).
   */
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
    const root = globalThis as { __paeJobDeliveryTokenV1?: string };
    const token = (root.__paeJobDeliveryTokenV1 ??= randomBytes(16).toString("hex"));
    const owner = await this.createLockOwner();
    owner.token = token;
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
          dead = await this.lockOwnerIsDead(JSON.stringify(prior!.owner), prior!.owner.token);
      }
      const decision = decide({ valid, prior: !!prior, ours, saved, dead });
      if (!decision.accepted) return "retry later";
      if (decision.effects.includes("mark-notified")) {
        await assertOwned();
        await this.markNotified(id);
        return "already delivered";
      }
      await assertOwned();
      await writeAtomic(this.path(id, "delivery-claim.json"), { version: 1, owner, sessionFile });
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
    await this.initialize();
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

  private removalIntentPath(id: string): string {
    this.jobDir(id);
    return join(this.jobsRoot, `.${id}.removal.json`);
  }

  private async cleanupPendingRemovals(): Promise<void> {
    const entries = await readdir(this.jobsRoot);
    for (const name of entries) {
      const match = /^\.(job-[0-9a-f]{24})\.removal\.json$/.exec(name);
      if (!match) continue;
      const id = match[1];
      let intent: Awaited<ReturnType<JobStore["readRemovalIntent"]>>;
      try {
        intent = await this.readRemovalIntent(id);
      } catch {
        continue;
      }
      if (!intent) continue;
      try {
        // If the source vanished, its rename has completed; list tombstones afterward.
        const sourceExistsBeforeListing = await this.exists(this.jobDir(id));
        const entriesAfterSourceCheck = await readdir(this.jobsRoot);
        const currentEntries = sourceExistsBeforeListing
          ? entriesAfterSourceCheck
          : await readdir(this.jobsRoot);
        const leftovers = currentEntries.filter((entry) => isTombstoneOf(id, entry));
        let complete = true;
        for (const leftover of leftovers) {
          try {
            complete = (await this.removeTree(join(this.jobsRoot, leftover))) && complete;
          } catch {
            complete = false;
          }
        }
        const sourceRemains = await this.exists(this.jobDir(id));
        const remainingEntries = sourceRemains ? [] : await readdir(this.jobsRoot);
        const tombstoneRemains = remainingEntries.some((entry) => isTombstoneOf(id, entry));
        // Read again after deletion. Another reaper may have completed meanwhile.
        const current = await this.readRemovalIntent(id);
        if (!current) continue;
        const recovery = completionStep(
          { kind: "removal", phase: "decided" },
          {
            type: "recovery",
            complete,
            sourceRemains,
            tombstoneRemains,
            cleanedAt: current.cleanedAt,
            now: Date.now(),
            receiptTtl: REMOVAL_RECEIPT_TTL_MS,
            reapVerified: !!current.reapVerified,
          },
        );
        for (const effect of recovery.effects) {
          if (effect === "write-receipt")
            await writeAtomic(this.removalIntentPath(id), { ...current, cleanedAt: Date.now() });
          if (effect === "remove-intent") await rm(this.removalIntentPath(id), { force: true });
        }
      } catch {
        /* Keep this intent and tombstone for a later cleanup attempt. */
      }
    }
  }

  private async cleanupLegacyRemovals(): Promise<void> {
    const entries = await readdir(this.jobsRoot, { withFileTypes: true });
    for (const entry of entries) {
      const intentId = TOMBSTONE.exec(entry.name)?.[1];
      const decision = completionStep(
        { kind: "store", phase: "legacy-scan" },
        {
          type: "legacy-removal-candidate",
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isSymlink: entry.isSymbolicLink(),
          hasIntent: intentId ? await this.exists(this.removalIntentPath(intentId)) : false,
        },
      );
      if (!decision.effects.includes("remove-legacy")) continue;
      try {
        await this.removeTree(join(this.jobsRoot, entry.name));
      } catch {
        /* An inaccessible legacy tombstone must not block unrelated jobs. */
      }
    }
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
      }
    | undefined
  > {
    try {
      const raw = object(await readJson(this.removalIntentPath(id)), "job removal intent");
      exactKeys(raw, ["metadata"], ["launch", "result", "reapVerified", "cleanedAt"]);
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
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async remove(id: string, verification?: RemovalVerification): Promise<void> {
    await this.withRemovalGate(id, () => this.removeLocked(id, verification));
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
      const verificationDecision = completionStep(
        { kind: "store", phase: "intent" },
        {
          type: "verify-intent",
          matches: matchesRemovalVerification(intent!, verification!),
          reapVerified: !!intent!.reapVerified,
        },
      );
      if (verificationDecision.effects.includes("remove-intent")) {
        await rm(intentPath, { force: true });
        intent = undefined;
      } else if (verificationDecision.effects.includes("upgrade-intent")) {
        intent = { ...intent, reapVerified: true };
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

    const target = `${source}.removing-${process.pid}-${randomBytes(8).toString("hex")}`;
    const renameDecision = completionStep(
      { kind: "store", phase: "intent-written" },
      { type: "rename-source", sourceExists: await this.exists(source) },
    );
    if (renameDecision.effects.includes("rename-source")) await rename(source, target);
    const leftovers = (await readdir(this.jobsRoot)).filter((name) => isTombstoneOf(id, name));
    let complete = true;
    for (const name of leftovers) {
      if (!(await this.removeTree(join(this.jobsRoot, name)))) {
        complete = false;
        break;
      }
    }
    const deleted = completionStep(
      { kind: "store", phase: "renamed" },
      { type: "delete-tombstones", complete },
    );
    if (deleted.effects.includes("remove-intent")) await rm(intentPath, { force: true });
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
    await writeAtomic(this.path(valid.id, "metadata.json"), valid);
  }

  async withLock<T>(operation: (assertOwned: () => Promise<void>) => Promise<T>): Promise<T> {
    await this.initialize();
    return await this.withOwnedLock(".lock", "state", operation);
  }

  async tryWithStateLock<T>(
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<{ acquired: boolean; value?: T }> {
    try {
      await this.assertPrivateDirectory(this.root);
      await this.assertPrivateDirectory(this.jobsRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { acquired: false };
      throw error;
    }
    const lock = join(this.root, ".lock");
    const owner = await this.createLockOwner();
    const ownerName = `owner-${owner.token}`;
    const ownerPath = join(lock, ownerName);
    const candidate = join(this.root, `.lock-candidate-${owner.token}`);
    let acquired = false;
    try {
      await mkdir(candidate, { mode: 0o700 });
      await writeFile(join(candidate, ownerName), `${JSON.stringify(owner)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      try {
        await lstat(lock);
        return { acquired: false };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      try {
        await rename(candidate, lock);
        acquired = true;
      } catch (error) {
        if (isLockContention(error)) return { acquired: false };
        throw error;
      }
      const assertOwned = async () => {
        if (!(await this.hasLockOwner(ownerPath, owner)))
          throw new Error("Background-job state lock ownership lost");
      };
      await assertOwned();
      const value = await operation(assertOwned);
      await assertOwned();
      return { acquired: true, value };
    } finally {
      try {
        if (acquired) {
          if (
            !(await this.hasLockOwner(ownerPath, owner)) ||
            !(await this.retireLockOwner(lock, ownerName, ".lock-retired-"))
          )
            throw new Error("Background-job state lock ownership lost");
        }
      } finally {
        await rm(candidate, { recursive: true, force: true });
      }
    }
  }

  async withRuntimeLock<T>(
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    await this.initialize();
    return await this.withOwnedLock(".runtime-lock", "runtime", operation);
  }

  private async withOwnedLock<T>(
    lockName: string,
    label: "state" | "retention" | "runtime",
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    return await this.withOwnedLockAt(join(this.root, lockName), label, operation);
  }

  private async withOwnedLockAt<T>(
    lock: string,
    label: "state" | "retention" | "runtime" | "session" | "job" | "pane",
    operation: (assertOwned: () => Promise<void>) => Promise<T>,
  ): Promise<T> {
    const parent = dirname(lock);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    const lockName = lock.slice(parent.length + 1);
    const retiredPrefix = lockName.startsWith(".session-lock-")
      ? ".session-lock-retired-"
      : lockName.startsWith(".job-lock-")
        ? ".job-lock-retired-"
        : lockName.startsWith(".pane-lock-")
          ? ".pane-lock-retired-"
          : `${lockName}-retired-`;
    await this.sweepRetiredLockOwners(retiredPrefix, parent);
    await this.sweepAbandonedCandidates(parent);
    const owner = await this.createLockOwner();
    const ownerName = `owner-${owner.token}`;
    const ownerPath = join(lock, ownerName);
    const candidate = join(parent, `${lockName}-candidate-${owner.token}`);
    const deadline = Date.now() + LOCK_WAIT_MS;
    let lockState: LockState = "free";
    let acquired = false;
    try {
      await mkdir(candidate, { mode: 0o700 });
      await writeFile(join(candidate, ownerName), `${JSON.stringify(owner)}\n`, {
        mode: 0o600,
        flag: "wx",
      });
      lockState = lockStep(lockState, { type: "prepare" }).state;
      while (!acquired) {
        try {
          acquired = await this.publishLockCandidate(lock, candidate);
          lockState = lockStep(lockState, {
            type: "publish",
            published: acquired,
            exactOwner: !acquired && (await this.hasLockOwner(ownerPath, owner)),
          }).state;
          acquired = lockState === "held";
        } catch (error) {
          if (!isLockContention(error)) throw error;
        }
        if (acquired) continue;
        await this.releaseDeadLockOwner(lock, retiredPrefix);
        if (Date.now() >= deadline) {
          const details =
            label === "state"
              ? (await this.lockTimeoutError(lock)).message
              : `Timed out acquiring the background-job ${label} lock at ${lock}.\n` +
                `Blocking owner ${await this.retentionOwnerDetails(lock)}`;
          throw new Error(details);
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const assertOwned = async () => {
        if (
          !lockStep(lockState, {
            type: "assert",
            exactOwner: await this.hasLockOwner(ownerPath, owner),
          }).accepted
        )
          throw new Error(`Background-job ${label} lock ownership lost`);
      };
      await assertOwned();
      try {
        const result = await operation(assertOwned);
        await assertOwned();
        return result;
      } catch (error) {
        await assertOwned();
        throw error;
      }
    } finally {
      try {
        if (acquired) {
          if (
            !(await this.hasLockOwner(ownerPath, owner)) ||
            !(await this.retireLockOwner(lock, ownerName, retiredPrefix))
          )
            throw new Error(`Background-job ${label} lock ownership lost`);
          lockState = lockStep(lockState, { type: "retire", renamed: true }).state;
        }
      } finally {
        await rm(candidate, { recursive: true, force: true });
        lockState = lockStep(lockState, { type: "release" }).state;
      }
    }
  }

  private async retentionOwnerDetails(lock: string): Promise<string> {
    try {
      const names = await readdir(lock);
      if (names.length === 1 && LOCK_OWNER_PATTERN.test(names[0])) {
        const owner = JSON.parse(
          await readFile(join(lock, names[0]), "utf8"),
        ) as Partial<LockOwner>;
        const host = typeof owner.hostname === "string" ? owner.hostname : "unknown";
        const pid = Number.isSafeInteger(owner.pid) ? owner.pid : "unknown";
        return `host=${host} pid=${pid}`;
      }
      if (names.length === 1 && names[0] === "owner") return "legacy owner host=unknown";
      if (names.length === 1) {
        const oldFormat = /^owner-([0-9]+)-[a-f0-9]{32}$/.exec(names[0]);
        if (oldFormat)
          return `old-format owner pid=${oldFormat[1]}. Verify it is gone before removing ${lock}`;
      }
      return "owner=unknown";
    } catch {
      return "owner=unknown";
    }
  }

  private async createLockOwner(): Promise<LockOwner> {
    const token = randomBytes(16).toString("hex");
    const environment = processIdentityEnvironment();
    const startToken = await processStartToken(process.pid);
    return {
      ...environment,
      pid: process.pid,
      startToken,
      token,
      createdAt: Date.now(),
    };
  }

  private async lockTimeoutError(lock: string): Promise<Error> {
    let host = "unknown";
    let pid = "unknown";
    let age = "unknown";
    let legacyToken: string | undefined;
    try {
      const names = await readdir(lock);
      if (names.length === 1 && names[0] === "owner") {
        const value = await readFile(join(lock, "owner"), "utf8");
        legacyToken = value.trim().slice(0, 256);
        const match = /^([0-9]+)-([0-9]+)-/.exec(value);
        if (match) {
          pid = match[1];
          age = `${Math.max(0, Date.now() - Number(match[2]))}ms`;
        }
      } else if (names.length === 1 && LOCK_OWNER_PATTERN.test(names[0])) {
        const owner = JSON.parse(await readFile(join(lock, names[0]), "utf8")) as LockOwner;
        host = typeof owner.hostname === "string" ? owner.hostname : host;
        pid = Number.isSafeInteger(owner.pid) ? String(owner.pid) : pid;
        age = Number.isSafeInteger(owner.createdAt)
          ? `${Math.max(0, Date.now() - owner.createdAt)}ms`
          : age;
      }
    } catch {}
    const action = legacyToken
      ? `. legacy token=${JSON.stringify(legacyToken)} host=unknown. ` +
        "Verify the old owner is not running before manually clearing this lock"
      : "";
    return new Error(
      `Timed out acquiring the background-job state lock at ${lock}. ` +
        `blocking owner host=${host} pid=${pid} age=${age}${action}`,
    );
  }

  private async publishLockCandidate(lock: string, candidate: string): Promise<boolean> {
    let before;
    try {
      before = await lstat(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        if (isLockContention(error)) return false;
        throw error;
      }
      try {
        await rename(candidate, lock);
        return true;
      } catch (publishError) {
        if (["EEXIST", "ENOTEMPTY"].includes((publishError as NodeJS.ErrnoException).code ?? ""))
          return false;
        throw publishError;
      }
    }
    if (!before.isDirectory() || (await readdir(lock)).length !== 0) return false;
    if (Date.now() - before.mtimeMs < LOCK_EMPTY_STALE_MS) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
    let after;
    try {
      after = await lstat(lock);
    } catch {
      return false;
    }
    if (
      !after.isDirectory() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.mtimeMs !== after.mtimeMs ||
      Date.now() - after.mtimeMs < LOCK_EMPTY_STALE_MS ||
      (await readdir(lock)).length !== 0
    )
      return false;
    try {
      await rename(candidate, lock);
      return true;
    } catch (error) {
      if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? ""))
        return false;
      throw error;
    }
  }

  private async retireLockOwner(
    lock: string,
    ownerName: string,
    retiredPrefix = ".lock-retired-",
  ): Promise<boolean> {
    const retired = join(dirname(lock), `${retiredPrefix}${ownerName.slice("owner-".length)}`);
    try {
      // Move open readers out of .lock before NFS can leave a .nfs entry there.
      // Only this generation's unique filename moves, never a successor's directory.
      await rename(join(lock, ownerName), retired);
    } catch (error) {
      if (isLockContention(error)) return false;
      throw error;
    }
    await this.removeLockDirectory(lock);
    await this.removeRetiredLockOwner(retired, Date.now() + 1_000);
    return true;
  }

  private async removeRetiredLockOwner(path: string, deadline: number): Promise<void> {
    for (;;) {
      try {
        await rm(path, { force: true });
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "EBUSY" && !isLockContention(error)) return;
        if (Date.now() >= deadline) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  private async sweepRetiredLockOwners(
    prefix = ".lock-retired-",
    directory = this.root,
  ): Promise<void> {
    const scoped =
      prefix === ".job-lock-retired-" ||
      prefix === ".session-lock-retired-" ||
      prefix === ".pane-lock-retired-";
    const key = `${directory}\0${prefix}`;
    const now = Date.now();
    if (scoped && now - (retiredLockSweeps.get(key) ?? 0) < RETIRED_LOCK_SWEEP_INTERVAL_MS) return;
    if (scoped) retiredLockSweeps.set(key, now);
    const deadline = now + 1_000;
    const names = await readdir(directory).catch(() => []);
    const retired = names
      .filter((name) => name.startsWith(prefix) && LOCK_RETIRED_PATTERN.test(name))
      .slice(0, 32);
    for (const name of retired) {
      if (Date.now() >= deadline) return;
      await this.removeRetiredLockOwner(join(directory, name), deadline);
    }
  }

  private async removeLockDirectory(lock: string): Promise<void> {
    const deadline = Date.now() + 1_000;
    for (;;) {
      try {
        await rmdir(lock);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return;
        if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "EBUSY") return;
        if (Date.now() >= deadline) return;
        let entries: string[];
        try {
          entries = await readdir(lock);
        } catch {
          return;
        }
        if (entries.some((name) => !/^\.nfs[0-9a-f]+$/i.test(name))) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
  }

  private async hasLockOwner(path: string, owner: LockOwner): Promise<boolean> {
    try {
      return (await readFile(path, "utf8")) === `${JSON.stringify(owner)}\n`;
    } catch {
      return false;
    }
  }

  private async releaseDeadLockOwner(
    lock: string,
    retiredPrefix = ".lock-retired-",
  ): Promise<void> {
    let names: string[];
    try {
      names = await readdir(lock);
    } catch {
      return;
    }
    if (names.length !== 1 || !LOCK_OWNER_PATTERN.test(names[0])) return;
    const ownerPath = join(lock, names[0]);
    let contents: string;
    try {
      contents = await readFile(ownerPath, "utf8");
    } catch {
      return;
    }
    const token = names[0].slice("owner-".length);
    const dead = await this.lockOwnerIsDead(contents, token);
    if (!dead) return;
    if ((await readFile(ownerPath, "utf8").catch(() => "")) !== contents) return;
    const proof = lockStep("held", { type: "prove-dead", dead, unchanged: true });
    if (!proof.accepted) return;
    lockStep(proof.state, {
      type: "retire",
      renamed: await this.retireLockOwner(lock, names[0], retiredPrefix),
    });
  }

  /** True only when the recorded owner provably ran on this host and has exited. */
  private async lockOwnerIsDead(contents: string, token: string): Promise<boolean> {
    let owner: LockOwner;
    try {
      owner = JSON.parse(contents) as LockOwner;
    } catch {
      return false;
    }
    if (!validLockOwner(owner, token)) return false;
    const environment = processIdentityEnvironment();
    if (
      !environment.machineId ||
      owner.machineId !== environment.machineId ||
      owner.hostname !== environment.hostname ||
      !environment.bootId ||
      !environment.pidNamespace
    )
      return false;
    const proof: OwnerProof = {
      valid: true,
      machineId: environment.machineId,
      ownerMachineId: owner.machineId,
      hostname: environment.hostname,
      ownerHostname: owner.hostname,
      bootId: environment.bootId,
      ownerBootId: owner.bootId,
      pidNamespace: environment.pidNamespace,
      ownerPidNamespace: owner.pidNamespace,
      process: "unknown",
    };
    if (ownerIsDead(proof)) return true;
    if (owner.pidNamespace !== environment.pidNamespace) return false;
    try {
      const different = (await processStartToken(owner.pid)) !== owner.startToken;
      proof.process = different ? "different" : "same";
      return ownerIsDead(proof);
    } catch {
      try {
        process.kill(owner.pid, 0);
        return false;
      } catch (probeError) {
        proof.process =
          (probeError as NodeJS.ErrnoException).code === "ESRCH" ? "absent" : "unknown";
        return ownerIsDead(proof);
      }
    }
  }

  /**
   * Remove lock candidates left by waiters that were killed while waiting.
   * A live waiter gives up after LOCK_WAIT_MS, so only dead or very old ones go.
   */
  private async sweepAbandonedCandidates(directory: string): Promise<void> {
    const now = Date.now();
    if (now - (candidateSweeps.get(directory) ?? 0) < CANDIDATE_SWEEP_INTERVAL_MS) return;
    candidateSweeps.set(directory, now);
    const deadline = now + 1_000;
    const names = await readdir(directory).catch(() => [] as string[]);
    for (const name of names) {
      if (Date.now() >= deadline) return;
      const match = LOCK_CANDIDATE_PATTERN.exec(name);
      if (!match) continue;
      const path = join(directory, name);
      if (await this.candidateAbandoned(path, match[1])) await this.removeCandidate(path);
    }
  }

  private async candidateAbandoned(path: string, token: string): Promise<boolean> {
    let info;
    let entries: string[];
    try {
      info = await lstat(path);
      if (!info.isDirectory()) return false;
      entries = await readdir(path);
    } catch {
      return false;
    }
    const stale = Date.now() - info.mtimeMs > CANDIDATE_STALE_MS;
    if (entries.length === 0) return stale;
    if (entries.length !== 1 || entries[0] !== `owner-${token}`) return false;
    const contents = await readFile(join(path, entries[0]), "utf8").catch(() => undefined);
    if (contents === undefined) return false;
    if (await this.lockOwnerIsDead(contents, token)) return true;
    return stale && validLockOwner(parseJson(contents), token);
  }

  private async removeCandidate(path: string): Promise<void> {
    try {
      await rm(path, { recursive: true, force: true });
    } catch {
      /* Another sweeper or the waiter itself removed it first. */
    }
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
