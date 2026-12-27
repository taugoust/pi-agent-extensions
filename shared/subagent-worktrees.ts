import { spawn } from "node:child_process";
import {
  retained,
  step as provisionStep,
  transition,
  sameWorktreeIdentity,
} from "./worktree-provision-machine.ts";
export { sameWorktreeIdentity } from "./worktree-provision-machine.ts";
import { worktreeLock } from "./worktree-lock.ts";
import { withDeadline } from "./deadline.ts";
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, type Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  addWorktree,
  currentWorktreePath,
  defaultWorktreePath,
  listWorktrees,
  pathEntryExists,
  pathIdentity,
  resolveCommit,
  unresolvableSymlinkAncestor,
  validateBranch,
} from "../workflows/worktree/git.ts";
import { canonicalSubagentName, validateSubagentDisplayName } from "../subagent/tui-names.ts";
import { loadWorktreeSettings } from "../workflows/worktree/settings.ts";
import {
  sameWorktreeDirectoryIdentity,
  sameWorktreePhysicalIdentity,
  type WorktreeDirectoryIdentity,
  type WorktreePhysicalIdentity,
} from "./worktree-physical-identity.ts";

import type { WorkerWorktreeContext, WorktreeIdentity } from "./worker-worktree-context.ts";
export type WorktreeOption =
  | boolean
  | { changes?: "include" | "exclude"; base?: string; branch?: string };
export type WorktreeInfo = {
  path: string;
  branch: string;
  baseCommit: string;
  includedChanges: boolean;
  identity?: WorktreeIdentity;
  borrowed?: boolean;
};
export type WorktreeBorrower = WorktreeIdentity & {
  released: boolean;
  supervisor?: WorktreeIdentity;
};
const sameWorktreeTask = (a: WorktreeIdentity | undefined, b: WorktreeIdentity | undefined) =>
  !!a && !!b && a.ownerSessionId === b.ownerSessionId && a.taskId === b.taskId;
import { validateWorktreeCompletion, type WorktreeCompletion } from "./worktree-completion.ts";
export type WorktreeReap = {
  version: 1;
  phase: "intent" | "worktree-removed" | "cleaned";
  requestedAt: string;
  branchOid: string;
  branchIdentity?: string;
  branchName?: string;
  branchFsType?: string;
};
export type WorktreeReapAudit = {
  at: string;
  actorSessionId: string;
  root?: { ownerSessionId: string; taskId: string; childId: string };
  recordedIdentity: { ownerSessionId: string; taskId: string; childId: string };
  requestedRoot?: { ownerSessionId: string; taskId: string; childId: string };
  reason: string;
  path: string;
  recordedPhysicalIdentity?: { dev: string; ino: string; birthtimeMs: string };
  observedPathIdentity?: { dev: string; ino: string; birthtimeMs: string };
  provenance: "verified" | "uncertain" | "missing";
  uncertainty?: string;
};
export type OwnedWorktree = {
  borrowers?: WorktreeBorrower[];
  reapAudits?: WorktreeReapAudit[];
  reap?: WorktreeReap;
  completion?: WorktreeCompletion;
  retain?: boolean;
  version: 1;
  ownerSessionId: string;
  taskId: string;
  childId: string;
  title: string;
  canonicalDisplayName?: string;
  repo: string;
  commonDir: string;
  path: string;
  cwd: string;
  branch: string;
  baseCommit: string;
  includedChanges: boolean;
  /** Only set when this launch allocated a new branch, never for a reused attachment. */
  branchCreatedByChild?: true;
  createdAt: string;
  released: boolean;
  state: "preparing" | "ready" | "failed";
  physicalIdentity?: WorktreePhysicalIdentity;
  checkoutIdentity?: WorktreeDirectoryIdentity;
  error?: string;
};
const registry = () => join(getAgentDir(), "state", "subagent-worktrees-v1");
let warnedRegistryBacklog = false;
function validateReap(
  value: WorktreeReap | undefined,
  record: Pick<
    OwnedWorktree,
    "ownerSessionId" | "taskId" | "path" | "physicalIdentity" | "reapAudits"
  >,
) {
  const validIdentity = (identity: unknown) =>
    !!identity &&
    typeof identity === "object" &&
    ["dev", "ino", "birthtimeMs"].every((key) => typeof (identity as any)[key] === "string");
  const validTuple = (tuple: unknown) =>
    !!tuple &&
    typeof tuple === "object" &&
    ["ownerSessionId", "taskId", "childId"].every(
      (key) => typeof (tuple as any)[key] === "string" && !!(tuple as any)[key],
    );
  if (
    record.reapAudits !== undefined &&
    (!Array.isArray(record.reapAudits) ||
      record.reapAudits.length > 32 ||
      record.reapAudits.some(
        (audit) =>
          !audit ||
          typeof audit.actorSessionId !== "string" ||
          !audit.actorSessionId ||
          typeof audit.reason !== "string" ||
          !audit.reason.trim() ||
          Buffer.byteLength(audit.reason) > 1000 ||
          audit.path !== record.path ||
          !Number.isFinite(Date.parse(audit.at)) ||
          !["verified", "uncertain", "missing"].includes(audit.provenance) ||
          (audit.recordedPhysicalIdentity !== undefined &&
            !validIdentity(audit.recordedPhysicalIdentity)) ||
          (audit.observedPathIdentity !== undefined &&
            !validIdentity(audit.observedPathIdentity)) ||
          (audit.uncertainty !== undefined &&
            (typeof audit.uncertainty !== "string" || audit.uncertainty.length > 2000)) ||
          !validTuple(audit.recordedIdentity) ||
          (audit.root !== undefined && !validTuple(audit.root)) ||
          (audit.requestedRoot !== undefined && !validTuple(audit.requestedRoot)),
      ))
  )
    throw new Error("Invalid worktree reap audit");
  if (!value) return;
  if (
    value.version !== 1 ||
    !["intent", "worktree-removed", "cleaned"].includes(value.phase) ||
    !Number.isFinite(Date.parse(value.requestedAt)) ||
    !/^[a-f0-9]{40,64}$/.test(value.branchOid) ||
    (value.branchIdentity !== undefined && !/^[a-f0-9]{64}$/.test(value.branchIdentity)) ||
    (value.branchName !== undefined &&
      (typeof value.branchName !== "string" || !value.branchName)) ||
    (value.branchFsType !== undefined && typeof value.branchFsType !== "string")
  )
    throw new Error("Invalid worktree reap record");
}
const recordFile = (owner: string, task: string, root = registry()) =>
  join(root, `${createHash("sha256").update(`${owner}\0${task}`).digest("hex")}.json`);
const validDirectoryIdentity = (identity: unknown) =>
  !!identity &&
  typeof identity === "object" &&
  ["dev", "ino", "birthtimeMs"].every(
    (key) => typeof (identity as any)[key] === "string" && !!(identity as any)[key],
  ) &&
  ((identity as any).fsType === undefined || typeof (identity as any).fsType === "string");
const validPhysicalIdentity = (identity: unknown) =>
  validDirectoryIdentity(identity) &&
  ((identity as any).gitDir === undefined ||
    (typeof (identity as any).gitDir === "string" && isAbsolute((identity as any).gitDir)));
