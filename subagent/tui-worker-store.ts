import {
  constants,
  openSync,
  closeSync,
  readFileSync,
  readSync,
  writeSync,
  ftruncateSync,
  writeFileSync,
  fsyncSync,
  fstatSync,
  existsSync,
  renameSync,
  unlinkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
} from "node:fs";
import { basename, dirname, resolve, join, isAbsolute } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { validateManagedGoalAssignment } from "./managed-goal.ts";
import { isPiAutoDraftId } from "./pi-auto-goal-environment.ts";
import { validateAcceptance } from "./outcome.ts";
import { validateVerification, type VerificationRecord } from "./acceptance.ts";
import { parseTuiWorkerPlacement, parseTuiWorkerRequest } from "../shared/tui-worker-protocol.ts";
import type {
  TuiWorkerManifest,
  TuiWorkerEvent,
  TuiWorkerResponse,
} from "../shared/tui-worker-protocol.ts";

import type { ContinuationBudget } from "./continuation-budget-machine.ts";
import { initialWorkerState, WORKER_RECEIPT_CAPACITY } from "./worker-turn-machine.ts";

export type WorkerReceipt = { digest: string; response?: TuiWorkerResponse };
export type WorkerState = {
  version: 1;
  sequence: number;
  active: boolean;
  sealed: boolean;
  phase: "ready" | "running" | "settled" | "closing";
  receipts: Record<string, WorkerReceipt>;
  /** Bounded no-false-negative fence for IDs whose replay receipts were pruned. */
  receiptFence?: string;
  cleanupSequences?: Partial<Record<"cancel" | "exit" | "prepare_reap", number>>;
  cleanupReceipts?: Partial<
    Record<
      "cancel" | "exit" | "prepare_reap",
      { key: string; digest: string; generation: number; response?: TuiWorkerResponse }
    >
  >;
  acceptanceScope?: {
    revision: number;
    criteria: string[];
    audit: Array<{
      revision: number;
      previous: string[];
      criteria: string[];
      reason: string;
      at: string;
      ownerSessionId: string;
      attempt: number;
      workerEpoch: string;
      requestId: string;
    }>;
  };
  outcomeScopeRevision?: number;
  events: TuiWorkerEvent[];
  notificationStates?: Record<string, string>;
  lastReport?: string;
  lastOutcome?: string;
  reportOutcome?: string;
  reportWake?: true;
  waitingReport?: true;
  waitingJobIds?: string[];
  /** Idle-only cancellation determines the parent's displayed worker status. */
  parentCancelledIdle?: true;
  /** Cancellation blocks automatic turns until deliberate input. */
  turnsCancelled?: true;
  reapReservation?: string;
  verification?: VerificationRecord;
  verificationReport?: string;
  verificationQuarantine?: string;
  verificationBypasses?: Array<{
    workerEpoch: string;
    attempt: number;
    reason: string;
    at: string;
    requestId: string;
  }>;
  /** Durable fail-closed budget: never replenished by reload, steering or repeated outcomes. */
  autoContinuation?: ContinuationBudget;
  jobCleanup?: { workerEpoch: string; artifact: string };
  interactions?: Array<
    import("../shared/foreground-tasks.ts").TaskInteraction & {
      resolvedAt?: string;
      cancelledAt?: string;
      answer?: import("../shared/foreground-tasks.ts").TaskInteractionAnswer;
    }
  >;
};
export const MAX_WORKER_STATE_BYTES = 16 * 1024 * 1024;
// Pi Auto raw and launcher manifests also pass through AgentSH's 4 MiB reader.
export const MAX_PI_AUTO_GOAL_STATE_BYTES = 4 * 1024 * 1024;
export const MAX_WORKER_TIMELINE_BYTES = 16 * 1024 * 1024;

