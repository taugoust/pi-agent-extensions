import { createHash, randomBytes } from "node:crypto";
import { step, active, childActive, boundedText, type Event } from "./background-machine.js";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  processStartTokenAsync as readProcessStartToken,
  processStartToken as readSyncProcessStartToken,
  sameProcessStartTokenFamily,
} from "../shared/process-identity.mjs";
import { SUBAGENT_CHILD_ID_PATTERN } from "./child-identity.ts";
import { validateOutcomeSummaries, type TaskOutcomeSummary } from "./outcome.ts";
import {
  MAX_RETAINED_SUBAGENT_JOB_BYTES,
  MAX_RETAINED_SUBAGENT_REPORT_BYTES,
  MAX_SUBAGENT_RESULT_PAGE_BYTES,
  type RetainedSubagentReport,
  answerOnlyReport,
  diagnosticReport,
} from "./result-artifact.js";

export const BACKGROUND_SUBAGENT_ID_PATTERN = /^subagent-job-[0-9a-f]{24}$/;
export const MAX_BACKGROUND_SUBAGENTS = 16;
export const MAX_BACKGROUND_SUBAGENT_WAIT_MS = 24 * 60 * 60 * 1000;
// Includes the Permission Gate's bounded pre-reload drain plus a full
// replacement-extension startup window.
export const BACKGROUND_SUBAGENT_RELOAD_ADOPTION_TIMEOUT_MS = 65_000;
export const MAX_BACKGROUND_SUBAGENT_TEXT_BYTES = 50 * 1024;
export const MAX_STATE_BYTES = 128 * 1024;
const TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_TERMINAL_RECORDS = 100;
const SCHEMA_VERSION = 3;

export type BackgroundSubagentStatus =
  | "running"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "lost";
export type BackgroundSubagentBackend = "native" | "agentsh";
export type BackgroundSubagentChildStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "cancelled"
  | "skipped"
  | "lost";

export type BackgroundSubagentChildDescriptor = {
  /** Optional only for records created before per-child identities existed. */
  childId?: string;
  taskId?: string;
  label: string;
  task?: string;
  /** Trusted profile policy captured before the legacy child is launched. */
  cleanupWorktreesOnReap?: boolean;
};

export type BackgroundSubagentChildProgress = Omit<BackgroundSubagentChildDescriptor, "childId"> & {
  /** Optional for update producers loaded before child identities were added. */
  childId?: string;
  child: number;
  status: BackgroundSubagentChildStatus;
};

export type BackgroundSubagentChild = BackgroundSubagentChildProgress & {
  updatedAt: string;
};

export type BackgroundSubagentArtifact = {
  child: number;
  /** Optional only for artifacts retained before per-child identities existed. */
  childId?: string;
  label: string;
  bytes: number;
  totalBytes: number;
  complete: boolean;
  sha256: string;
};

export type BackgroundSubagentRecord = {
  schemaVersion: 3;
  id: string;
  sessionId: string;
  backend: BackgroundSubagentBackend;
  mode: "single" | "parallel" | "chain";
  summary: string;
  children?: BackgroundSubagentChildDescriptor[];
  createdAt: string;
  updatedAt: string;
  ownerPid: number;
  ownerStartToken: string;
  status: BackgroundSubagentStatus;
  latest: string;
  result?: string;
  artifacts?: BackgroundSubagentArtifact[];
  taskOutcomes?: TaskOutcomeSummary[];
  error?: string;
  /** Returned only by forced legacy reap; the durable audit lives outside deleted job storage. */
  worktreeReapAudit?: LegacyWorktreeReapAudit & { auditPath: string };
};

export type BackgroundSubagentOutcome = {
  text: string;
  failed: boolean;
  reports?: RetainedSubagentReport[];
  taskOutcomes?: TaskOutcomeSummary[];
};

export type LegacyWorktreeReapAudit = {
  schemaVersion: 1;
  jobId: string;
  sessionId: string;
  attemptedAt: string;
  reason: string;
  optedInChildren: Array<{ childId?: string; taskId?: string; label: string }>;
  provenChildSessions: Array<{
    taskId: string;
    childId: string;
    sessionId: string;
    provenance: "native-task-store";
  }>;
  knownWorktrees: Array<{
    ownerSessionId: string;
    taskId: string;
    childId: string;
    path: string;
    repo: string;
    commonDir: string;
    branch: string;
    physicalIdentity?: { dev: string; ino: string; birthtimeMs: string };
  }>;
  uncertainty: string[];
  cleanupAttempted: false;
};
export type LegacyWorktreeReapInventory = {
  knownWorktrees?: unknown[];
  provenChildSessions?: unknown[];
  uncertainty?: string[];
};

export type BackgroundSubagentResultPage = {
  child: number;
  childId?: string;
  label: string;
  offset: number;
  nextOffset?: number;
  bytes: number;
  totalBytes: number;
  sourceTotalBytes: number;
  complete: boolean;
  sha256: string;
  text: string;
};

export type BackgroundSubagentRunner = (
  signal: AbortSignal,
  update: (text: string) => void,
) => Promise<BackgroundSubagentOutcome>;

type BackgroundSessionPhase = "active" | "reloading" | "closed";

export type RuntimeRegistry = {
  controllers: Map<string, AbortController>;
  flushTimers: Map<string, NodeJS.Timeout>;
  pendingLaunches: Map<string, { sessionId: string; controller: AbortController }>;
  sessions: Map<string, { phase: BackgroundSessionPhase; generation: number }>;
  storageReaders: Map<string, number>;
  reaped: Set<string>;
  reaping: Set<string>;
};

const RUNTIME_KEY = "__paeBackgroundSubagentRuntimeV3";
const NOTIFICATION_STATE_KEY = "__paeBackgroundSubagentNotificationV1";
const LEGACY_MANAGERS_KEY = "__paeBackgroundSubagentManagersV3";
const MANAGERS_KEY = "__paeBackgroundSubagentManagersV4";
const CHILD_TRACKER_KEY = "__paeBackgroundSubagentChildrenV1";
const MAX_TRACKED_CHILD_GROUPS = 256;

function runtimeRegistry(): RuntimeRegistry {
  const root = globalThis as Record<string, unknown>;
  const existing = root[RUNTIME_KEY] as Partial<RuntimeRegistry> | undefined;
  const next = step({ registry: existing }, { type: "registry-initialize" });
  if (!next.accepted) throw new Error(next.reason);
  const registry = Object.assign(existing ?? {}, next.state.registry) as RuntimeRegistry;
  root[RUNTIME_KEY] = registry;
  return registry;
}

/** Snapshot only logical identities. Controllers remain shell-owned process handles. */
function runtimeStep(
  runtime: RuntimeRegistry,
  event: Event,
  extra: Parameters<typeof step>[0] = {},
) {
  const next = step(
    {
      pendingLaunches: new Map(
        [...runtime.pendingLaunches].map(([id, pending]) => [id, pending.sessionId]),
      ),
      controllers: new Set(runtime.controllers.keys()),
      flushTimers: new Set(runtime.flushTimers.keys()),
      storageReaders: new Map(runtime.storageReaders),
      ...extra,
      reaping: new Set(runtime.reaping),
      reaped: new Set(runtime.reaped),
    },
    event,
  );
  if (!next.accepted) throw new Error(next.reason);
  for (const id of runtime.pendingLaunches.keys()) {
    if (!next.state.pendingLaunches?.has(id)) runtime.pendingLaunches.delete(id);
  }
  runtime.storageReaders.clear();
  for (const [directory, count] of next.state.storageReaders!)
    runtime.storageReaders.set(directory, count);
  for (const key of ["reaping", "reaped"] as const) {
    runtime[key].clear();
    for (const directory of next.state[key]!) runtime[key].add(directory);
  }
  return next.state;
}

function requiredString(value: unknown, label: string, maximum: number): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > maximum
  ) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