export function worktreeOption(value: unknown): WorktreeOption | undefined {
  if (value === undefined) return;
  if (typeof value === "boolean") return value;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("worktree must be an object with optional changes, base and branch");
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).some((key) => !["changes", "base", "branch"].includes(key)) ||
    (v.changes !== undefined && !["include", "exclude"].includes(String(v.changes))) ||
    (v.base !== undefined &&
      (typeof v.base !== "string" ||
        !v.base.trim() ||
        v.base.length > 512 ||
        v.base.includes("\0"))) ||
    (v.branch !== undefined &&
      (typeof v.branch !== "string" ||
        !v.branch.trim() ||
        v.branch.length > 200 ||
        v.branch.includes("\0")))
  )
    throw new Error("Invalid worktree options");
  return v as WorktreeOption;
}
export async function worktreeGit(
  args: string[],
  cwd: string,
  signal?: AbortSignal,
  input?: Buffer,
): Promise<string> {
  const result = await gitClient(input).exec("git", args, { cwd, signal, timeout: 60_000 });
  // A killed Git has no useful stderr. Name why it stopped instead of a bare failure (#896).
  if (result.killed)
    throw new Error(
      result.stopReason === "aborted"
        ? `git ${args[0]} was cancelled because the request was cancelled`
        : result.stopReason === "output"
          ? `git ${args[0]} was stopped because its output passed 32 MiB`
          : `git ${args[0]} timed out after 60 s in ${cwd}`,
    );
  if (result.code !== 0)
    throw new Error(result.stderr.trim() || `git ${args[0]} failed with exit code ${result.code}`);
  return result.stdout;
}
function gitClient(input?: Buffer) {
  return {
    exec(
      command: string,
      args: string[],
      options: { cwd?: string; signal?: AbortSignal; timeout?: number } = {},
    ): Promise<any> {
      if (command !== "git") return Promise.reject(new Error("Only Git is allowed"));
      return new Promise((resolveResult, reject) => {
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        };
        for (const key of Object.keys(env))
          if (
            key.startsWith("GIT_CONFIG") ||
            [
              "GIT_DIR",
              "GIT_WORK_TREE",
              "GIT_INDEX_FILE",
              "GIT_COMMON_DIR",
              "GIT_OBJECT_DIRECTORY",
              "GIT_ALTERNATE_OBJECT_DIRECTORIES",
              "GIT_NAMESPACE",
            ].includes(key)
          )
            delete env[key];
        const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
          cwd: options.cwd,
          env,
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
        const out: Buffer[] = [],
          err: Buffer[] = [];
        let bytes = 0,
          killed = false;
        let stopReason: "timeout" | "aborted" | "output" | undefined;
        let force: ReturnType<typeof setTimeout> | undefined;
        const stop = (reason: "timeout" | "aborted" | "output") => {
          if (killed) return;
          killed = true;
          stopReason = reason;
          try {
            if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGTERM");
            else child.kill();
          } catch {}
          force = setTimeout(() => {
            try {
              if (child.pid && process.platform !== "win32") process.kill(-child.pid, "SIGKILL");
              else child.kill("SIGKILL");
            } catch {}
          }, 1000);
          force.unref();
        };
        const timer = setTimeout(() => stop("timeout"), options.timeout ?? 15_000);
        const onAbort = () => stop("aborted");
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) onAbort();
        child.stdout.on("data", (b) => {
          bytes += b.length;
          if (bytes > 32 * 1024 * 1024) stop("output");
          else out.push(b);
        });
        child.stderr.on("data", (b) => {
          bytes += b.length;
          if (bytes > 32 * 1024 * 1024) stop("output");
          else err.push(b);
        });
        const cleanup = () => {
          clearTimeout(timer);
          if (force) clearTimeout(force);
          options.signal?.removeEventListener("abort", onAbort);
        };
        child.once("error", (error) => {
          cleanup();
          reject(error);
        });
        child.once("close", (code) => {
          cleanup();
          try {
            resolveResult({
              code: code ?? 1,
              stdout: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(out)),
              stderr: Buffer.concat(err).toString("utf8"),
              killed,
              stopReason,
            });
          } catch {
            reject(
              new Error(
                "Git output contains unsupported non-UTF-8 data. No lossy snapshot is allowed",
              ),
            );
          }
        });
        child.stdin.on("error", () => undefined);
        child.stdin.end(input);
      });
    },
  };
}
export async function saveOwnedWorktree(record: OwnedWorktree) {
  if (
    (record.physicalIdentity !== undefined && !validPhysicalIdentity(record.physicalIdentity)) ||
    (record.checkoutIdentity !== undefined && !validDirectoryIdentity(record.checkoutIdentity))
  )
    throw new Error("Invalid worktree physical identity");
  if (record.completion)
    validateWorktreeCompletion(record.completion, record.ownerSessionId, record.taskId);
  validateReap(record.reap, record);
  validateBorrowers(record.borrowers);
  if (record.branchCreatedByChild !== undefined && record.branchCreatedByChild !== true)
    throw new Error("Invalid launch-created branch provenance");
  const document = JSON.stringify(record);
  if (Buffer.byteLength(document) > 16384)
    throw new Error(
      "Worktree ownership record exceeds the 16 KiB durable inventory limit. Audit history was " +
        "not dropped, so operator archival/review is required before retrying",
    );
  await ensurePathMembership();
  await publishPathMembership(record);
  const file = recordFile(record.ownerSessionId, record.taskId),
    temporary = `${file}.${randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(document);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, file);
  await syncRegistry();
}
async function syncRegistry(path = registry()) {
  const directory = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
function privateRecord(stat: Awaited<ReturnType<typeof fs.lstat>>) {
  return (
    stat.isFile() &&
    !stat.isSymbolicLink() &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o600 &&
    stat.size <= 16384
  );
}
export async function ownedWorktrees(
  owner?: string,
  signal?: AbortSignal,
): Promise<OwnedWorktree[]> {
  signal?.throwIfAborted();
  let files: string[];
  try {
    files = await fs.readdir(registry());
  } catch (error: any) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  const records: OwnedWorktree[] = [];
  const names = files.filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
  // Bound runaway filesystem work without turning an ordinary retention backlog into an outage.
  if (names.length > 10000)
    throw new Error(
      "Worktree ownership inventory exceeds its supported limit. Cleanup requires operator review",
    );
  if (names.length > 1000 && !warnedRegistryBacklog) {
    console.warn("Worktree registry has a retention backlog. Finished records await pruning.");
    warnedRegistryBacklog = true;
  }
  for (const file of names) {
    const record = await readOwnedWorktree(join(registry(), file), signal);
    if (record && (!owner || record.ownerSessionId === owner)) records.push(record);
  }
  return records;
}

export async function worktreesNeedingCleanup(
  records: OwnedWorktree[],
  root?: WorktreeIdentity,
  signal?: AbortSignal,
): Promise<OwnedWorktree[]> {
  const branches = new Map<string, Set<string>>(),
    pending: OwnedWorktree[] = [];
  for (const record of records) {
    if (
      record.reap?.phase !== "cleaned" ||
      sameWorktreeTask(record, root) ||
      record.borrowers?.some((borrower) => sameWorktreeTask(borrower, root))
    ) {
      pending.push(record);
      continue;
    }
    let refs = branches.get(record.commonDir);
    if (!refs) {
      refs = new Set(
        (
          await worktreeGit(
            ["for-each-ref", "--format=%(refname)", "refs/heads"],
            record.commonDir,
            signal,
          )
        )
          .trim()
          .split("\n"),
      );
      branches.set(record.commonDir, refs);
    }
    if (refs.has(`refs/heads/${record.branch}`)) pending.push(record);
  }
  return pending;
}

async function readOwnedWorktree(path: string, signal?: AbortSignal, root = registry()) {
  signal?.throwIfAborted();
  let record: OwnedWorktree;
  try {
    const handle = await fs.open(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await handle.stat();
      if (!privateRecord(before)) throw new Error("Invalid worktree ownership record");
      const bytes = Buffer.alloc(before.size + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      const after = await handle.stat();
      if (
        bytesRead !== before.size ||
        !privateRecord(after) ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        after.ctimeMs !== before.ctimeMs
      )
        throw new Error("Worktree ownership record changed during bounded read");
      record = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8")) as OwnedWorktree;
    } finally {
      await handle.close();
    }
  } catch (error) {
    // Finished records may be pruned after the directory inventory was read.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    record.version !== 1 ||
    !/^subagent-task-[a-f0-9]{24}$/.test(record.taskId) ||
    typeof record.ownerSessionId !== "string" ||
    !/^subagent-child-[a-f0-9]{24}$/.test(record.childId) ||
    typeof record.released !== "boolean" ||
    (record.branchCreatedByChild !== undefined && record.branchCreatedByChild !== true) ||
    ![record.path, record.repo, record.cwd, record.commonDir].every(
      (p) => typeof p === "string" && isAbsolute(p),
    ) ||
    (record.physicalIdentity !== undefined && !validPhysicalIdentity(record.physicalIdentity)) ||
    (record.checkoutIdentity !== undefined && !validDirectoryIdentity(record.checkoutIdentity)) ||
    recordFile(record.ownerSessionId, record.taskId, root) !== path
  )
    throw new Error("Invalid worktree ownership identity");
  if (record.completion)
    validateWorktreeCompletion(record.completion, record.ownerSessionId, record.taskId);
  validateReap(record.reap, record);
  if (record.retain !== undefined && typeof record.retain !== "boolean")
    throw new Error("Invalid worktree retention marker");
  validateBorrowers(record.borrowers);
  return record;
}

/** One task's record, freshly read and validated by its registry key. */
export async function ownedWorktree(owner: string, taskId: string, signal?: AbortSignal) {
  const record = await readOwnedWorktree(recordFile(owner, taskId), signal);
  return record?.ownerSessionId === owner && record.taskId === taskId ? record : undefined;
}

const pathMembershipRoot = (root = registry()) => join(root, "paths-v1");
const pathMembership = (path: string, root = registry()) =>
  join(pathMembershipRoot(root), createHash("sha256").update(pathIdentity(path)).digest("hex"));
async function privateDirectory(path: string) {
  const stat = await fs.lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== 0o700 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Worktree ownership directory unavailable");
}
async function publishPathMembership(record: OwnedWorktree, root = registry()) {
  const directory = pathMembership(record.path, root);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await privateDirectory(directory);
  const handle = await fs.open(
    join(directory, basename(recordFile(record.ownerSessionId, record.taskId, root))),
    constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!privateRecord(await handle.stat())) throw new Error("Unsafe worktree path membership");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await syncRegistry(directory);
  await syncRegistry(pathMembershipRoot(root));
}
/** Called only by the quiescent upgrade floor for retained records. */
export async function initializeWorktreePathMembership(agentDir: string) {
  await openPathMembership(agentDir, true);
}
async function ensurePathMembership() {
  await openPathMembership(getAgentDir(), false);
}
async function openPathMembership(agentDir: string, migrate: boolean) {
  const records = join(agentDir, "state", "subagent-worktrees-v1");
  await privateRegistry(records);
  const root = pathMembershipRoot(records),
    ready = join(root, "ready");
  const complete = async () => {
    try {
      await privateDirectory(root);
      await privateDirectory(ready);
      return true;
    } catch (error: any) {
      if (error.code !== "ENOENT") throw error;
      return false;
    }
  };
  if (await complete()) return;
  const release = await worktreeLock(join(records, "path-membership.lock"), { waitMs: 60_000 });
  if (!release) throw new Error("Worktree path membership transition is locked");
  try {
    if (await complete()) return;
    const files = (await fs.readdir(records)).filter((name) => /^[a-f0-9]{64}\.json$/.test(name));
    if (!migrate && files.length)
      throw new Error("Retained worktree ownership requires the quiescent upgrade floor");
    if (files.length > 10000) throw new Error("Worktree ownership migration capacity exceeded");
    await fs.mkdir(root, { mode: 0o700, recursive: true });
    await privateDirectory(root);
    for (const file of files) {
      const record = await readOwnedWorktree(join(records, file), undefined, records);
      if (record) await publishPathMembership(record, records);
    }
    await fs.mkdir(ready, { mode: 0o700 });
    await syncRegistry(root);
    await syncRegistry(records);
  } finally {
    await release();
  }
}
/** Complete cross-owner path membership. Exact records, not membership hints, grant ownership. */
export async function ownedWorktreesAtPath(path: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await ensurePathMembership();
  const directory = pathMembership(path);
  let files: string[];
  try {
    await privateDirectory(directory);
    files = await fs.readdir(directory);
  } catch (error: any) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  if (files.length > 10000) throw new Error("Worktree path membership capacity exceeded");
  const records: OwnedWorktree[] = [];
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) throw new Error("Invalid worktree path member");
    if (!privateRecord(await fs.lstat(join(directory, file))))
      throw new Error("Unsafe worktree path membership");
    const record = await readOwnedWorktree(join(registry(), file), signal);
    if (record && pathIdentity(record.path) === pathIdentity(path)) records.push(record);
  }
  return records;
}

/** A checkout's administrative directory and the physical identities of both, in this order. */
export async function observeWorktreeIdentity(
  path: string,
  signal?: AbortSignal,
  statCheckout: (path: string) => Promise<Stats> = fs.stat,
) {
  const gitDir = (
    await worktreeGit(["rev-parse", "--path-format=absolute", "--git-dir"], path, signal)
  ).trim();
  const realGitDir = await fs.realpath(gitDir),
    admin = await fs.stat(realGitDir),
    adminFs = await fs.statfs(realGitDir),
    checkout = await statCheckout(path),
    checkoutFs = await fs.statfs(path);
  const identity = (stat: Stats, fsType: number) => ({
    dev: String(stat.dev),
    ino: String(stat.ino),
    birthtimeMs: String(stat.birthtimeMs),
    fsType: String(fsType),
  });
  return {
    gitDir,
    physical: { ...identity(admin, adminFs.type), gitDir: realGitDir },
    checkout: identity(checkout, checkoutFs.type),
  };
}

/** Retention policy alone, assuming the checkout and branch are gone. */
function prunable(record: OwnedWorktree) {
  return provisionStep(retained(record), {
    type: "prune",
    canForget: true,
    pathAbsent: true,
    branchAbsent: true,
  }).ok;
}

/** Forget only finished metadata. The caller must prove that no attempt still needs it. */
export async function pruneOwnedWorktrees(
  canForget: (record: OwnedWorktree) => Promise<boolean>,
  owner?: string,
): Promise<number> {
  await ensurePathMembership();
  const candidates = await ownedWorktrees(owner);
  let removed = 0;
  for (const record of candidates) {
    // Probe retention policy before expensive observations. No deletion is authorized yet.
    if (!prunable(record)) continue;
    await serialized(record.ownerSessionId, record.taskId, async () => {
      const file = recordFile(record.ownerSessionId, record.taskId);
      let stat;
      try {
        stat = await fs.lstat(file);
      } catch (error: any) {
        if (error.code === "ENOENT") return;
        throw error;
      }
      if (!privateRecord(stat)) throw new Error("Invalid worktree ownership record");
      const current = JSON.parse(await fs.readFile(file, "utf8"));
      if (JSON.stringify(current) !== JSON.stringify(record)) return;
      if (!(await canForget(record))) return;
      try {
        await fs.lstat(record.path);
        return;
      } catch (error: any) {
        if (error.code !== "ENOENT") throw error;
      }
      if (record.completion && record.completion.phase !== "cleaned") {
        if (typeof record.branch !== "string" || !record.branch) return;
        const refs = await worktreeGit(
          ["for-each-ref", "--format=%(refname)", `refs/heads/${record.branch}`],
          record.commonDir,
        );
        if (refs.split("\n").includes(`refs/heads/${record.branch}`)) return;
      }
      if (!prunable(record)) return;
      await fs.unlink(file);
      await syncRegistry();
      await fs.rm(join(pathMembership(record.path), basename(file)), { force: true });
      await syncRegistry(pathMembership(record.path));
      await fs.unlink(`${file}.lock`);
      removed++;
    });
  }
  return removed;
}
/** Never recover a canonical name from historical title/task instruction text. */
export function recordedWorktreeName(spec: {
  displayName?: string;
  name?: string;
}): string | undefined {
  return spec.displayName !== undefined || spec.name !== undefined
    ? canonicalSubagentName("", spec.displayName, spec.name)
    : undefined;
}

/** Presentation of one recorded owner only; callers must first verify physical identity. */
export function recordedWorktreeOwner(record: OwnedWorktree) {
  let canonicalDisplayName: string | undefined;
  try {
    canonicalDisplayName = validateSubagentDisplayName(record.canonicalDisplayName);
  } catch {}
  return {
    ownerSessionId: record.ownerSessionId,
    taskId: record.taskId,
    childId: record.childId,
    ...(canonicalDisplayName ? { canonicalDisplayName } : {}),
  };
}
const save = saveOwnedWorktree;
const queues: Map<string, Promise<unknown>> = ((globalThis as any).__piWorktreeRegistryWritesV1 ??=
  new Map());
async function privateRegistry(root = registry()) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await privateDirectory(root);
}
/** Hold every repository's allocation lock, taken in sorted order, while `action` runs. */
export async function withRepositoryAllocations<T>(
  repositories: string[],
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
): Promise<T> {
  await privateRegistry();
  const releases: (() => Promise<void>)[] = [];
  try {
    for (const repository of [...new Set(repositories)].sort()) {
      const digest = createHash("sha256").update(repository).digest("hex");
      const lock = join(registry(), `allocation-${digest}.lock`);
      const release = await worktreeLock(lock, { waitMs: 60_000, signal });
      if (!release) throw new Error(`Repository allocation is locked. Inspect ${lock}`);
      releases.push(release);
    }
    return await action();
  } finally {
    for (const release of releases.reverse()) await release();
  }
}
/** Queue record mutations within this process. Another process holding the record fails fast. */
export async function serialized<T>(
  owner: string,
  taskId: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = recordFile(owner, taskId),
    previous = (queues.get(key) ?? Promise.resolve()).catch(() => undefined);
  const admitted = withDeadline(previous, 60_000, {
    what: `Waiting to update worktree ownership for ${owner}/${taskId}`,
  });
  const next = previous.then(async () => {
    await admitted;
    await privateRegistry();
    const lock = `${key}.lock`;
    const release = await worktreeLock(lock);
    if (!release) throw new Error(`Worktree ownership mutation is locked. Inspect ${lock}`);
    try {
      return await action();
    } finally {
      await release();
    }
  });
  queues.set(key, next);
  const clear = () => {
    if (queues.get(key) === next) queues.delete(key);
  };
  void next.then(clear, clear);
  await admitted;
  return await next;
}
function validateBorrowers(value: OwnedWorktree["borrowers"]) {
  const valid = (id: WorktreeIdentity) =>
    id &&
    typeof id.ownerSessionId === "string" &&
    !!id.ownerSessionId &&
    /^subagent-task-[a-f0-9]{24}$/.test(id.taskId) &&
    /^subagent-child-[a-f0-9]{24}$/.test(id.childId);
  if (
    value !== undefined &&
    (!Array.isArray(value) ||
      value.length > 32 ||
      value.some(
        (row) =>
          !valid(row) ||
          typeof row.released !== "boolean" ||
          (row.supervisor !== undefined && !valid(row.supervisor)),
      ) ||
      new Set(value.map((row) => `${row.ownerSessionId}\0${row.taskId}`)).size !== value.length)
  )
    throw new Error("Invalid worktree borrower inventory");
}
export async function releaseWorktree(owner: string, taskId: string, childId: string) {
  const identity = { ownerSessionId: owner, taskId, childId };
  const matches = (await ownedWorktrees()).filter(
    (row) => provisionStep(retained(row), { type: "release", identity }).ok,
  );
  for (const match of matches)
    await serialized(match.ownerSessionId, match.taskId, async () => {
      const record = await ownedWorktree(match.ownerSessionId, match.taskId);
      if (!record) throw new Error("Worktree attachment ownership disappeared during release");
      await save(transition(retained(record), { type: "release", identity }).record!);
    });
}
async function capture(repo: string, signal?: AbortSignal) {
  const status = await worktreeGit(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
    repo,
    signal,
  );
  const staged = await worktreeGit(
    [
      "diff",
      "--cached",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
      "--",
    ],
    repo,
    signal,
  );
  const unstaged = await worktreeGit(
    ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--"],
    repo,
    signal,
  );
  const paths = (
    await worktreeGit(["ls-files", "--others", "--exclude-standard", "-z"], repo, signal)
  )
    .split("\0")
    .filter(Boolean)
    .sort();
  const files: { path: string; bytes?: Buffer; link?: string; mode: number }[] = [];
  let size = Buffer.byteLength(staged) + Buffer.byteLength(unstaged);
  for (const path of paths) {
    if (
      isAbsolute(path) ||
      path.split(/[\\/]/).includes("..") ||
      path.split(/[\\/]/).includes(".git")
    )
      throw new Error("Unsafe untracked path");
    const source = join(repo, path),
      stat = await fs.lstat(source);
    if (!within(repo, await fs.realpath(dirname(source))))
      throw new Error("Untracked source escapes the repository");
    if (stat.isSymbolicLink())
      files.push({ path, link: await fs.readlink(source), mode: stat.mode & 0o777 });
    else {
      if (!stat.isFile() || stat.size + size > 32 * 1024 * 1024)
        throw new Error(
          "Untracked files exceed the snapshot limit or contain a nested repository/special file",
        );
      const parent = await fs.realpath(dirname(source));
      if (parent !== repo && !parent.startsWith(repo + sep))
        throw new Error("Untracked source escapes the repository");
      const handle = await fs.open(
        source,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      let bytes: Buffer;
      try {
        const before = await handle.stat();
        if (
          !before.isFile() ||
          before.ino !== stat.ino ||
          before.dev !== stat.dev ||
          before.size + size > 32 * 1024 * 1024
        )
          throw new Error("Untracked source changed");
        bytes = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < bytes.length) {
          const read = await handle.read(bytes, offset, bytes.length - offset, offset);
          if (!read.bytesRead) throw new Error("Untracked source changed");
          offset += read.bytesRead;
        }
        const after = await handle.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
          throw new Error("Untracked source changed");
      } finally {
        await handle.close();
      }
      size += bytes.length;
      files.push({ path, bytes, mode: stat.mode & 0o777 });
    }
  }
  if (size > 32 * 1024 * 1024) throw new Error("Working changes exceed the snapshot limit");
  const digest = createHash("sha256").update(status).update(staged).update(unstaged);
  for (const file of files)
    digest
      .update(file.path)
      .update(String(file.mode))
      .update(file.link ?? file.bytes!);
  return { status, staged, unstaged, files, digest: digest.digest("hex") };
}
type Child = {
  taskId: string;
  childId: string;
  spec: {
    task: string;
    name?: string;
    displayName?: string;
    cwd?: string;
    systemPrompt?: string;
    worktree?: WorktreeOption;
    worktreeInfo?: WorktreeInfo;
  };
};
function branchSlug(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/(?<=\d)\.(?=\d)/g, ".")
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/\.{2,}/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .replace(/-+/g, "-")
    .slice(0, 72)
    .replace(/[.-]+$/g, "")
    .replace(/\.lock$/i, "-lock");
  return slug || "work";
}
function conciseTaskSubject(value: string): string {
  const line = value
    .trim()
    .split(/\r?\n/, 1)[0]
    .split(/(?<=[.!?])\s+(?=[A-Z])/u, 1)[0]
    .split(/\s+[—–;]\s+/u, 1)[0];
  return line.split(/\s+/u).slice(0, 7).join(" ");
}
/** Human-facing branch suggestion; opaque ownership IDs stay only in registry metadata. */
export function descriptiveWorktreeBranch(
  spec: { task: string; displayName?: string; name?: string },
  override?: string,
): string {
  if (override !== undefined) return override;
  const task = spec.task.trim();
  const intent = new RegExp(
    String.raw`^(implement|add|create|build|introduce|fix|repair|resolve|upgrade|bump|update|` +
      String.raw`document|docs|documentation)\b[\s:,-]*`,
    "i",
  ).exec(task);
  const intentWord = intent?.[1].toLowerCase();
  const prefix =
    intentWord && /^(implement|add|create|build|introduce)$/.test(intentWord)
      ? "feat"
      : intentWord && /^(fix|repair|resolve)$/.test(intentWord)
        ? "fix"
        : intentWord && /^(upgrade|bump|update)$/.test(intentWord)
          ? "upgrade"
          : intentWord
            ? "docs"
            : undefined;
  const display = spec.displayName?.trim();
  const legacy = spec.name?.trim();
  const subject =
    display && !/^(worker|subagent|agent)$/i.test(display)
      ? display
      : legacy && !/^(worker|subagent|agent)$/i.test(legacy)
        ? legacy
        : conciseTaskSubject(
            intent ? task.slice(intent[0].length).replace(/\bto\s+(?=\d)/i, "") : task,
          );
  const slug = branchSlug(subject);
  return prefix ? `${prefix}/${slug}` : slug;
}
function branchConflicts(existing: Iterable<string>, candidate: string) {
  for (const branch of existing)
    if (
      branch === candidate ||
      branch.startsWith(`${candidate}/`) ||
      candidate.startsWith(`${branch}/`)
    )
      return branch;
  return undefined;
}
function availableBranchCandidates(base: string): string[] {
  const stems = [base, ...(base.includes("/") ? [base.replaceAll("/", "-")] : [])];
  return stems.flatMap((stem) =>
    Array.from({ length: 32 }, (_, index) => (index === 0 ? stem : `${stem}-${index + 1}`)),
  );
}
function within(root: string, path: string) {
  const part = relative(root, path);
  return !part || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
}
async function canonicalFuturePath(path: string): Promise<string> {
  let ancestor = resolve(path);
  const suffix: string[] = [];
  while (!pathEntryExists(ancestor)) {
    suffix.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  return join(await fs.realpath(ancestor), ...suffix);
}
function attachContext(child: Child, record: OwnedWorktree) {
  const note =
    `[Isolated worktree]\nWork in ${record.path} on branch ${record.branch}. The ` +
    `source checkout ${record.repo} is separate and must remain unchanged. Treat paths referring ` +
    `to that checkout as references. Make your edits in this worktree. Retain the worktree and ` +
    `branch for parent review. Do not merge or remove them automatically.`;
  if (!child.spec.systemPrompt?.includes(note))
    child.spec.systemPrompt = [child.spec.systemPrompt, note].filter(Boolean).join("\n\n");
}
function worktreeInfo(record: OwnedWorktree, borrowed = false): WorktreeInfo {
  return {
    path: record.path,
    branch: record.branch,
    baseCommit: record.baseCommit,
    includedChanges: record.includedChanges,
    identity: {
      ownerSessionId: record.ownerSessionId,
      taskId: record.taskId,
      childId: record.childId,
    },
    ...(borrowed ? { borrowed: true } : {}),
  };
}
async function validateReusableWorktree(record: OwnedWorktree, cwd: string, signal?: AbortSignal) {
  if (record.state !== "ready" || record.error || record.completion || record.reap || record.retain)
    throw new Error(
      "Retained worktree is failed, completed, retained as evidence or being removed. Owner " +
        "review required",
    );
  if (
    !record.physicalIdentity ||
    record.path === record.repo ||
    (await fs.realpath(record.path)) !== record.path ||
    !within(record.path, await fs.realpath(cwd))
  )
    throw new Error("Retained worktree physical identity or cwd changed");
  const common = (
    await worktreeGit(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      record.path,
      signal,
    )
  ).trim();
  const observed = await observeWorktreeIdentity(record.path, signal);
  if (
    common !== record.commonDir ||
    observed.gitDir !== observed.physical.gitDir ||
    !sameWorktreePhysicalIdentity(record.physicalIdentity, observed.physical) ||
    (record.checkoutIdentity !== undefined &&
      !sameWorktreeDirectoryIdentity(record.checkoutIdentity, observed.checkout))
  )
    throw new Error("Retained worktree physical identity changed");
  const trees = await listWorktrees(gitClient(), record.commonDir, signal);
  if (
    !trees.some(
      (row) =>
        row.path === record.path &&
        row.branch === record.branch &&
        row.lockedReason === undefined &&
        row.prunableReason === undefined,
    )
  )
    throw new Error("Retained worktree branch/path identity changed");
}

/** Prove that a Goal's retained integration checkout is its own exact harness worktree. */
export async function verifyOwnedIntegrationWorktree(
  owner: string,
  expected: WorktreeIdentity,
  info: WorktreeInfo,
): Promise<OwnedWorktree> {
  if (
    info.borrowed === true ||
    !info.identity ||
    !sameWorktreeIdentity(info.identity, expected) ||
    expected.ownerSessionId !== owner
  )
    throw new Error("Retained Goal checkout is not owned by its coordinator");
  const record = await ownedWorktree(owner, expected.taskId);
  if (
    !record ||
    record.ownerSessionId !== owner ||
    record.childId !== expected.childId ||
    record.path !== info.path ||
    record.branch !== info.branch ||
    record.baseCommit !== info.baseCommit
  )
    throw new Error("Retained Goal worktree registry identity changed");
  await validateReusableWorktree(record, record.cwd);
  return record;
}

/** A supervisor may lend its own launch checkout, but not a sibling's active checkout. */
function supervisingAttachments(
  record: OwnedWorktree,
  owner: string,
  supervision?: WorkerWorktreeContext,
): WorktreeIdentity[] {
  if (!supervision || supervision.sessionId !== owner) return [];
  if (sameWorktreeIdentity(record, supervision.self)) return [supervision.self];
  if (!sameWorktreeIdentity(record, supervision.worktree)) return [];
  const chain: WorktreeIdentity[] = [];
  let cursor: WorktreeIdentity | undefined = supervision.self;
  while (cursor) {
    if (chain.some((row) => sameWorktreeIdentity(row, cursor)))
      throw new Error("Worktree supervision attachment cycle");
    chain.push(cursor);
    if (sameWorktreeTask(cursor, record)) return chain;
    const borrower = record.borrowers?.find(
      (row) => sameWorktreeTask(row, cursor) && !row.released,
    );
    if (!borrower) return [];
    cursor = borrower.supervisor;
  }
  return chain;
}
export type WorktreeConflict = { jobId: string; childId: string; name: string };
export type WorktreeReuseActivity = (
  path: string,
  supervisors: WorktreeIdentity[],
) => Promise<WorktreeConflict | undefined>;
const worktreeConflictMessage = (conflict: WorktreeConflict) =>
  `Worker ${conflict.name} in job ${conflict.jobId} with child ${conflict.childId} ` +
  "is using this worktree. Cancel it or wait for it to finish, then retry.";
async function borrowWorktree(
  child: Child,
  owner: string,
  identity: WorktreeIdentity,
  signal: AbortSignal | undefined,
  current: () => boolean,
  supervision?: WorkerWorktreeContext,
  previousChildId?: string,
  activity?: WorktreeReuseActivity,
  onEffect?: () => void,
) {
  await serialized(identity.ownerSessionId, identity.taskId, async () => {
    const record = await ownedWorktree(identity.ownerSessionId, identity.taskId);
    if (!record || !sameWorktreeTask(record, identity))
      throw new Error("Retained worktree ownership identity changed");
    const supervisors = supervisingAttachments(record, owner, supervision);
    if (record.ownerSessionId !== owner && !supervisors.length)
      throw new Error(
        "Worktree is not owned by this supervising parent. Foreign ownership cannot be reused",
      );
    await validateReusableWorktree(record, child.spec.cwd!, signal);
    if (!record.released && !supervisors.some((row) => sameWorktreeIdentity(row, record)))
      throw new Error("Worktree creator is still attached. Reap it before replacement reuse");
    const borrowers = record.borrowers ?? [],
      prior = borrowers.find((row) => row.ownerSessionId === owner && row.taskId === child.taskId);
    if (previousChildId && (!prior || prior.childId !== previousChildId || !prior.released))
      throw new Error("Retained borrower replacement identity changed or was not released");
    if (
      borrowers.some(
        (row) => !row.released && !supervisors.some((id) => sameWorktreeIdentity(id, row)),
      )
    )
      throw new Error("Worktree has a conflicting active borrower. Reap it before reuse");
    if (!activity)
      throw new Error("Managed worktree activity inspection unavailable. Refusing reuse");
    const conflict = await activity(record.path, supervisors);
    if (conflict) throw new Error(worktreeConflictMessage(conflict), { cause: conflict });
    if (signal?.aborted || !current()) throw new Error("Worktree reuse context changed");
    const attachment: WorktreeBorrower = {
      ownerSessionId: owner,
      taskId: child.taskId,
      childId: child.childId,
      released: false,
      ...(supervisors.length ? { supervisor: supervision!.self } : {}),
    };
    if (!prior && borrowers.length >= 32)
      throw new Error("Worktree attachment history is full. Owner review required");
    onEffect?.();
    await save(
      transition(retained(record), {
        type: "borrow",
        attachment,
        supervisors,
        previousChildId,
        reusable: true,
        activityClear: true,
        contextCurrent: true,
      }).record!,
    );
    child.spec.cwd = await fs.realpath(child.spec.cwd!);
    child.spec.worktreeInfo = worktreeInfo(record, true);
    attachContext(child, record);
  });
}
/**
 * Preflight every requested tree before creating any; never mutate the parent's index or
 * checkout.
 */
export async function provisionWorktrees(
  children: Child[],
  owner: string,
  signal: AbortSignal | undefined,
  current: () => boolean,
  resume = false,
  supervision?: WorkerWorktreeContext,
  previousChildId?: string,
  activity?: WorktreeReuseActivity,
  onEffect?: () => void,
) {
  try {
    await provision(
      children,
      owner,
      signal,
      current,
      resume,
      supervision,
      previousChildId,
      activity,
      onEffect,
    );
  } catch (error) {
    for (const child of children) {
      if (!child.spec.worktree) continue;
      const record = await ownedWorktree(owner, child.taskId);
      if (record?.childId === child.childId) {
        onEffect?.();
        await releaseWorktree(owner, child.taskId, child.childId);
      }
    }
    throw error;
  }
}
/** The checkout containing the child's cwd. */
async function sourceRepository(child: Child, signal?: AbortSignal) {
  const sourceCwd = await fs.realpath(child.spec.cwd!);
  try {
    return { sourceCwd, repo: await currentWorktreePath(gitClient(), sourceCwd, signal) };
  } catch (error) {
    throw new Error(
      `Automatic worktree requires a Git repository cwd. Discover/select its repository first, ` +
        `or set worktree:false for intentional non-Git work. ${String(error)}`,
    );
  }
}
/**
 * The allocation locks a new worktree for the child needs. Ref names are repository-local, while
 * target paths are shared by repository basename under the physical configured root.
 */
async function allocationScope(
  child: Child,
  settings: { effectiveRoot: string },
  signal?: AbortSignal,
) {
  const { repo } = await sourceRepository(child, signal);
  const commonDir = (
    await worktreeGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo, signal)
  ).trim();
  const mainPath = (await listWorktrees(gitClient(), repo, signal))[0]?.path ?? repo;
  const namespace = await canonicalFuturePath(resolve(settings.effectiveRoot, basename(mainPath)));
  return [commonDir, `target-namespace:${namespace}`];
}
async function provision(
  children: Child[],
  owner: string,
  signal: AbortSignal | undefined,
  current: () => boolean,
  resume: boolean,
  supervision?: WorkerWorktreeContext,
  previousChildId?: string,
  activity?: WorktreeReuseActivity,
  onEffect?: () => void,
) {
  const requested = children.filter(
    (child) => child.spec.worktree !== undefined && child.spec.worktree !== false,
  );
  if (resume || !requested.length)
    return provisionUnlocked(
      children,
      owner,
      signal,
      current,
      resume,
      supervision,
      previousChildId,
      activity,
      undefined,
      onEffect,
    );
  const allocationKeys: string[] = [];
  const settings = await loadWorktreeSettings();
  if (settings.kind === "invalid") throw new Error("Worktree settings are invalid");
  for (const child of requested) {
    worktreeOption(child.spec.worktree);
    allocationKeys.push(...(await allocationScope(child, settings, signal)));
  }
  const reserved = new Set(allocationKeys);
  return withRepositoryAllocations(allocationKeys, signal, async () => {
    for (const child of requested) {
      const scope = await allocationScope(child, settings, signal);
      if (!scope.every((key) => reserved.has(key)))
        throw new Error(
          "Repository or worktree target namespace changed during allocation. Retry after owner " +
            "review",
        );
    }
    return provisionUnlocked(
      children,
      owner,
      signal,
      current,
      resume,
      supervision,
      previousChildId,
      activity,
      settings,
      onEffect,
    );
  });
}
async function provisionUnlocked(
  children: Child[],
  owner: string,
  signal: AbortSignal | undefined,
  current: () => boolean,
  resume: boolean,
  supervision?: WorkerWorktreeContext,
  previousChildId?: string,
  activity?: WorktreeReuseActivity,
  settingsSnapshot?: Awaited<ReturnType<typeof loadWorktreeSettings>>,
  onEffect?: () => void,
) {
  const requested = children.filter(
    (child) => child.spec.worktree !== undefined && child.spec.worktree !== false,
  );
  if (!requested.length) return;
  if (resume) {
    for (const child of requested) {
      if (child.spec.worktreeInfo?.borrowed) {
        await borrowWorktree(
          child,
          owner,
          child.spec.worktreeInfo.identity!,
          signal,
          current,
          supervision,
          previousChildId,
          activity,
          onEffect,
        );
        continue;
      }
      await serialized(owner, child.taskId, async () => {
        const record = await ownedWorktree(owner, child.taskId);
        if (record?.completion)
          throw new Error(
            "Completed worktree cannot be resumed. Retained completion must be reviewed by its " +
              "owner",
          );
        if (record?.reap)
          throw new Error(
            "Worktree removal is recorded. Explicit owner recovery or a new task is required",
          );
        if (!record || record.state !== "ready" || record.cwd !== child.spec.cwd)
          throw new Error("Retained worktree identity is unavailable");
        await validateReusableWorktree(record, record.cwd, signal);
        const conflict = await activity?.(record.path, []);
        if (!activity || conflict)
          throw new Error(
            conflict
              ? worktreeConflictMessage(conflict)
              : "Managed worktree activity inspection is unavailable. Try resume again.",
            { cause: conflict },
          );
        if (
          !record.released ||
          (previousChildId && record.childId !== previousChildId) ||
          record.borrowers?.some((b) => !b.released)
        )
          throw new Error("Retained worktree has a conflicting attachment or replacement identity");
        if (
          !within(record.path, await fs.realpath(record.cwd)) ||
          (
            await worktreeGit(
              ["rev-parse", "--path-format=absolute", "--git-common-dir"],
              record.path,
              signal,
            )
          ).trim() !== record.commonDir
        )
          throw new Error("Retained worktree directory identity changed");
        const list = await listWorktrees(gitClient(), record.commonDir, signal);
        if (!list.some((row) => row.path === record.path && row.branch === record.branch))
          throw new Error("Retained worktree moved or was removed");
        if (signal?.aborted || !current()) throw new Error("Worktree resume context changed");
        onEffect?.();
        await save(
          transition(retained(record), {
            type: "resume",
            childId: child.childId,
            previousChildId,
            reusable: true,
            activityClear: true,
            contextCurrent: true,
          }).record!,
        );
        child.spec.worktreeInfo = worktreeInfo({ ...record, childId: child.childId });
        attachContext(child, record);
      });
    }
    return;
  }
  const settings = settingsSnapshot ?? (await loadWorktreeSettings());
  if (settings.kind === "invalid") throw new Error("Worktree settings are invalid");
  const plans = [];
  const reservedBranches = new Set<string>();
  const reservedPaths = new Set<string>();
  for (const child of requested) {
    const option = worktreeOption(child.spec.worktree)!;
    const { sourceCwd, repo } = await sourceRepository(child, signal);
    if (option === true) {
      const matches = (await ownedWorktrees()).filter((row) => row.path === repo);
      if (matches.length > 1)
        throw new Error("Ambiguous registered worktree ownership. Owner review required");
      if (matches.length) {
        await borrowWorktree(
          child,
          owner,
          matches[0],
          signal,
          current,
          supervision,
          undefined,
          activity,
          onEffect,
        );
        continue;
      }
    }
    const choice = typeof option === "object" ? option : {};
    if (!within(repo, sourceCwd)) throw new Error("Source cwd is outside its Git checkout");
    const status = await worktreeGit(
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      repo,
      signal,
    );
    if (status && !choice.changes)
      throw new Error(
        `Repository ${repo} has uncommitted changes. Set worktree.changes to "include" or ` +
          `"exclude".`,
      );
    const head = await resolveCommit(gitClient(), repo, "HEAD", signal);
    const base = await resolveCommit(gitClient(), repo, choice.base ?? "HEAD", signal);
    if (status && choice.changes === "include" && head !== base)
      throw new Error(
        "Including working changes requires HEAD as the base. Choose exclude for another commit",
      );
    let delta: Awaited<ReturnType<typeof capture>> | undefined;
    if (status && choice.changes === "include") {
      if ((await worktreeGit(["ls-files", "-u", "-z"], repo, signal)).length)
        throw new Error("Cannot include an unresolved merge index");
      const flags = (await worktreeGit(["ls-files", "-v", "-z"], repo, signal)).split("\0");
      if (flags.some((line) => /^[a-zS]/.test(line)))
        throw new Error("Cannot snapshot assume-unchanged or skip-worktree index entries");
      const submodules = await worktreeGit(
        [
          "submodule",
          "foreach",
          "--recursive",
          "--quiet",
          "git status --porcelain=v1 --untracked-files=all",
        ],
        repo,
        signal,
      );
      if (submodules.trim())
        throw new Error("Cannot include uncommitted changes inside submodules");
      delta = await capture(repo, signal);
    }
    const records = await listWorktrees(gitClient(), repo, signal);
    const suggestion = descriptiveWorktreeBranch(child.spec, choice.branch);
    // Validate the unmodified requested intent before adding a readable collision suffix.
    const baseBranch = await validateBranch(gitClient(), repo, suggestion, signal);
    if (baseBranch !== suggestion)
      throw new Error(
        "Worktree branch must be a literal name. Checkout shorthand is not supported",
      );
    const refs = (
      await worktreeGit(["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"], repo, signal)
    )
      .split(/\r?\n/)
      .filter(Boolean);
    let branch: string | undefined, path: string | undefined;
    const occupiedBranches = [
      ...refs,
      ...records.flatMap((row) => (row.branch ? [row.branch] : [])),
    ];
    for (const candidate of availableBranchCandidates(baseBranch)) {
      if (branchConflicts([...occupiedBranches, ...reservedBranches], candidate)) continue;
      const candidatePath = defaultWorktreePath(
        records[0]?.path ?? repo,
        candidate,
        settings.effectiveRoot,
      );
      if (unresolvableSymlinkAncestor(candidatePath))
        throw new Error(`Unsafe symlink ancestor for worktree target: ${candidatePath}`);
      if (pathEntryExists(candidatePath) || reservedPaths.has(candidatePath)) continue;
      branch = candidate;
      path = candidatePath;
      reservedBranches.add(branch);
      reservedPaths.add(path);
      break;
    }
    if (!branch || !path)
      throw new Error(
        `No safe branch/path available for ${baseBranch}. Namespace conflicts or all bounded ` +
          `candidate paths are occupied`,
      );
    let ancestor = dirname(path);
    const pathSuffix = [basename(path)];
    while (!pathEntryExists(ancestor)) {
      pathSuffix.unshift(basename(ancestor));
      ancestor = dirname(ancestor);
    }
    path = join(await fs.realpath(ancestor), ...pathSuffix);
    if (records.some((record) => within(record.path, path)))
      throw new Error("Automatic worktrees must be outside existing checkouts");
    if (
      pathEntryExists(path) ||
      unresolvableSymlinkAncestor(path) ||
      records.some((row) => row.branch === branch)
    )
      throw new Error(`Worktree target is occupied: ${path}`);
    const commonDir = (
      await worktreeGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo, signal)
    ).trim();
    const record: OwnedWorktree = {
      version: 1,
      ownerSessionId: owner,
      taskId: child.taskId,
      childId: child.childId,
      title: child.spec.name ?? child.spec.task.slice(0, 140),
      canonicalDisplayName: recordedWorktreeName(child.spec),
      repo,
      commonDir,
      path,
      cwd: join(path, relative(repo, sourceCwd)),
      branch,
      baseCommit: base,
      includedChanges: !!delta,
      branchCreatedByChild: true,
      createdAt: new Date().toISOString(),
      released: false,
      state: "preparing",
    };
    attachContext(child, record);
    if (Buffer.byteLength(child.spec.systemPrompt ?? "") > 64 * 1024)
      throw new Error("System prompt plus worktree context exceeds the worker limit");
    let machine = transition(
      { phase: "empty" },
      {
        type: "plan",
        record,
        dirty: !!status,
        changes: choice.changes,
        head,
        sourceInsideCheckout: within(repo, sourceCwd),
      },
    );
    machine = transition(machine, {
      type: "reserve",
      branchOccupied: records.some((row) => row.branch === branch),
      pathOccupied: pathEntryExists(path),
      unsafeSymlink: !!unresolvableSymlinkAncestor(path),
      insideCheckout: records.some((row) => within(row.path, path)),
    });
    plans.push({ child, record, choice, delta, head, machine });
  }
  const created: OwnedWorktree[] = [];
  try {
    for (const plan of plans)
      await serialized(owner, plan.record.taskId, async () => {
        if (signal?.aborted || !current()) throw new Error("Worktree launch context changed");
        const { record, delta, choice } = plan;
        const now = await worktreeGit(
          ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
          record.repo,
          signal,
        );
        if (now && (!choice.changes || (choice.changes === "include" && !delta)))
          throw new Error(
            "Repository became dirty during preparation. Retry with an explicit include or " +
              "exclude choice",
          );
        if (
          delta &&
          ((await resolveCommit(gitClient(), record.repo, "HEAD", signal)) !== plan.head ||
            (await capture(record.repo, signal)).digest !== delta.digest)
        )
          throw new Error("Source changes moved during snapshot preparation");
        plan.machine = transition(plan.machine, {
          type: "prepare",
          contextCurrent: !signal?.aborted && current(),
          sourceUnchanged: true,
        });
        onEffect?.();
        await save(plan.machine.record!);
        created.push(record);
        if (signal?.aborted || !current()) throw new Error("Worktree launch context changed");
        // Repository-scoped allocation is held from ref/path inspection through this mutation.
        // Any Git failure is ambiguous: retain this exact preparing record as failed and never
        // re-plan.
        await addWorktree(
          gitClient(),
          record.repo,
          { path: record.path, branch: record.branch, startOid: record.baseCommit },
          signal,
        );
        const target = await fs.lstat(record.path);
        if (
          !target.isDirectory() ||
          target.isSymbolicLink() ||
          !(await listWorktrees(gitClient(), record.repo, signal)).some(
            (row) => row.path === record.path && row.branch === record.branch,
          )
        )
          throw new Error("Created worktree identity changed");
        const observed = await observeWorktreeIdentity(record.path, signal);
        record.physicalIdentity = observed.physical;
        record.checkoutIdentity = observed.checkout;
        plan.machine = transition(plan.machine, {
          type: "added",
          valid: true,
          physicalIdentity: record.physicalIdentity,
          checkoutIdentity: record.checkoutIdentity,
        });
        await save(plan.machine.record!);
        await fs.chmod(record.path, 0o700);
        if (delta) {
          if (delta.staged)
            await worktreeGit(
              ["apply", "--index", "--binary", "-"],
              record.path,
              signal,
              Buffer.from(delta.staged),
            );
          if (delta.unstaged)
            await worktreeGit(
              ["apply", "--binary", "-"],
              record.path,
              signal,
              Buffer.from(delta.unstaged),
            );
          for (const file of delta.files) {
            const destination = join(record.path, file.path);
            let ancestor = dirname(destination);
            while (!pathEntryExists(ancestor)) ancestor = dirname(ancestor);
            if (!within(record.path, await fs.realpath(ancestor)))
              throw new Error("Untracked destination escapes the worktree");
            await fs.mkdir(dirname(destination), { recursive: true });
            const parent = await fs.realpath(dirname(destination));
            if (parent !== record.path && !parent.startsWith(record.path + sep))
              throw new Error("Untracked destination escapes the worktree");
            if (file.link !== undefined) await fs.symlink(file.link, destination);
            else await fs.writeFile(destination, file.bytes!, { mode: file.mode, flag: "wx" });
          }
          if (
            (await resolveCommit(gitClient(), record.repo, "HEAD", signal)) !== plan.head ||
            (await capture(record.repo, signal)).digest !== delta.digest
          )
            throw new Error("Source changed during snapshot copying");
        }
        if ((await resolveCommit(gitClient(), record.path, "HEAD", signal)) !== record.baseCommit)
          throw new Error("Created worktree HEAD changed");
        if (!(await fs.stat(record.cwd)).isDirectory())
          throw new Error("Selected cwd does not exist in the isolated version");
        record.cwd = await fs.realpath(record.cwd);
        if (!within(record.path, record.cwd))
          throw new Error("Selected cwd escapes the isolated worktree");
        if (
          !delta &&
          choice.changes !== "exclude" &&
          (await worktreeGit(
            ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
            record.repo,
            signal,
          ))
        )
          throw new Error(
            "Source became dirty during worktree creation. Retry with an explicit changes choice",
          );
        if (signal?.aborted || !current()) throw new Error("Worktree launch context changed");
        if (delta)
          plan.machine = transition(plan.machine, {
            type: "include",
            sourceUnchanged: true,
          });
        plan.machine = transition(plan.machine, {
          type: "ready",
          cwd: record.cwd,
          valid: true,
          contextCurrent: !signal?.aborted && current(),
        });
        Object.assign(record, plan.machine.record);
        await save(record);
        plan.child.spec.cwd = record.cwd;
        plan.child.spec.worktreeInfo = worktreeInfo(record);
        attachContext(plan.child, record);
      });
  } catch (error) {
    for (const record of created)
      await serialized(owner, record.taskId, async () => {
        const latest = await ownedWorktree(owner, record.taskId);
        await save(
          transition(retained({ ...record, ...latest }), {
            type: "failed",
            error: String(error),
          }).record!,
        );
      });
    throw new Error(
      `${error instanceof Error ? error.message : error}${
        created.length
          ? `. Retained worktrees ` + `for inspection: ${created.map((row) => row.path).join(", ")}`
          : ""
      }`,
    );
  }
}