/** Reconnect discovery never infers child death from the parent PID. */
export function discoverTuiWorkers(root: string, ownerSessionId: string): TuiWorkerManifest[] {
  if (!ownerSessionId || Buffer.byteLength(ownerSessionId) > 512)
    throw new Error("Invalid owner session");
  const directory = privateDirectory(root);
  const workers: TuiWorkerManifest[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    try {
      const manifest = new TuiWorkerStore(join(directory, entry.name)).readManifest();
      if (manifest.ownerSessionId === ownerSessionId) workers.push(manifest);
    } catch {
      /* Untrusted or incomplete launch directories are not executable discoveries. */
    }
  }
  return workers;
}

export function privateDirectory(path: string, create = false): string {
  const absolute = resolve(path);
  if (create) mkdirSync(absolute, { recursive: true, mode: 0o700 });
  // Do not traverse symlinked ancestors, including an attacker-controlled root.
  let cursor = absolute;
  for (;;) {
    const info = lstatSync(cursor);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error(`Worker directory ${absolute} must not contain symlinks`);
    if (
      cursor === absolute &&
      ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))
    ) {
      throw new Error(`Worker directory ${absolute} must be yours and private (chmod 700)`);
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return absolute;
}

export function readPrivateJson(path: string, maximum = MAX_WORKER_STATE_BYTES): unknown {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > maximum ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error("Unsafe worker state file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    // Atomic publishers may legitimately replace the pathname between lstat/open;
    // validate the opened fd itself rather than rejecting a new, safe inode.
    if (
      !opened.isFile() ||
      opened.size > maximum ||
      (opened.mode & 0o077) !== 0 ||
      (process.getuid && opened.uid !== process.getuid())
    )
      throw new Error("Unsafe opened worker state file");
    const bytes = Buffer.alloc(opened.size + 1);
    let length = 0,
      count = 0;
    while (
      length < bytes.length &&
      (count = readSync(fd, bytes, length, bytes.length - length, null)) > 0
    )
      length += count;
    const after = fstatSync(fd);
    if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs)
      throw new Error("Worker state changed during bounded read");
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export function privateJsonBytes(value: unknown, maximum = MAX_WORKER_STATE_BYTES): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  if (bytes.length > maximum) throw new Error("Worker state capacity exhausted");
  return bytes;
}