function parseArtifacts(value: unknown): BackgroundSubagentArtifact[] {
  if (!Array.isArray(value) || value.length > 8)
    throw new Error("invalid background subagent artifacts");
  const children = new Set<number>();
  const childIds = new Set<string>();
  const artifacts = value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("invalid background subagent artifact");
    const artifact = entry as Record<string, unknown>;
    if (
      !Number.isSafeInteger(artifact.child) ||
      (artifact.child as number) < 1 ||
      (artifact.child as number) > 8 ||
      children.has(artifact.child as number)
    )
      throw new Error("invalid background subagent artifact child");
    children.add(artifact.child as number);
    const childId =
      artifact.childId === undefined
        ? undefined
        : requiredString(artifact.childId, "background subagent artifact child id", 64);
    if (childId && (!SUBAGENT_CHILD_ID_PATTERN.test(childId) || childIds.has(childId))) {
      throw new Error("invalid background subagent artifact child id");
    }
    if (childId) childIds.add(childId);
    if (
      !Number.isSafeInteger(artifact.bytes) ||
      (artifact.bytes as number) < 0 ||
      (artifact.bytes as number) > MAX_RETAINED_SUBAGENT_REPORT_BYTES
    )
      throw new Error("invalid background subagent artifact bytes");
    if (
      !Number.isSafeInteger(artifact.totalBytes) ||
      (artifact.totalBytes as number) < (artifact.bytes as number)
    )
      throw new Error("invalid background subagent artifact total bytes");
    if (typeof artifact.complete !== "boolean")
      throw new Error("invalid background subagent artifact completeness");
    if (typeof artifact.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(artifact.sha256))
      throw new Error("invalid background subagent artifact checksum");
    return {
      child: artifact.child as number,
      ...(childId ? { childId } : {}),
      label: requiredString(artifact.label, "background subagent artifact label", 256),
      bytes: artifact.bytes as number,
      totalBytes: artifact.totalBytes as number,
      complete: artifact.complete,
      sha256: artifact.sha256,
    };
  });
  return artifacts.sort((a, b) => a.child - b.child);
}

function parseChildren(value: unknown): BackgroundSubagentChildDescriptor[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 8)
    throw new Error("invalid background subagent children");
  const ids = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry))
      throw new Error("invalid background subagent child");
    const child = entry as Record<string, unknown>;
    const allowed = new Set(["childId", "taskId", "label", "task", "cleanupWorktreesOnReap"]);
    for (const key of Object.keys(child))
      if (!allowed.has(key)) throw new Error(`unknown background subagent child field ${key}`);
    const childId =
      child.childId === undefined
        ? undefined
        : requiredString(child.childId, "background subagent child id", 64);
    if (childId && (!SUBAGENT_CHILD_ID_PATTERN.test(childId) || ids.has(childId))) {
      throw new Error("invalid background subagent child id");
    }
    if (childId) ids.add(childId);
    const taskId = child.taskId;
    if (
      taskId !== undefined &&
      (typeof taskId !== "string" || !/^subagent-task-[0-9a-f]{24}$/.test(taskId))
    )
      throw new Error("Invalid task identity");
    if (
      child.cleanupWorktreesOnReap !== undefined &&
      typeof child.cleanupWorktreesOnReap !== "boolean"
    )
      throw new Error("Invalid trusted worktree cleanup policy");
    return {
      ...(childId ? { childId } : {}),
      ...(taskId ? { taskId: taskId as string } : {}),
      label: requiredString(child.label, "background subagent child label", 256),
      ...(child.task === undefined
        ? {}
        : { task: requiredString(child.task, "background subagent child task", 2048) }),
      cleanupWorktreesOnReap: child.cleanupWorktreesOnReap === true,
    };
  });
}

function parseRecord(value: unknown): BackgroundSubagentRecord {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("background subagent state must be an object");
  const data = value as Record<string, unknown>;
  const allowed = new Set([
    "schemaVersion",
    "id",
    "sessionId",
    "backend",
    "mode",
    "summary",
    "children",
    "createdAt",
    "updatedAt",
    "ownerPid",
    "ownerStartToken",
    "status",
    "latest",
    "result",
    "artifacts",
    "error",
    "taskOutcomes",
  ]);
  for (const key of Object.keys(data))
    if (!allowed.has(key)) throw new Error(`unknown background subagent field ${key}`);
  if (![1, 2, SCHEMA_VERSION].includes(data.schemaVersion as number))
    throw new Error("unsupported background subagent state schema");
  const id = requiredString(data.id, "background subagent id", 64);
  if (!BACKGROUND_SUBAGENT_ID_PATTERN.test(id)) throw new Error("invalid background subagent id");
  if (data.backend !== "native" && data.backend !== "agentsh")
    throw new Error("invalid background subagent backend");
  if (data.mode !== "single" && data.mode !== "parallel" && data.mode !== "chain")
    throw new Error("invalid background subagent mode");
  if (
    !["running", "cancelling", "completed", "failed", "cancelled", "lost"].includes(
      String(data.status),
    )
  )
    throw new Error("invalid background subagent status");
  if (!Number.isSafeInteger(data.ownerPid) || (data.ownerPid as number) < 1)
    throw new Error("invalid background subagent owner pid");
  for (const field of ["createdAt", "updatedAt"] as const) {
    if (!Number.isFinite(Date.parse(requiredString(data[field], field, 64))))
      throw new Error(`invalid ${field}`);
  }
  if (data.schemaVersion !== SCHEMA_VERSION && data.children !== undefined) {
    throw new Error("legacy background subagent state cannot contain child identities");
  }
  const children = data.children === undefined ? undefined : parseChildren(data.children);
  const parsedArtifacts = data.artifacts === undefined ? undefined : parseArtifacts(data.artifacts);
  const taskOutcomes =
    data.taskOutcomes === undefined ? undefined : validateOutcomeSummaries(data.taskOutcomes);
  const artifacts = parsedArtifacts?.map((entry) => {
    const { childId: artifactChildId, ...artifact } = entry;
    if (children && entry.child > children.length)
      throw new Error("background subagent artifact child is outside its group");
    const descriptorChildId = children?.[entry.child - 1]?.childId;
    if (artifactChildId && descriptorChildId && artifactChildId !== descriptorChildId) {
      throw new Error("background subagent artifact child identity does not match its group");
    }
    // Child descriptors are the authority for controllable identities. Older
    // records and artifacts stay addressable by ordinal without acquiring an
    // identity merely because one appeared in artifact metadata.
    // Keep the field order artifacts are created with, so a parsed record
    // serializes exactly like its in-memory original (reap compares the two).
    const { child, ...rest } = artifact;
    return {
      child,
      ...(descriptorChildId ? { childId: descriptorChildId } : {}),
      ...rest,
    };
  });
  return {
    schemaVersion: SCHEMA_VERSION,
    id,
    sessionId: requiredString(data.sessionId, "session id", 512),
    backend: data.backend,
    mode: data.mode,
    summary: requiredString(data.summary, "summary", 2048),
    ...(children ? { children } : {}),
    createdAt: data.createdAt as string,
    updatedAt: data.updatedAt as string,
    ownerPid: data.ownerPid as number,
    ownerStartToken: requiredString(data.ownerStartToken, "owner start token", 256),
    status: data.status as BackgroundSubagentStatus,
    latest: boundedText(data.latest),
    ...(data.result === undefined ? {} : { result: boundedText(data.result) }),
    ...(artifacts?.length ? { artifacts } : {}),
    ...(taskOutcomes ? { taskOutcomes } : {}),
    ...(data.error === undefined ? {} : { error: boundedText(data.error, 4096) }),
  };
}

async function processStartToken(pid: number): Promise<string | undefined> {
  try {
    const token = await readProcessStartToken(pid);
    return token.startsWith("linux-proc:") ? token.slice("linux-proc:".length) : token;
  } catch {
    return undefined;
  }
}

async function writeAtomicBytes(path: string, value: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  await writeFile(temporary, value, { mode: 0o600, flag: "wx" });
  await rename(temporary, path);
}

function serializeBoundedState(record: BackgroundSubagentRecord): string {
  const snapshot = structuredClone(record);
  const serialize = () => `${JSON.stringify(snapshot)}\n`;
  if (Buffer.byteLength(serialize(), "utf8") <= MAX_STATE_BYTES) return serialize();

  // Child tasks are optional diagnostic metadata and are the first fields to
  // discard; identities and result artifacts remain intact. In terminal records
  // latest normally duplicates result.
  if (snapshot.children) {
    snapshot.children = snapshot.children.map(({ task: _task, ...child }) => child);
  }
  if (snapshot.result !== undefined && snapshot.latest === snapshot.result) {
    snapshot.latest = "(terminal result retained below)";
  }

  type StringSlot = { owner: Record<string, any>; key: string; minimum: number };
  const slots = (): StringSlot[] => [
    ...(snapshot.error === undefined
      ? []
      : [{ owner: snapshot as any, key: "error", minimum: 64 }]),
    { owner: snapshot as any, key: "summary", minimum: 64 },
    ...(snapshot.children ?? []).map((child) => ({
      owner: child as any,
      key: "label",
      minimum: 16,
    })),
    ...(snapshot.artifacts ?? []).map((artifact) => ({
      owner: artifact as any,
      key: "label",
      minimum: 16,
    })),
    { owner: snapshot as any, key: "latest", minimum: 64 },
    ...(snapshot.result === undefined
      ? []
      : [{ owner: snapshot as any, key: "result", minimum: 64 }]),
  ];

  while (Buffer.byteLength(serialize(), "utf8") > MAX_STATE_BYTES) {
    let changed = false;
    for (const slot of slots()) {
      const value = slot.owner[slot.key];
      if (typeof value !== "string") continue;
      const bytes = Buffer.byteLength(value, "utf8");
      if (bytes <= slot.minimum) continue;
      const next = boundedText(value, Math.max(slot.minimum, Math.floor(bytes / 2)));
      slot.owner[slot.key] = next;
      changed = true;
      if (Buffer.byteLength(serialize(), "utf8") <= MAX_STATE_BYTES) break;
    }
    if (!changed) throw new Error("background subagent state exceeds its serialized size limit");
  }
  return serialize();
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

type LegacyReloadAdopter = (sessionId: string) => boolean;

function legacyReloadAdopterFacts(value: unknown, root: string) {
  try {
    const candidate = value as
      | {
          root?: unknown;
          managerAbiVersion?: unknown;
          adoptReload?: (sessionId: string) => unknown;
        }
      | undefined;
    return {
      legacy: value,
      legacyRoot: candidate?.root,
      legacyMarker: candidate?.managerAbiVersion,
      legacyRootExpected: root,
      legacyAdoptMethod: !!candidate && typeof candidate.adoptReload === "function",
    };
  } catch {
    return {
      legacy: value,
      legacyRoot: undefined,
      legacyMarker: null,
      legacyRootExpected: root,
      legacyAdoptMethod: false,
    };
  }
}

function legacyReloadAdopter(value: unknown, root: string): LegacyReloadAdopter | undefined {
  const selected = step(
    {},
    {
      type: "abi-manager",
      candidate: undefined,
      version: undefined,
      expectedVersion: 4,
      root: undefined,
      expectedRoot: root,
      methods: [],
      ...legacyReloadAdopterFacts(value, root),
    },
  );
  if (!selected.accepted || selected.state.abi?.fallback === undefined) return undefined;
  const candidate = selected.state.abi.fallback as { adoptReload(sessionId: string): unknown };
  return (sessionId) => {
    try {
      return candidate.adoptReload.call(candidate, sessionId) === true;
    } catch {
      return false;
    }
  };
}

export class BackgroundSubagentManager {
  readonly managerAbiVersion = 4;
  private readonly records = new Map<string, BackgroundSubagentRecord>();
  private readonly runtime = runtimeRegistry();
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly reloadAdoptionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private migratedRecordIds = new Set<string>();
  private readonly adoptLegacyReload?: LegacyReloadAdopter;
  private initialized?: Promise<void>;
  private ownerStartToken = "";

  constructor(
    readonly root: string,
    legacyManager?: unknown,
  ) {
    this.adoptLegacyReload = legacyReloadAdopter(legacyManager, root);
  }

  private sessionState(sessionId: string): { phase: BackgroundSessionPhase; generation: number } {
    const next = step(
      { session: this.runtime.sessions.get(sessionId) },
      { type: "session-initialize" },
    );
    if (!next.accepted) throw new Error(next.reason);
    this.runtime.sessions.set(sessionId, next.state.session!);
    return next.state.session!;
  }

  private clearReloadWatchdog(sessionId: string): void {
    const timer = this.reloadAdoptionTimers.get(sessionId);
    const next = step(
      { handles: this.reloadAdoptionTimers },
      { type: "handle", action: "remove", id: sessionId },
    );
    if (!next.accepted) throw new Error(next.reason);
    if (next.state.removedHandle) clearTimeout(timer);
    this.reloadAdoptionTimers.delete(sessionId);
  }

  private get jobsRoot(): string {
    return join(this.root, "jobs");
  }
  private jobDir(id: string): string {
    if (!BACKGROUND_SUBAGENT_ID_PATTERN.test(id))
      throw new Error(`Invalid background subagent ID: ${id}`);
    return join(this.jobsRoot, id);
  }
  private statePath(id: string): string {
    return join(this.jobDir(id), "state.json");
  }
  private notifiedPath(id: string): string {
    return join(this.jobDir(id), "notified");
  }
  private artifactPath(id: string, child: number): string {
    if (!Number.isSafeInteger(child) || child < 1 || child > 8)
      throw new Error("Invalid background subagent result child");
    return join(this.jobDir(id), `result-${child}.md`);
  }

  async initialize(): Promise<void> {
    if (!this.initialized) this.initialized = this.initializeOnce();
    return await this.initialized;
  }

  private async initializeOnce(): Promise<void> {
    await mkdir(this.jobsRoot, { recursive: true, mode: 0o700 });
    for (const directory of [this.root, this.jobsRoot]) {
      const info = await lstat(directory);
      const admission = step(
        {},
        {
          type: "discovery-directory",
          path: directory,
          directory: info.isDirectory(),
          symlink: info.isSymbolicLink(),
          ownerUid: info.uid,
          uid: process.getuid?.(),
          mode: info.mode,
        },
      );
      if (!admission.accepted) throw new Error(admission.reason);
    }
    this.ownerStartToken =
      (await processStartToken(process.pid)) ??
      `${process.pid}:${Math.floor(Date.now() - process.uptime() * 1000)}`;
    const entries = await readdir(this.jobsRoot, { withFileTypes: true });
    for (const entry of entries) {
      const candidate = step(
        {},
        {
          type: "discovery-candidate",
          name: entry.name,
          directory: entry.isDirectory(),
        },
      );
      if (!candidate.accepted || !candidate.state.discovery!.candidate) continue;
      try {
        const info = await lstat(this.statePath(entry.name));
        const admission = step(
          {},
          {
            type: "discovery-state",
            file: info.isFile(),
            symlink: info.isSymbolicLink(),
            bytes: info.size,
          },
        );
        if (!admission.accepted || !admission.state.discovery!.candidate) continue;
        const record = parseRecord(JSON.parse(await readFile(this.statePath(entry.name), "utf8")));
        const discovered = step(
          { record },
          {
            type: "discovery-record",
            name: entry.name,
            adoptLegacy: this.adoptLegacyReload,
          },
        );
        if (!discovered.accepted) continue;
        const recovered = step(
          { record },
          {
            type: "recover",
            owned:
              this.runtime.controllers.has(record.id) &&
              record.ownerPid === process.pid &&
              record.ownerStartToken === this.ownerStartToken,
            now: new Date().toISOString(),
          },
        );
        if (recovered.accepted && recovered.changed) {
          Object.assign(record, recovered.state.record);
          await this.persist(record);
        }
        this.records.set(record.id, record);
        const adoption = step(
          { record },
          {
            type: "discovery-record",
            name: entry.name,
            adoptLegacy: this.adoptLegacyReload,
          },
        );
        if (adoption.accepted && adoption.state.discovery!.adopt) {
          this.migratedRecordIds.add(record.id);
        }
      } catch {
        // Malformed records are ignored, never trusted or removed automatically.
      }
    }
    await this.prune();
  }

  private async refreshMigratedRecords(): Promise<void> {
    if (this.migratedRecordIds.size === 0) return;
    for (const id of [...this.migratedRecordIds]) {
      try {
        const info = await lstat(this.statePath(id));
        const admission = step(
          {},
          {
            type: "discovery-state",
            file: info.isFile(),
            symlink: info.isSymbolicLink(),
            bytes: info.size,
          },
        );
        if (!admission.accepted || !admission.state.discovery!.candidate) continue;
        const persisted = parseRecord(JSON.parse(await readFile(this.statePath(id), "utf8")));
        const current = this.records.get(id);
        const refreshed = step({ record: current }, { type: "refresh", record: persisted });
        if (refreshed.accepted) this.records.set(id, refreshed.state.record!);
        const membership = step(
          { migrated: this.migratedRecordIds },
          {
            type: "migration-refresh",
            id,
            persisted,
          },
        );
        if (membership.accepted) this.migratedRecordIds = membership.state.migrated!;
      } catch {
        // A V3 owner may be between its atomic write and rename. Keep the last
        // trusted snapshot and retry on the next operation.
      }
    }
  }

  private async persist(record: BackgroundSubagentRecord): Promise<void> {
    const snapshot = structuredClone(record);
    const previous = this.writeChains.get(record.id) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => {
        runtimeStep(this.runtime, { type: "storage-write", directory: this.jobDir(record.id) });
        return writeAtomicBytes(this.statePath(record.id), serializeBoundedState(snapshot));
      });
    const replacement = step(
      { handles: this.writeChains },
      { type: "handle", action: "replace", id: record.id, token: current },
    );
    if (!replacement.accepted) throw new Error(replacement.reason);
    this.writeChains.set(record.id, replacement.state.handles!.get(record.id) as Promise<void>);
    try {
      await current;
    } finally {
      const removed = step(
        { handles: this.writeChains },
        { type: "handle", action: "remove", id: record.id, token: current },
      );
      if (removed.accepted) this.writeChains.delete(record.id);
    }
  }

  async start(
    input: {
      sessionId: string;
      backend: BackgroundSubagentBackend;
      mode: "single" | "parallel" | "chain";
      summary: string;
      children?: BackgroundSubagentChildDescriptor[];
    },
    runner: BackgroundSubagentRunner,
    launchSignal?: AbortSignal,
  ): Promise<BackgroundSubagentRecord> {
    const sessionId = requiredString(input.sessionId, "session id", 512);
    const session = this.sessionState(sessionId);
    const launchGeneration = session.generation;
    const accepting = step(
      { session },
      { type: "launch-check", generation: launchGeneration, aborted: launchSignal?.aborted },
    );
    if (!accepting.accepted)
      throw accepting.aborted && launchSignal?.reason instanceof Error
        ? launchSignal.reason
        : new Error(accepting.reason);
    await this.initialize();
    await this.refreshMigratedRecords();
    const initialized = step(
      { session },
      { type: "launch-check", generation: launchGeneration, aborted: launchSignal?.aborted },
    );
    if (!initialized.accepted)
      throw initialized.aborted && launchSignal?.reason instanceof Error
        ? launchSignal.reason
        : new Error(initialized.reason);
    const projection = step({}, { type: "capacity-project", records: [...this.records.values()] });
    if (!projection.accepted) throw new Error(projection.reason);
    const activeCount = projection.state.activeCount!;
    const capacity = step(
      { session },
      {
        type: "launch-check",
        generation: launchGeneration,
        active: activeCount,
        limit: MAX_BACKGROUND_SUBAGENTS,
      },
    );
    if (!capacity.accepted) throw new Error(capacity.reason);
    const now = new Date().toISOString();
    const id = `subagent-job-${randomBytes(12).toString("hex")}`;
    const children = input.children === undefined ? undefined : parseChildren(input.children);
    const record: BackgroundSubagentRecord = {
      schemaVersion: SCHEMA_VERSION,
      id,
      sessionId,
      backend: input.backend,
      mode: input.mode,
      summary: boundedText(input.summary, 2048) || "subagent task",
      ...(children ? { children } : {}),
      createdAt: now,
      updatedAt: now,
      ownerPid: process.pid,
      ownerStartToken: this.ownerStartToken,
      status: "running",
      latest: "(starting…)",
    };
    const controller = new AbortController();
    const abortPendingLaunch = () =>
      controller.abort(
        launchSignal?.reason instanceof Error
          ? launchSignal.reason
          : new Error("Background subagent launch cancelled"),
      );
    if (launchSignal) launchSignal.addEventListener("abort", abortPendingLaunch, { once: true });
    runtimeStep(this.runtime, { type: "pending-admit", id, sessionId });
    this.runtime.controllers.set(id, controller);
    this.runtime.pendingLaunches.set(id, { sessionId, controller });
    const started = step(
      { session },
      {
        type: "start",
        record,
        active: activeCount,
        limit: MAX_BACKGROUND_SUBAGENTS,
        generation: launchGeneration,
      },
    );
    if (!started.accepted) throw new Error(started.reason);
    this.records.set(id, started.state.record!);
    const discardPendingLaunch = async () => {
      launchSignal?.removeEventListener("abort", abortPendingLaunch);
      runtimeStep(this.runtime, { type: "pending-release", id });
      this.runtime.controllers.delete(id);
      this.records.delete(id);
      await rm(this.jobDir(id), { recursive: true, force: true }).catch(() => undefined);
    };
    try {
      await mkdir(this.jobDir(id), { mode: 0o700 });
      await this.persist(record);
    } catch (error) {
      await discardPendingLaunch();
      throw error;
    }
    const launched = step(
      { session },
      { type: "launch-check", generation: launchGeneration, aborted: controller.signal.aborted },
    );
    if (!launched.accepted) {
      const error =
        controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error("Owning Pi session changed before background subagent launch");
      await discardPendingLaunch();
      throw error;
    }
    launchSignal?.removeEventListener("abort", abortPendingLaunch);
    runtimeStep(this.runtime, { type: "pending-release", id });
    let execution: Promise<BackgroundSubagentOutcome>;
    try {
      // Enter the runner before returning the launch record. This closes the
      // reload/shutdown gap between publishing a running job and acquiring its
      // backend transport or native child resources.
      execution = Promise.resolve(
        runner(controller.signal, (text) => this.updateProgress(id, text)),
      );
    } catch (error) {
      execution = Promise.reject(error);
    }
    void execution
      .then(
        (outcome) =>
          this.finish(
            id,
            { aborted: controller.signal.aborted, failed: outcome.failed },
            outcome.text,
            undefined,
            outcome.reports,
            outcome.taskOutcomes,
          ),
        (error) => {
          const message = error instanceof Error ? error.message : String(error);
          return this.finish(
            id,
            { aborted: controller.signal.aborted, failed: true },
            message,
            message,
          );
        },
      )
      .catch(() => undefined);
    return structuredClone(record);
  }

  private updateProgress(id: string, text: string): void {
    const record = this.records.get(id);
    const next = step(
      { record },
      { type: "progress", text: boundedText(text), now: new Date().toISOString() },
    );
    if (!next.accepted || !record) return;
    Object.assign(record, next.state.record);
    const coalesced = step(
      { handles: this.runtime.flushTimers },
      { type: "handle", action: "coalesce", id },
    );
    if (!coalesced.accepted || !coalesced.changed) return;
    const timer = setTimeout(() => {
      this.runtime.flushTimers.delete(id);
      const current = this.records.get(id);
      if (current) void this.persist(current).catch(() => undefined);
    }, 500);
    timer.unref();
    this.runtime.flushTimers.set(id, timer);
  }

  private resolveReports(
    record: BackgroundSubagentRecord,
    reports: RetainedSubagentReport[],
  ): Array<RetainedSubagentReport & { child: number; childId?: string }> {
    const descriptors = record.children ?? [];
    const hasPersistedChildIdentities = descriptors.some((descriptor) =>
      Boolean(descriptor.childId),
    );
    const seen = new Set<number>();
    return reports
      .slice(0, 8)
      .map((report) => {
        const explicitChild = report.child;
        if (
          explicitChild !== undefined &&
          (!Number.isSafeInteger(explicitChild) || explicitChild < 1 || explicitChild > 8)
        ) {
          throw new Error("retained subagent report has an invalid child ordinal");
        }
        if (report.childId !== undefined && !SUBAGENT_CHILD_ID_PATTERN.test(report.childId)) {
          throw new Error("retained subagent report has an invalid child identity");
        }
        const identityIndex = report.childId
          ? descriptors.findIndex((descriptor) => descriptor.childId === report.childId)
          : -1;
        if (report.childId && hasPersistedChildIdentities && identityIndex < 0) {
          throw new Error("retained subagent report child identity does not belong to its group");
        }
        const labelMatches = descriptors
          .map((descriptor, index) => (descriptor.label === report.label ? index : -1))
          .filter((index) => index >= 0);
        const conventional = report.label.match(/^(?:task|step|child) ([1-8])$/i);
        const child =
          identityIndex >= 0
            ? identityIndex + 1
            : (explicitChild ??
              (labelMatches.length === 1 ? labelMatches[0] + 1 : undefined) ??
              (conventional ? Number(conventional[1]) : undefined) ??
              (record.mode === "single" && reports.length === 1 ? 1 : undefined));
        if (child === undefined) {
          throw new Error("retained parallel subagent report has no stable child identity");
        }
        if (identityIndex >= 0 && explicitChild !== undefined && explicitChild !== child) {
          throw new Error("retained subagent report child identity and ordinal disagree");
        }
        if (seen.has(child))
          throw new Error(`duplicate retained subagent report for child ${child}`);
        seen.add(child);
        if (descriptors.length > 0 && child > descriptors.length) {
          throw new Error("retained subagent report child ordinal is outside its group");
        }
        const descriptorId = descriptors[child - 1]?.childId;
        if (report.childId && descriptorId && report.childId !== descriptorId) {
          throw new Error("retained subagent report child identity and ordinal disagree");
        }
        const { childId: _reportedChildId, ...reportWithoutIdentity } = report;
        return {
          ...reportWithoutIdentity,
          child,
          // Only the identity persisted before launch is controllable. Report
          // payloads from pre-identity producers cannot mint one retroactively.
          ...(descriptorId ? { childId: descriptorId } : {}),
        };
      })
      .sort((a, b) => a.child - b.child);
  }

  private async persistReports(
    record: BackgroundSubagentRecord,
    reports: RetainedSubagentReport[],
  ): Promise<BackgroundSubagentArtifact[]> {
    const artifacts: BackgroundSubagentArtifact[] = [];
    const selected = this.resolveReports(record, reports);
    const fairLimit = Math.min(
      MAX_RETAINED_SUBAGENT_REPORT_BYTES,
      Math.floor(MAX_RETAINED_SUBAGENT_JOB_BYTES / Math.max(1, selected.length)),
    );
    for (const report of selected) {
      const source = Buffer.from(report.text, "utf8");
      let retained = source.subarray(0, fairLimit);
      while (retained.length > 0) {
        try {
          new TextDecoder("utf-8", { fatal: true }).decode(retained);
          break;
        } catch {
          retained = retained.subarray(0, -1);
        }
      }
      await writeAtomicBytes(this.artifactPath(record.id, report.child), retained);
      artifacts.push({
        child: report.child,
        ...(report.childId ? { childId: report.childId } : {}),
        label: boundedText(report.label, 256) || `result ${report.child}`,
        bytes: retained.byteLength,
        totalBytes: Math.max(source.byteLength, report.totalBytes ?? 0),
        complete: report.complete !== false && retained.byteLength === source.byteLength,
        sha256: createHash("sha256").update(retained).digest("hex"),
      });
    }
    return artifacts;
  }

  private async finish(
    id: string,
    outcome: { aborted: boolean; failed: boolean },
    text: string,
    error?: string,
    reports?: RetainedSubagentReport[],
    taskOutcomes?: TaskOutcomeSummary[],
  ): Promise<void> {
    const record = this.records.get(id);
    const next = step({ record }, { type: "settle", ...outcome, now: new Date().toISOString() });
    if (!next.accepted || !record) return;
    const removed = step(
      { handles: this.runtime.flushTimers },
      { type: "handle", action: "remove", id },
    );
    if (!removed.accepted) throw new Error(removed.reason);
    if (removed.state.removedHandle) clearTimeout(removed.state.removedHandle as NodeJS.Timeout);
    this.runtime.flushTimers.delete(id);
    if (taskOutcomes) record.taskOutcomes = validateOutcomeSummaries(taskOutcomes);
    record.result = boundedText(text || record.latest || "(no output)");
    record.latest = record.result;
    if (error) record.error = boundedText(error, 4096);
    try {
      const retainedReports = reports?.filter((report) => report.text.trim()) ?? [];
      record.artifacts = await this.persistReports(
        record,
        retainedReports.length
          ? retainedReports
          : [{ child: 1, label: "result", text: text || record.latest || "(no output)" }],
      );
    } catch (artifactError) {
      record.error = boundedText(
        [
          record.error,
          `Result artifact unavailable: ` +
            `${artifactError instanceof Error ? artifactError.message : String(artifactError)}`,
        ]
          .filter(Boolean)
          .join("\n"),
        4096,
      );
    }
    const finished = step(
      { record },
      { type: "settle", ...outcome, now: new Date().toISOString() },
    );
    if (!finished.accepted) return;
    Object.assign(record, finished.state.record);
    await this.persist(record);
    this.runtime.controllers.delete(id);
    const idle = step(
      {},
      {
        type: "session-idle",
        records: [...this.records.values()],
        sessionId: record.sessionId,
      },
    );
    if (idle.accepted && idle.state.idle) this.clearReloadWatchdog(record.sessionId);
    await this.prune();
  }

  async get(id: string): Promise<BackgroundSubagentRecord> {
    await this.initialize();
    await this.refreshMigratedRecords();
    const record = this.records.get(id);
    const next = step(
      { record, reaped: this.runtime.reaped },
      { type: "get", directory: this.jobDir(id) },
    );
    if (!next.accepted || !record) throw new Error(`Unknown background subagent: ${id}`);
    return structuredClone(record);
  }

  async readResult(
    id: string,
    childOrId: number | string | undefined = undefined,
    offset = 0,
    limit = MAX_SUBAGENT_RESULT_PAGE_BYTES,
    diagnostics = false,
  ): Promise<BackgroundSubagentResultPage> {
    const key = this.jobDir(id);
    runtimeStep(this.runtime, { type: "reader", directory: key, action: "acquire" });
    try {
      return await this.readResultPage(id, childOrId, offset, limit, diagnostics);
    } finally {
      runtimeStep(this.runtime, { type: "reader", directory: key, action: "release" });
    }
  }

  private async readResultPage(
    id: string,
    childOrId: number | string | undefined = undefined,
    offset = 0,
    limit = MAX_SUBAGENT_RESULT_PAGE_BYTES,
    diagnostics = false,
  ): Promise<BackgroundSubagentResultPage> {
    const record = await this.get(id);
    const decision = step(
      {},
      {
        type: "result-page",
        record,
        childOrId,
        offset,
        limit,
        maximum: MAX_SUBAGENT_RESULT_PAGE_BYTES,
      },
    );
    if (!decision.accepted) throw new Error(decision.reason);
    let selected = decision.state.resultPage!;
    if (selected.migrationText !== undefined) {
      const current = this.records.get(id);
      if (!current) throw new Error(`Unknown background subagent: ${id}`);
      current.artifacts = await this.persistReports(current, [
        {
          child: selected.child,
          label: "result",
          text: selected.migrationText,
          totalBytes: Buffer.byteLength(selected.migrationText, "utf8") + 1,
          complete: false,
        },
      ]);
      await this.persist(current);
      const selection = step(decision.state, {
        type: "result-page-select",
        record: { ...record, artifacts: current.artifacts },
        childOrId,
      });
      if (!selection.accepted) throw new Error(selection.reason);
      selected = selection.state.resultPage!;
    }
    const artifact = selected.artifact!;
    const child = selected.child!;
    const path = this.artifactPath(id, child);
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size !== artifact.bytes)
      throw new Error("Retained background subagent result identity is invalid");
    if (process.getuid && info.uid !== process.getuid())
      throw new Error("Retained background subagent result is owned by another user");
    if ((info.mode & 0o077) !== 0)
      throw new Error("Retained background subagent result is not private");
    const noFollow = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    const handle = await open(path, constants.O_RDONLY | noFollow);
    try {
      const opened = await handle.stat();
      if (
        !opened.isFile() ||
        opened.size !== artifact.bytes ||
        opened.dev !== info.dev ||
        opened.ino !== info.ino
      )
        throw new Error("Retained background subagent result identity changed");
      const completeArtifact = await handle.readFile();
      if (createHash("sha256").update(completeArtifact).digest("hex") !== artifact.sha256)
        throw new Error("Retained background subagent result checksum mismatch");
      const view = Buffer.from(
        (diagnostics ? diagnosticReport : answerOnlyReport)(completeArtifact.toString("utf8")) ||
          "(no visible terminal report)",
        "utf8",
      );
      if (offset > view.byteLength)
        throw new Error(`Result offset ${offset} exceeds retained size ${view.byteLength}`);
      if (offset < view.byteLength && (view[offset] & 0xc0) === 0x80)
        throw new Error(`Result offset ${offset} is not a UTF-8 character boundary`);
      const bytesRead = Math.min(limit, view.byteLength - offset);
      let retained = view.subarray(offset, offset + bytesRead);
      let text = "";
      while (retained.length > 0) {
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(retained);
          break;
        } catch {
          retained = retained.subarray(0, -1);
        }
      }
      const nextOffset =
        offset + retained.byteLength < view.byteLength ? offset + retained.byteLength : undefined;
      if (bytesRead > 0 && retained.byteLength === 0)
        throw new Error("Result limit ends before one complete UTF-8 character");
      const childId = record.children?.[child - 1]?.childId;
      return {
        child,
        ...(childId ? { childId } : {}),
        label: artifact.label,
        offset,
        ...(nextOffset === undefined ? {} : { nextOffset }),
        bytes: retained.byteLength,
        totalBytes: view.byteLength,
        sourceTotalBytes: Math.max(
          view.byteLength,
          artifact.totalBytes - (artifact.bytes - view.byteLength),
        ),
        complete: artifact.complete,
        sha256: createHash("sha256").update(view).digest("hex"),
        text,
      };
    } finally {
      await handle.close();
    }
  }

  async list(sessionId?: string, limit = 50): Promise<BackgroundSubagentRecord[]> {
    await this.initialize();
    await this.refreshMigratedRecords();
    const next = runtimeStep(this.runtime, {
      type: "list",
      entries: [...this.records.values()].map((record) => ({
        record,
        directory: this.jobDir(record.id),
      })),
      sessionId,
      limit,
    });
    return next.projected!.map((record) => structuredClone(record));
  }

  async wait(
    id: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ record: BackgroundSubagentRecord; timedOut: boolean }> {
    let wait = step({}, { type: "wait-start" });
    if (!wait.accepted) throw new Error(wait.reason);
    wait = step(wait.state, { type: "wait-deadline", now: Date.now(), timeoutMs });
    if (!wait.accepted) throw new Error(wait.reason);
    for (;;) {
      if (signal?.aborted)
        throw signal.reason instanceof Error
          ? signal.reason
          : new Error("Background subagent wait cancelled");
      const record = await this.get(id);
      wait = step(wait.state, { type: "wait-record", record, now: Date.now() });
      if (!wait.accepted) throw new Error(wait.reason);
      if (wait.state.waitPlan?.result?.record)
        return {
          record: wait.state.waitPlan.result.record,
          timedOut: wait.state.waitPlan.result.timedOut,
        };
      wait = step(wait.state, { type: "wait-delay", now: Date.now() });
      if (!wait.accepted) throw new Error(wait.reason);
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          signal?.removeEventListener("abort", abort);
          resolve();
        };
        const delay = setTimeout(done, wait.state.waitPlan!.delay);
        const abort = () => {
          clearTimeout(delay);
          signal?.removeEventListener("abort", abort);
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new Error("Background subagent wait cancelled"),
          );
        };
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
  }

  /** Legacy subprocess records have no child PID/pane identity. Reap storage only. */
  async reapNative(
    id: string,
    sessionId: string,
    options: {
      force?: true;
      reason?: string;
      worktreeInventory?: (
        record: BackgroundSubagentRecord,
      ) => Promise<LegacyWorktreeReapInventory>;
    } = {},
  ): Promise<BackgroundSubagentRecord> {
    await this.initialize();
    await this.refreshMigratedRecords();
    // No awaits below: validation and deletion cannot interleave with local
    // finish/progress/result migration, reload, notification, or another reap.
    const current = this.records.get(id);
    const directory = this.jobDir(id);
    const admitted = runtimeStep(
      this.runtime,
      {
        type: "reap",
        sessionId,
        force: options.force,
        reason: options.reason,
        reasonBytes: Buffer.byteLength(options.reason ?? ""),
        id,
        directory,
      },
      { record: current, writes: new Set(this.writeChains.keys()) },
    );
    if (!admitted.record || !current) throw new Error(`Unknown background subagent: ${id}`);
    const observe = (event: Event) => {
      const next = step({}, event);
      if (!next.accepted) throw new Error(next.reason);
    };
    const privateEntry = (file: string, directory = false) => {
      const info = lstatSync(file);
      observe({
        type: "storage-entry",
        observation: {
          symlink: info.isSymbolicLink(),
          directory: info.isDirectory(),
          file: info.isFile(),
          uid: info.uid,
          mode: info.mode,
        },
        directory,
        uid: process.getuid?.(),
      });
      return info;
    };
    const rootInfo = privateEntry(this.root, true);
    const jobsInfo = privateEntry(this.jobsRoot, true);
    const directoryInfo = privateEntry(directory, true);
    const stateInfo = privateEntry(this.statePath(id));
    observe({ type: "storage-size", bytes: stateInfo.size });
    const fd = openSync(this.statePath(id), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let persisted: BackgroundSubagentRecord;
    let persistedText: string;
    try {
      const opened = fstatSync(fd);
      observe({ type: "storage-identity", actual: opened, expected: stateInfo, phase: "open" });
      persistedText = readFileSync(fd, "utf8");
      persisted = parseRecord(JSON.parse(persistedText));
    } finally {
      closeSync(fd);
    }
    const snapshot = step({ record: current }, { type: "reap-snapshot", persisted, id, sessionId });
    if (!snapshot.accepted) throw new Error(snapshot.reason);
    // Another live executor can still write the record even after reporting a
    // terminal status. Lost is not proof of death. Fail closed on unknown PID
    // identity; never signal a PID from this pre-child-identity schema.
    const verifyExecutorStopped = () => {
      const proof = step(
        { record: persisted },
        { type: "executor-proof", pid: process.pid, migrated: !!this.adoptLegacyReload },
      );
      if (proof.accepted && proof.changed) {
        let alive = true;
        try {
          let token: string | undefined;
          try {
            const rawToken = readSyncProcessStartToken(persisted.ownerPid);
            token = rawToken.startsWith("linux-proc:")
              ? rawToken.slice("linux-proc:".length)
              : rawToken;
          } catch {
            try {
              process.kill(persisted.ownerPid, 0);
            } catch (probeError) {
              if ((probeError as NodeJS.ErrnoException).code === "ESRCH") alive = false;
              else throw probeError;
            }
          }
          if (
            token &&
            sameProcessStartTokenFamily(token, persisted.ownerStartToken) &&
            token !== persisted.ownerStartToken
          )
            alive = false;
        } catch (error) {
          if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? ""))
            alive = false;
        }
        const stopped = step(
          { record: persisted },
          { type: "reap-executor", observation: alive ? "unknown" : "dead" },
        );
        if (!stopped.accepted) throw new Error(stopped.reason);
      }
    };
    verifyExecutorStopped();
    const files = readdirSync(directory);
    const fileSnapshots = new Map<
      string,
      { dev: number; ino: number; size: number; mtimeMs: number }
    >();
    observe({ type: "storage-inventory", files });
    for (const file of files) {
      const info = privateEntry(join(directory, file));
      fileSnapshots.set(file, {
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
    const worktrees = step(
      { record: persisted },
      { type: "reap-worktrees", force: options.force === true },
    );
    if (!worktrees.accepted) throw new Error(worktrees.reason);
    const optedIn = worktrees.state.optedIn!;

    runtimeStep(this.runtime, { type: "reap-reserve", directory });
    let auditResult: (LegacyWorktreeReapAudit & { auditPath: string }) | undefined;
    try {
      if (optedIn.length) {
        let observer: "absent" | "returned" | "failed" = "absent";
        let inventoryError: string | undefined;
        let inventory: LegacyWorktreeReapInventory = {};
        if (options.worktreeInventory) {
          try {
            inventory = await options.worktreeInventory(structuredClone(persisted));
            observer = "returned";
          } catch (error) {
            observer = "failed";
            inventoryError = String(error);
          }
        }
        const inventoried = step(
          { record: persisted },
          {
            type: "reap-inventory",
            sessionId,
            now: new Date().toISOString(),
            reason: options.reason!,
            inventory,
            observer,
            error: inventoryError,
          },
        );
        if (!inventoried.accepted) throw new Error(inventoried.reason);
        const audit = inventoried.state.audit!;
        const auditDocument = `${JSON.stringify(audit)}\n`;
        const auditPath = join(
          this.root,
          `worktree-reap-audit-${id}-${randomBytes(8).toString("hex")}.json`,
        );
        await writeAtomicBytes(auditPath, auditDocument);
        auditResult = { ...audit, auditPath };
      }
      // Async inventory/audit work leaves time for another process to replace
      // the retained record or storage. Recheck every destructive authority
      // immediately before deletion, synchronously and without an intervening
      // await; any discrepancy leaves the job storage intact.
      runtimeStep(
        this.runtime,
        {
          type: "reap-revalidate",
          id,
          directory,
          unchanged:
            this.records.get(id) === current &&
            JSON.stringify(current) === JSON.stringify(persisted),
        },
        { record: current, writes: new Set(this.writeChains.keys()) },
      );
      const sameEntry = (
        path: string,
        expected: { dev: number; ino: number },
        isDirectory = false,
      ) => {
        const actual = privateEntry(path, isDirectory);
        observe({ type: "storage-identity", actual, expected, phase: "entry" });
      };
      sameEntry(this.root, rootInfo, true);
      sameEntry(this.jobsRoot, jobsInfo, true);
      sameEntry(directory, directoryInfo, true);
      const finalFiles = readdirSync(directory);
      observe({ type: "storage-inventory", files: finalFiles, previous: files });
      for (const file of files) {
        const info = privateEntry(join(directory, file));
        const expected = fileSnapshots.get(file)!;
        observe({ type: "storage-identity", actual: info, expected, phase: "file" });
      }
      const finalStateInfo = privateEntry(this.statePath(id));
      observe({
        type: "storage-identity",
        actual: finalStateInfo,
        expected: stateInfo,
        phase: "state",
      });
      const finalFd = openSync(
        this.statePath(id),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      let finalText: string;
      try {
        const opened = fstatSync(finalFd);
        observe({ type: "storage-identity", actual: opened, expected: stateInfo, phase: "reopen" });
        finalText = readFileSync(finalFd, "utf8");
      } finally {
        closeSync(finalFd);
      }
      observe({ type: "storage-text", actual: finalText, expected: persistedText });
      // Also repeat the liveness proof after the asynchronous interval.
      verifyExecutorStopped();
      runtimeStep(this.runtime, { type: "reap-publish", directory });
      for (const file of files) unlinkSync(join(directory, file));
      rmdirSync(directory);
      this.records.delete(id);
      this.migratedRecordIds.delete(id);
      const result = structuredClone(persisted);
      if (auditResult) result.worktreeReapAudit = auditResult;
      return result;
    } finally {
      runtimeStep(this.runtime, { type: "reap-release", directory });
    }
  }

  async cancel(id: string): Promise<BackgroundSubagentRecord> {
    await this.initialize();
    await this.refreshMigratedRecords();
    const record = this.records.get(id);
    if (!record) throw new Error(`Unknown background subagent: ${id}`);
    const controller = this.runtime.controllers.get(id);
    const next = step(
      { record },
      { type: "cancel", controller: !!controller, now: new Date().toISOString() },
    );
    if (!next.accepted) return structuredClone(record);
    Object.assign(record, next.state.record);
    await this.persist(record);
    if (!controller) return structuredClone(record);
    controller.abort(new Error("Background subagent cancelled by parent"));
    return (await this.wait(id, 5000)).record;
  }

  beginReloadAdoption(
    sessionId: string,
    timeoutMs = BACKGROUND_SUBAGENT_RELOAD_ADOPTION_TIMEOUT_MS,
  ): boolean {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000) {
      throw new Error(
        "Background subagent reload adoption timeout must be between 1 and 120000 milliseconds",
      );
    }
    const session = this.sessionState(sessionId);
    const next = step({ session }, { type: "reload" });
    if (!next.accepted) return false;
    Object.assign(session, next.state.session);
    const interruptedLaunch = new Error(
      "Background subagent launch was interrupted by extension reload",
    );
    const selected = runtimeStep(this.runtime, {
      type: "session-select",
      sessionId,
      records: [...this.records.values()],
      includePending: false,
    });
    for (const id of selected.selectedLaunches!) {
      this.runtime.pendingLaunches.get(id)!.controller.abort(interruptedLaunch);
    }
    const active = selected.selectedJobs!.length > 0;
    this.clearReloadWatchdog(sessionId);
    if (!active) return false;
    const timer = setTimeout(() => {
      const expired = step(
        { session },
        {
          type: "adoption-timeout",
          current: this.reloadAdoptionTimers.get(sessionId) === timer,
        },
      );
      if (!expired.accepted) return;
      this.reloadAdoptionTimers.delete(sessionId);
      this.requestCancelSession(
        sessionId,
        new Error("Replacement subagent extension did not adopt running work after reload"),
      );
    }, timeoutMs);
    this.reloadAdoptionTimers.set(sessionId, timer);
    return true;
  }

  activateSession(sessionId: string): boolean {
    // A deployed V3 manager may still own runner closures and its original
    // reload watchdog. Ask only its stable adoption boundary to release that
    // watchdog; never return or invoke it as the current manager ABI.
    const legacyAdopted = this.adoptLegacyReload?.(sessionId) === true;
    const session = this.sessionState(sessionId);
    const adopted = step({ session }, { type: "adopt" }).accepted;
    const next = step({ session }, { type: "activate" });
    if (next.accepted) Object.assign(session, next.state.session);
    this.clearReloadWatchdog(sessionId);
    return legacyAdopted || adopted;
  }

  adoptReload(sessionId: string): boolean {
    const legacyAdopted = this.adoptLegacyReload?.(sessionId) === true;
    const session = this.sessionState(sessionId);
    const next = step({ session }, { type: "adopt" });
    if (!next.accepted) return legacyAdopted;
    Object.assign(session, next.state.session);
    this.clearReloadWatchdog(sessionId);
    return true;
  }

  requestCancelSession(sessionId: string, reason = new Error("Owning Pi session shut down")): void {
    const session = this.sessionState(sessionId);
    const next = step({ session }, { type: "close" });
    if (next.accepted) Object.assign(session, next.state.session);
    this.clearReloadWatchdog(sessionId);
    const selected = runtimeStep(this.runtime, {
      type: "session-select",
      sessionId,
      records: [...this.records.values()],
      includePending: true,
    });
    for (const id of selected.selectedLaunches!) {
      this.runtime.pendingLaunches.get(id)!.controller.abort(reason);
    }
    for (const id of selected.selectedJobs!) this.runtime.controllers.get(id)?.abort(reason);
  }

  async isNotified(id: string): Promise<boolean> {
    await this.initialize();
    return await exists(this.notifiedPath(id));
  }

  async markNotified(id: string): Promise<boolean> {
    await this.get(id);
    const directory = this.jobDir(id);
    const admitted = step(
      {},
      {
        type: "notify-marker",
        reserved: this.runtime.reaping.has(directory) || this.runtime.reaped.has(directory),
      },
    );
    if (!admitted.accepted) throw new Error(admitted.reason);
    try {
      const fd = openSync(
        this.notifiedPath(id),
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      closeSync(fd);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  }

  private async prune(): Promise<void> {
    const next = step(
      {},
      {
        type: "retention",
        records: [...this.records.values()],
        maximum: MAX_TERMINAL_RECORDS,
        cutoff: Date.now() - TERMINAL_RETENTION_MS,
      },
    );
    if (!next.accepted) return;
    for (const id of next.state.removals!) {
      this.records.delete(id);
      await rm(this.jobDir(id), { recursive: true, force: true });
    }
  }
}

function managerAbiEvent(value: unknown, root: string, legacy: unknown) {
  const candidate = value as Record<string, unknown> | undefined;
  const methods = [
    "initialize",
    "start",
    "get",
    "list",
    "wait",
    "cancel",
    "readResult",
    "beginReloadAdoption",
    "activateSession",
    "adoptReload",
    "requestCancelSession",
    "isNotified",
    "markNotified",
  ].filter((method) => typeof candidate?.[method] === "function");
  return {
    type: "abi-manager" as const,
    candidate: value,
    version: candidate?.managerAbiVersion,
    expectedVersion: 4,
    root: candidate?.root,
    expectedRoot: root,
    methods,
    ...legacyReloadAdopterFacts(legacy, root),
  };
}

export function sharedBackgroundSubagentManager(root: string): BackgroundSubagentManager {
  const globals = globalThis as Record<string, unknown>;
  const registry = step(
    {},
    {
      type: "abi-manager-registry",
      managers: globals[MANAGERS_KEY],
      legacyManagers: globals[LEGACY_MANAGERS_KEY],
      root,
    },
  );
  if (!registry.accepted) throw new Error(registry.reason);
  const managerMap = registry.state.abi!.candidate as Map<string, BackgroundSubagentManager>;
  if (registry.state.abi!.selection === "create") globals[MANAGERS_KEY] = managerMap;
  let manager = managerMap.get(root);
  const selected = step({}, managerAbiEvent(manager, root, undefined));
  if (!selected.accepted) throw new Error(selected.reason);
  const abi = selected.state.abi!;
  if (abi.selection === "keep") manager = abi.candidate as BackgroundSubagentManager;
  else {
    const fallback = step({}, managerAbiEvent(manager, root, registry.state.abi!.fallback));
    if (!fallback.accepted) throw new Error(fallback.reason);
    manager = new BackgroundSubagentManager(root, fallback.state.abi!.fallback);
    managerMap.set(root, manager);
  }
  // ABI-compatible reader refresh: keep live runners and their manager intact,
  // but do not retain the old presentation behavior across extension reload.
  manager.readResult = BackgroundSubagentManager.prototype.readResult;
  return manager;
}

export function isBackgroundSubagentActive(record: BackgroundSubagentRecord): boolean {
  return active(record);
}

export function isBackgroundSubagentChildActive(child: BackgroundSubagentChild): boolean {
  return childActive(child);
}

type TrackedChildGroup = {
  sessionId: string;
  children: Map<number, BackgroundSubagentChild>;
  updatedAt: string;
};

/** Process-owned child progress, independent of the hot-reloadable manager class ABI. */
export class BackgroundSubagentChildTracker {
  readonly childIdentityVersion = 2;
  private groups = new Map<string, TrackedChildGroup>();

  private apply(event: Event): void {
    const next = step({ groups: this.groups }, event);
    if (next.accepted) this.groups = next.state.groups!;
  }

  register(
    record: BackgroundSubagentRecord,
    descriptors?: BackgroundSubagentChildDescriptor[],
  ): void {
    this.apply({
      type: "child-register",
      record,
      now: new Date().toISOString(),
      descriptors,
    });
    this.reconcile(record);
    this.prune(record.id);
  }

  update(jobId: string, progress: BackgroundSubagentChildProgress[]): void {
    this.apply({ type: "child-update", jobId, progress, now: new Date().toISOString() });
  }

  reconcile(record: BackgroundSubagentRecord): BackgroundSubagentChild[] {
    this.apply({ type: "child-reconcile", record, now: new Date().toISOString() });
    const group = this.groups.get(record.id)!;
    const children = [...group.children.values()]
      .sort((a, b) => a.child - b.child)
      .map((child) => structuredClone(child));
    this.prune(record.id);
    return children;
  }

  removeSession(sessionId: string): void {
    this.apply({ type: "child-remove-session", sessionId });
  }

  private prune(protectedId?: string): void {
    this.apply({ type: "child-prune", protectedId, maximum: MAX_TRACKED_CHILD_GROUPS });
  }
}

export function sharedBackgroundSubagentChildTracker(): BackgroundSubagentChildTracker {
  const root = globalThis as Record<string, unknown>;
  const existing = root[CHILD_TRACKER_KEY] as BackgroundSubagentChildTracker | undefined;
  const candidate = existing as unknown as Record<string, unknown> | undefined;
  const event: Event = {
    type: "abi-child-tracker",
    candidate: existing,
    identityVersion: candidate?.childIdentityVersion,
    expectedVersion: 2,
    methods: ["register", "update", "reconcile", "removeSession"].filter(
      (method) => typeof candidate?.[method] === "function",
    ),
  };
  const selected = step({}, event);
  if (!selected.accepted) throw new Error(selected.reason);
  if (selected.state.abi?.selection === "keep")
    return selected.state.abi.candidate as BackgroundSubagentChildTracker;
  const created = new BackgroundSubagentChildTracker();
  root[CHILD_TRACKER_KEY] = created;
  return created;
}

async function waitPollDelay(delayMs: number, signal?: AbortSignal): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(
        signal?.reason instanceof Error
          ? signal.reason
          : new Error("Background subagent wait cancelled"),
      );
    };
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

export type BackgroundSubagentWaitAnyResult = {
  record?: BackgroundSubagentRecord;
  child?: BackgroundSubagentChild;
  timedOut: boolean;
  remainingChildren: number;
};

export async function waitForAnyBackgroundSubagentChild(
  manager: BackgroundSubagentManager,
  tracker: BackgroundSubagentChildTracker,
  records: BackgroundSubagentRecord[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BackgroundSubagentWaitAnyResult> {
  if (signal?.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Background subagent wait cancelled");
  let wait = step({}, { type: "wait-any-start", records });
  if (!wait.accepted) throw new Error(wait.reason);
  const activeRecordIds = wait.state.waitPlan?.activeRecordIds ?? [];
  const initialChildren = wait.state.projected!.map((record) => ({
    record,
    children: tracker.reconcile(record),
  }));
  wait = step(wait.state, { type: "wait-any-candidates", records: initialChildren });
  if (!wait.accepted) throw new Error(wait.reason);
  if (wait.state.waitPlan?.result) return { timedOut: false, remainingChildren: 0 };
  wait = step(wait.state, { type: "wait-deadline", now: Date.now(), timeoutMs });
  if (!wait.accepted) throw new Error(wait.reason);
  for (;;) {
    if (signal?.aborted)
      throw signal.reason instanceof Error
        ? signal.reason
        : new Error("Background subagent wait cancelled");
    const current = new Map<string, BackgroundSubagentRecord>();
    for (const id of activeRecordIds) current.set(id, await manager.get(id));
    const observations = wait.state.waitPlan!.candidates!.map((candidate) => {
      const record = current.get(candidate.jobId)!;
      return { record, children: tracker.reconcile(record) };
    });
    wait = step(wait.state, { type: "wait-any-observe", observations, now: Date.now() });
    if (!wait.accepted) throw new Error(wait.reason);
    const result = wait.state.waitPlan?.result;
    if (result?.child && result.record)
      return {
        record: result.record,
        child: result.child,
        timedOut: false,
        remainingChildren: result.remainingChildren ?? 0,
      };
    if (result?.timedOut)
      return { timedOut: true, remainingChildren: result.remainingChildren ?? 0 };
    wait = step(wait.state, { type: "wait-delay", now: Date.now() });
    if (!wait.accepted) throw new Error(wait.reason);
    await waitPollDelay(wait.state.waitPlan!.delay!, signal);
  }
}

export async function waitForAllBackgroundSubagentGroups(
  manager: BackgroundSubagentManager,
  records: BackgroundSubagentRecord[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ records: BackgroundSubagentRecord[]; timedOut: boolean }> {
  if (signal?.aborted)
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Background subagent wait cancelled");
  let wait = step({}, { type: "wait-all-start", records });
  if (!wait.accepted) throw new Error(wait.reason);
  const activeRecordIds = wait.state.waitPlan?.activeRecordIds ?? [];
  if (wait.state.waitPlan?.result)
    return { records: wait.state.waitPlan.result.records ?? [], timedOut: false };
  wait = step(wait.state, { type: "wait-deadline", now: Date.now(), timeoutMs });
  if (!wait.accepted) throw new Error(wait.reason);
  const waited = await Promise.all(
    activeRecordIds.map((id) => manager.wait(id, timeoutMs, signal)),
  );
  wait = step(wait.state, { type: "wait-all-result", records: waited });
  if (!wait.accepted) throw new Error(wait.reason);
  const result = wait.state.waitPlan?.result;
  return { records: result?.records ?? [], timedOut: result?.timedOut ?? false };
}

export function backgroundSubagentsSurviveShutdown(reason: unknown): boolean {
  const next = step({}, { type: "shutdown-policy", reason });
  return next.accepted && next.state.survivesShutdown!;
}

export type BackgroundSubagentNotificationState = {
  idlePending: Set<string>;
  idleInFlight: Set<string>;
  deliveryClaims: Map<string, symbol>;
  consumed: Set<string>;
  consumptionPending: Set<string>;
};

export function backgroundNotificationNeedsMarker(
  notifications: BackgroundSubagentNotificationState,
  id: string,
  kind: "notification" | "operation",
  durable: boolean,
): boolean {
  const next = step({ notifications }, { type: "notify-reconcile", id, kind, durable });
  return next.accepted && next.changed;
}

export function applyBackgroundNotificationEvent(
  notifications: BackgroundSubagentNotificationState,
  event: Extract<Event, { type: "notify" | "claim" | "release" }>,
): boolean {
  const next = step({ notifications }, event);
  if (!next.accepted) return false;
  const result = next.state.notifications!;
  // Preserve references held by older extension instances across hot reload.
  for (const key of ["idlePending", "idleInFlight", "consumed", "consumptionPending"] as const) {
    notifications[key].clear();
    for (const id of result[key]) notifications[key].add(id);
  }
  notifications.deliveryClaims.clear();
  for (const [id, token] of result.deliveryClaims) notifications.deliveryClaims.set(id, token);
  return true;
}

export function sharedBackgroundSubagentNotificationState(): BackgroundSubagentNotificationState {
  const root = globalThis as Record<string, unknown>;
  const existing = root[NOTIFICATION_STATE_KEY] as
    | Partial<BackgroundSubagentNotificationState>
    | undefined;
  const event: Event = { type: "abi-notifications", candidate: existing };
  const selected = step({}, event);
  if (!selected.accepted) throw new Error(selected.reason);
  const abi = selected.state.abi!;
  const state = abi.value as BackgroundSubagentNotificationState;
  if (abi.selection !== "keep") root[NOTIFICATION_STATE_KEY] = state;
  return state;
}

export function backgroundSubagentLine(record: BackgroundSubagentRecord): string {
  const seconds = Math.max(0, Math.floor((Date.now() - Date.parse(record.createdAt)) / 1000));
  const age =
    seconds < 60
      ? `${seconds}s`
      : seconds < 3600
        ? `${Math.floor(seconds / 60)}m`
        : `${Math.floor(seconds / 3600)}h`;
  return (
    `${record.id}  ${record.status}  ${age}  ${record.backend}/${record.mode}  ` +
    `${record.summary.replace(/\s+/g, " ")}`
  );
}