export function atomicPrivateJson(
  path: string,
  value: unknown,
  maximum = MAX_WORKER_STATE_BYTES,
): void {
  const bytes = privateJsonBytes(value, maximum);
  const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
    const directory = openSync(dirname(path), constants.O_RDONLY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

/** Shared by launch preflight and manifest validation. Never rewrites worker paths. */
export function validateWorkerPaths(controlSocket: string, sessionFile: string): void {
  for (const path of [controlSocket, sessionFile]) {
    if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
      throw new Error("Invalid worker path");
  }
  if (Buffer.byteLength(controlSocket) > 100) throw new Error("Worker socket path is too long");
}

export function validateWorkerManifest(value: unknown): TuiWorkerManifest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid worker manifest");
  const m = value as TuiWorkerManifest;
  validateVerification(m.verification);
  if (
    m.acceptanceRevision !== undefined &&
    (!Number.isSafeInteger(m.acceptanceRevision) || m.acceptanceRevision < 1)
  )
    throw new Error("Invalid acceptance revision");
  if (m.assignedGoal !== undefined) {
    validateManagedGoalAssignment(m.assignedGoal);
    if (m.assignedGoal.goalTools.some((tool) => !m.tools?.includes(tool)))
      throw new Error("Managed Goal exceeds the worker tool allowlist");
  }
  if (m.piAutoGoal !== undefined) {
    const pin = m.piAutoGoal;
    if (
      m.assignedGoal?.backend !== "pi-auto" ||
      !pin ||
      typeof pin.workerExecutable !== "string" ||
      !pin.workerExecutable.startsWith("/nix/store/") ||
      pin.workerExecutable !== m.assignedGoal.piAutoWorkerBin ||
      typeof pin.manifestPath !== "string" ||
      !isAbsolute(pin.manifestPath) ||
      pin.manifestPath !== join(dirname(m.sessionFile), "pi-auto-goal-manifest.json") ||
      typeof pin.stateDirectory !== "string" ||
      !isAbsolute(pin.stateDirectory) ||
      resolve(pin.stateDirectory) !== pin.stateDirectory ||
      /[\0\r\n]/.test(pin.stateDirectory) ||
      (pin.resumeDraftId !== undefined && !isPiAutoDraftId(pin.resumeDraftId)) ||
      !Array.isArray(pin.repositoryBindings) ||
      pin.repositoryBindings.length < 1 ||
      pin.repositoryBindings.length > 32 ||
      (pin.originBindings !== undefined &&
        (!Array.isArray(pin.originBindings) ||
          pin.originBindings.length !== pin.repositoryBindings.length))
    )
      throw new Error("Invalid pinned Pi Auto Goal launch");
    if (pin.originBindings) {
      for (let index = 0; index < pin.originBindings.length; index++) {
        const origin = pin.originBindings[index]!;
        const attempt = pin.repositoryBindings[index]!;
        if (
          origin.name !== attempt.name ||
          origin.repository !== attempt.repository ||
          origin.assigned_branch !== attempt.assigned_branch ||
          origin.forgeRepository !== attempt.forgeRepository ||
          !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(origin.baseline_commit)
        )
          throw new Error("Invalid host-pinned Pi Auto Goal origins");
      }
    }
    const repositories = new Set<string>();
    const repositoryNames = new Set<string>();
    for (const repo of pin.repositoryBindings) {
      if (
        !repo ||
        typeof repo.name !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(repo.name) ||
        typeof repo.repository !== "string" ||
        !isAbsolute(repo.repository) ||
        resolve(repo.repository) !== repo.repository ||
        typeof repo.assigned_branch !== "string" ||
        !repo.assigned_branch ||
        repo.assigned_branch.length > 256 ||
        typeof repo.baseline_commit !== "string" ||
        !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(repo.baseline_commit) ||
        (repo.forgeRepository !== undefined &&
          (typeof repo.forgeRepository !== "string" ||
            !/^[a-z0-9.-]+\.[a-z]{2,}\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(
              repo.forgeRepository,
            ))) ||
        repositories.has(repo.repository) ||
        repositoryNames.has(repo.name)
      )
        throw new Error("Invalid pinned Pi Auto repository binding");
      repositories.add(repo.repository);
      repositoryNames.add(repo.name);
    }
  }
  if (m.cleanupWorktreesOnReap !== undefined && typeof m.cleanupWorktreesOnReap !== "boolean")
    throw new Error("Invalid retained cleanup policy");
  if (m.automaticWorktrees !== undefined && typeof m.automaticWorktrees !== "boolean")
    throw new Error("Invalid retained automatic worktree policy");
  if (
    m.worktreeIdentity !== undefined &&
    (typeof m.worktreeIdentity.ownerSessionId !== "string" ||
      !m.worktreeIdentity.ownerSessionId ||
      !/^subagent-task-[a-f0-9]{24}$/.test(m.worktreeIdentity.taskId) ||
      !/^subagent-child-[a-f0-9]{24}$/.test(m.worktreeIdentity.childId))
  )
    throw new Error("Invalid worktree attachment identity");
  parseTuiWorkerRequest({
    protocol: m.protocol,
    requestId: "validate",
    token: m.controlToken,
    ownerSessionId: m.ownerSessionId,
    taskId: m.taskId,
    runtimeId: m.runtimeId,
    groupId: m.groupId,
    childId: m.childId,
    attempt: m.attempt,
    workerEpoch: m.workerEpoch,
    operation: "status",
  });
  if (
    m.foregroundOwner !== undefined &&
    (!Number.isSafeInteger(m.foregroundOwner.pid) ||
      m.foregroundOwner.pid < 1 ||
      typeof m.foregroundOwner.token !== "string" ||
      !/^[a-zA-Z0-9:._-]{1,256}$/.test(m.foregroundOwner.token))
  )
    throw new Error("Invalid foreground owner identity");
  if (m.execution === "rpc-headless") {
    if (
      m.presentation !== "headless-foreground" ||
      m.placement !== undefined ||
      m.panePid !== undefined ||
      m.paneProcessToken !== undefined ||
      !Number.isSafeInteger(m.processPid) ||
      (m.processPid ?? 0) < 1 ||
      typeof m.processToken !== "string" ||
      !/^[a-zA-Z0-9:._-]{1,256}$/.test(m.processToken) ||
      m.fifoPath !== join(dirname(m.sessionFile), "stdin.fifo") ||
      !m.foregroundOwner ||
      m.foregroundOwner.pid === m.processPid ||
      (m.runtimePid === undefined) !== (m.runtimeProcessToken === undefined) ||
      (m.runtimePid !== undefined &&
        (!Number.isSafeInteger(m.runtimePid) ||
          m.runtimePid < 1 ||
          typeof m.runtimeProcessToken !== "string" ||
          !/^[a-zA-Z0-9:._-]{1,256}$/.test(m.runtimeProcessToken))) ||
      (m.launchMode === "guard-only" && !m.operatorCapabilityHash)
    )
      throw new Error("Invalid headless worker identity");
  } else {
    if (m.execution !== undefined && m.execution !== "tmux")
      throw new Error("Invalid execution kind");
    if (!m.placement) throw new Error("TUI worker placement is required");
    parseTuiWorkerPlacement(m.placement);
  }
  validateWorkerPaths(m.controlSocket, m.sessionFile);
  if (
    m.activityCwd !== undefined &&
    (typeof m.activityCwd !== "string" ||
      !isAbsolute(m.activityCwd) ||
      m.activityCwd.includes("\0") ||
      Buffer.byteLength(m.activityCwd) > 4096)
  )
    throw new Error("Invalid worker launch-time checkout identity");
  if (
    m.presentation !== "foreground-staged" &&
    m.presentation !== "background" &&
    m.presentation !== "headless-foreground"
  )
    throw new Error("Invalid presentation");
  if (
    m.launchMode !== undefined &&
    m.launchMode !== "guard-only" &&
    m.launchMode !== "none" &&
    m.launchMode !== "pi-auto-controller" &&
    m.launchMode !== "agentsh-child"
  )
    throw new Error("Invalid launch mode");
  if (
    m.launchMode === "pi-auto-controller" &&
    (m.assignedGoal?.backend !== "pi-auto" || !m.piAutoGoal)
  )
    throw new Error("Pi Auto controller mode needs a Pi Auto Goal");
  if (m.operatorCapabilityHash !== undefined && !/^[a-f0-9]{64}$/.test(m.operatorCapabilityHash))
    throw new Error("Invalid operator capability hash");
  if (
    (m.processBootId === undefined) !== (m.processPidNamespace === undefined) ||
    (m.processBootId !== undefined &&
      (typeof m.processBootId !== "string" ||
        !m.processBootId ||
        Buffer.byteLength(m.processBootId) > 128)) ||
    (m.processPidNamespace !== undefined &&
      (typeof m.processPidNamespace !== "string" ||
        !m.processPidNamespace ||
        Buffer.byteLength(m.processPidNamespace) > 128))
  )
    throw new Error("Invalid worker process boot identity");
  if (
    (m.panePid === undefined) !== (m.paneProcessToken === undefined) ||
    (m.panePid !== undefined && (!Number.isSafeInteger(m.panePid) || m.panePid < 1)) ||
    (m.paneProcessToken !== undefined &&
      (typeof m.paneProcessToken !== "string" ||
        !/^[a-zA-Z0-9:._-]{1,256}$/.test(m.paneProcessToken)))
  )
    throw new Error("Invalid pane process identity");
  const normalized = structuredClone(m);
  normalized.cleanupWorktreesOnReap ??= false;
  normalized.automaticWorktrees ??= false;
  return normalized;
}

/** Single writer: the child owns state; launcher owns placement manifest only. */
export class TuiWorkerStore {
  readonly directory: string;
  constructor(directory: string, create = false) {
    this.directory = privateDirectory(directory, create);
  }
  path(name: string): string {
    if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new Error("Invalid worker filename");
    return join(this.directory, name);
  }
  private manifestPaths(m: TuiWorkerManifest): TuiWorkerManifest {
    if (
      m.controlSocket !== this.path("control.sock") ||
      m.sessionFile !== this.path("session.jsonl")
    )
      throw new Error("Manifest paths must belong to the private worker directory");
    return m;
  }
  readManifest(): TuiWorkerManifest {
    return this.manifestPaths(validateWorkerManifest(readPrivateJson(this.path("manifest.json"))));
  }
  writeManifest(m: TuiWorkerManifest): void {
    const manifest = this.manifestPaths(validateWorkerManifest(m));
    atomicPrivateJson(
      this.path("manifest.json"),
      manifest,
      manifest.piAutoGoal ? MAX_PI_AUTO_GOAL_STATE_BYTES : MAX_WORKER_STATE_BYTES,
    );
  }
  readOwnerLossRequest(workerEpoch: string, logicalRequestId: string): string | undefined {
    let value: any;
    try {
      value = readPrivateJson(this.path("owner-loss-request.json"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
    const expectedHash = createHash("sha256")
      .update(`prepare_reap\\0${logicalRequestId}`)
      .digest("hex")
      .slice(0, 24);
    if (
      !value ||
      value.version !== 1 ||
      value.workerEpoch !== workerEpoch ||
      value.logicalRequestId !== logicalRequestId ||
      typeof value.requestId !== "string" ||
      (value.requestId !== logicalRequestId &&
        !new RegExp(`^cleanup-prepare_reap-[1-9][0-9]*:${expectedHash}$`).test(value.requestId))
    )
      throw new Error("Owner-loss cleanup request identity changed");
    return value.requestId;
  }
  writeOwnerLossRequest(workerEpoch: string, logicalRequestId: string, requestId: string): void {
    const current = this.readOwnerLossRequest(workerEpoch, logicalRequestId);
    if (current && current !== requestId && current !== logicalRequestId)
      throw new Error("Owner-loss cleanup request cannot be rebound");
    const expectedHash = createHash("sha256")
      .update(`prepare_reap\\0${logicalRequestId}`)
      .digest("hex")
      .slice(0, 24);
    if (
      requestId !== logicalRequestId &&
      !new RegExp(`^cleanup-prepare_reap-[1-9][0-9]*:${expectedHash}$`).test(requestId)
    )
      throw new Error("Invalid canonical owner-loss cleanup request ID");
    atomicPrivateJson(this.path("owner-loss-request.json"), {
      version: 1,
      workerEpoch,
      logicalRequestId,
      requestId,
    });
  }
  readState(reconcileTimeline = false): WorkerState {
    let s: WorkerState;
    try {
      s = readPrivateJson(this.path("state.json")) as WorkerState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      s = initialWorkerState();
    }
    if (
      s.version !== 1 ||
      !Number.isSafeInteger(s.sequence) ||
      s.sequence < 0 ||
      typeof s.active !== "boolean" ||
      typeof s.sealed !== "boolean" ||
      !Array.isArray(s.events) ||
      s.events.length > 256 ||
      (s.notificationStates !== undefined &&
        (!s.notificationStates ||
          typeof s.notificationStates !== "object" ||
          Array.isArray(s.notificationStates) ||
          Object.values(s.notificationStates).some((value) => typeof value !== "string"))) ||
      !s.receipts ||
      typeof s.receipts !== "object" ||
      Array.isArray(s.receipts) ||
      Object.keys(s.receipts).length > WORKER_RECEIPT_CAPACITY + 3 ||
      (s.receiptFence !== undefined &&
        (typeof s.receiptFence !== "string" ||
          !/^[a-f0-9]+$/.test(s.receiptFence) ||
          s.receiptFence.length !== 131072)) ||
      (s.cleanupSequences !== undefined &&
        (!s.cleanupSequences ||
          typeof s.cleanupSequences !== "object" ||
          Array.isArray(s.cleanupSequences) ||
          Object.entries(s.cleanupSequences).some(
            ([key, sequence]) =>
              !["cancel", "exit", "prepare_reap"].includes(key) ||
              !Number.isSafeInteger(sequence) ||
              (sequence ?? 0) < 1,
          ))) ||
      (s.cleanupReceipts !== undefined &&
        (!s.cleanupReceipts ||
          typeof s.cleanupReceipts !== "object" ||
          Array.isArray(s.cleanupReceipts) ||
          Object.keys(s.cleanupReceipts).some(
            (key) => !["cancel", "exit", "prepare_reap"].includes(key),
          ) ||
          Object.values(s.cleanupReceipts).some(
            (receipt) =>
              !receipt ||
              typeof receipt.key !== "string" ||
              typeof receipt.digest !== "string" ||
              !Number.isSafeInteger(receipt.generation) ||
              receipt.generation < 1 ||
              Buffer.byteLength(receipt.key) > 160 ||
              Buffer.byteLength(receipt.digest) > 128,
          ))) ||
      !["ready", "running", "settled", "closing"].includes(s.phase)
    )
      throw new Error("Invalid worker state");
    if (
      s.acceptanceScope !== undefined &&
      (!Number.isSafeInteger(s.acceptanceScope.revision) ||
        s.acceptanceScope.revision < 1 ||
        !Array.isArray(s.acceptanceScope.audit) ||
        s.acceptanceScope.audit.length > 1000 ||
        !Array.isArray(s.acceptanceScope.criteria) ||
        validateAcceptance(s.acceptanceScope.criteria).length !==
          s.acceptanceScope.criteria.length ||
        s.acceptanceScope.audit.some(
          (entry) =>
            !entry ||
            !Number.isSafeInteger(entry.revision) ||
            entry.revision < 2 ||
            entry.revision > s.acceptanceScope!.revision ||
            !Array.isArray(entry.previous) ||
            !Array.isArray(entry.criteria) ||
            !entry.reason ||
            Buffer.byteLength(entry.reason) > 1000 ||
            !/^[a-f0-9]{32}$/.test(entry.workerEpoch) ||
            typeof entry.ownerSessionId !== "string" ||
            !entry.ownerSessionId ||
            Buffer.byteLength(entry.ownerSessionId) > 512 ||
            validateAcceptance(entry.previous).length < 1 ||
            validateAcceptance(entry.criteria).length < 1 ||
            !Number.isSafeInteger(entry.attempt) ||
            typeof entry.requestId !== "string",
        ))
    )
      throw new Error("Invalid worker acceptance scope");
    if (
      s.outcomeScopeRevision !== undefined &&
      (!Number.isSafeInteger(s.outcomeScopeRevision) || s.outcomeScopeRevision < 1)
    )
      throw new Error("Invalid worker outcome scope revision");
    if (s.acceptanceScope !== undefined) {
      const manifest = this.readManifest();
      const initialRevision = manifest.acceptanceRevision ?? 1;
      if (
        s.acceptanceScope.revision !== initialRevision + s.acceptanceScope.audit.length ||
        (s.acceptanceScope.audit.length > 0 &&
          (s.acceptanceScope.audit.at(-1)?.revision !== s.acceptanceScope.revision ||
            JSON.stringify(s.acceptanceScope.audit.at(-1)?.criteria) !==
              JSON.stringify(s.acceptanceScope.criteria))) ||
        s.acceptanceScope.audit.some(
          (entry) =>
            entry.ownerSessionId !== manifest.ownerSessionId ||
            entry.attempt !== manifest.attempt ||
            entry.workerEpoch !== manifest.workerEpoch ||
            !entry.criteria.every((criterion) => entry.previous.includes(criterion)),
        )
      )
        throw new Error("Worker acceptance audit identity or revision changed");
    }
    if (s.parentCancelledIdle !== undefined && s.parentCancelledIdle !== true)
      throw new Error("Invalid idle cancellation marker");
    if (s.turnsCancelled !== undefined && s.turnsCancelled !== true)
      throw new Error("Invalid turn cancellation marker");
    if (
      (s.reportWake !== undefined && s.reportWake !== true) ||
      (s.waitingReport !== undefined && s.waitingReport !== true) ||
      (s.reportOutcome !== undefined && typeof s.reportOutcome !== "string") ||
      (s.waitingJobIds !== undefined &&
        (!Array.isArray(s.waitingJobIds) ||
          s.waitingJobIds.length > 1000 ||
          s.waitingJobIds.some((id) => !/^job-[a-f0-9]{24}$/.test(id))))
    )
      throw new Error("Invalid worker report state");
    if (
      s.autoContinuation !== undefined &&
      (!s.autoContinuation ||
        typeof s.autoContinuation.used !== "boolean" ||
        typeof s.autoContinuation.inhibited !== "boolean")
    )
      throw new Error("Invalid worker continuation state");
    if (
      s.interactions !== undefined &&
      (!Array.isArray(s.interactions) ||
        s.interactions.length > 64 ||
        s.interactions.some(
          (item) =>
            !item ||
            typeof item.id !== "string" ||
            typeof item.workerEpoch !== "string" ||
            item.workerEpoch !== this.readManifest().workerEpoch ||
            !item.request ||
            !["permission", "questionnaire", "background_job"].includes(item.request.kind),
        ))
    )
      throw new Error("Invalid worker interactions");
    if (reconcileTimeline) {
      const latest = this.readTimeline().at(-1)?.sequence;
      if (latest !== undefined && latest > s.sequence) s.sequence = latest;
    }
    return s;
  }
  writeState(state: WorkerState): void {
    atomicPrivateJson(this.path("state.json"), state);
  }
  appendTimeline(event: TuiWorkerEvent): void {
    const path = this.path("timeline.jsonl");
    const bytes = Buffer.from(`${JSON.stringify(event)}\n`);
    const fd = openSync(
      path,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid()) ||
        stat.size + bytes.length > MAX_WORKER_TIMELINE_BYTES
      )
        throw new Error("Worker timeline capacity or ownership check failed");
      if (stat.size > 0) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, stat.size - 1);
        if (last[0] !== 10) {
          const chunkSize = 4096;
          let cursor = stat.size,
            boundary = -1;
          while (cursor > 0 && boundary < 0) {
            const start = Math.max(0, cursor - chunkSize),
              chunk = Buffer.alloc(cursor - start);
            readSync(fd, chunk, 0, chunk.length, start);
            const newline = chunk.lastIndexOf(10);
            if (newline >= 0) boundary = start + newline + 1;
            else cursor = start;
          }
          ftruncateSync(fd, Math.max(0, boundary));
        }
      }
      let offset = 0;
      while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  readRpcLogTail(kind: "stdout" | "stderr", maximum = 512 * 1024): string {
    if (!Number.isSafeInteger(maximum) || maximum < 1 || maximum > 2 * 1024 * 1024)
      throw new Error("Invalid RPC log read bound");
    const fd = openSync(this.path(`rpc.${kind}.log`), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error("Unsafe RPC worker log");
      const length = Math.min(stat.size, maximum),
        buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
      return buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
  }
  trimRpcLogs(maximum = 512 * 1024): void {
    if (!Number.isSafeInteger(maximum) || maximum < 1024 || maximum > 2 * 1024 * 1024)
      throw new Error("Invalid RPC log bound");
    for (const name of ["rpc.stdout.log", "rpc.stderr.log"]) {
      let fd: number;
      try {
        fd = openSync(this.path(name), constants.O_RDWR | constants.O_NOFOLLOW);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      try {
        const stat = fstatSync(fd);
        if (
          !stat.isFile() ||
          (stat.mode & 0o077) !== 0 ||
          (process.getuid && stat.uid !== process.getuid())
        )
          throw new Error("Unsafe RPC worker log");
        if (stat.size <= maximum) continue;
        const tail = Buffer.alloc(maximum);
        let read = 0;
        while (read < tail.length) {
          const count = readSync(fd, tail, read, tail.length - read, stat.size - maximum + read);
          if (!count) break;
          read += count;
        }
        ftruncateSync(fd, 0);
        let written = 0;
        while (written < read) written += writeSync(fd, tail, written, read - written, written);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
  }
  readTimeline(): TuiWorkerEvent[] {
    const path = this.path("timeline.jsonl");
    let fd: number;
    try {
      fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const stat = fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.size > MAX_WORKER_TIMELINE_BYTES ||
        (stat.mode & 0o077) !== 0 ||
        (process.getuid && stat.uid !== process.getuid())
      )
        throw new Error("Unsafe worker timeline");
      const bytes = Buffer.alloc(stat.size);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) break;
        offset += count;
      }
      const completeEnd = bytes.subarray(0, offset).lastIndexOf(10) + 1;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, completeEnd));
      const events: TuiWorkerEvent[] = [];
      const workerEpoch = this.readManifest().workerEpoch;
      let previousSequence = 0;
      for (const line of text.split("\n")) {
        if (!line) continue;
        const event = JSON.parse(line);
        if (
          event?.protocol !== 1 ||
          event.workerEpoch !== workerEpoch ||
          !Number.isSafeInteger(event.sequence) ||
          event.sequence <= previousSequence ||
          typeof event.timestamp !== "string" ||
          typeof event.kind !== "string"
        )
          throw new Error("Invalid worker timeline event");
        previousSequence = event.sequence;
        events.push(event as TuiWorkerEvent);
      }
      return events;
    } finally {
      closeSync(fd);
    }
  }
  report(sequence: number, report: unknown): string {
    return this.artifact("report", sequence, report);
  }
  /** Failed cleanup evidence is not a seal or successful job-cleanup receipt. */
  retainWorktreeReapFailure(error: unknown): string {
    const message = (error instanceof Error ? error.message : String(error)).replace(
      /\n?Full worktree cleanup failure report: .+$/,
      "",
    );
    const report = (error as any)?.report;
    const workerEpoch = this.readManifest().workerEpoch;
    const identity = createHash("sha256")
      .update(JSON.stringify({ workerEpoch, message, report }))
      .digest("hex");
    const path = this.path(`job-cleanup-refusal-${identity}.json`);
    if (existsSync(path)) {
      const existing = readPrivateJson(path) as {
        workerEpoch?: string;
        worktreeCleanupFailed?: boolean;
        message?: string;
        report?: unknown;
      };
      if (
        existing.workerEpoch !== workerEpoch ||
        existing.worktreeCleanupFailed !== true ||
        existing.message !== message ||
        JSON.stringify(existing.report) !== JSON.stringify(report)
      )
        throw new Error("Retained worktree refusal evidence identity mismatch");
    } else {
      atomicPrivateJson(path, {
        workerEpoch,
        retainedAt: new Date().toISOString(),
        worktreeCleanupFailed: true,
        message,
        report,
      });
    }
    return path;
  }
  artifact(
    kind: "report" | "notification" | "outcome" | "job-cleanup",
    sequence: number,
    report: unknown,
  ): string {
    const name = `${kind}-${sequence}-${randomBytes(8).toString("hex")}.json`;
    // Reports are independent immutable snapshots, not the bounded event ring.
    // Random suffix also retains a report orphaned by a crash before state commit.
    atomicPrivateJson(this.path(name), report);
    return this.path(name);
  }
}
