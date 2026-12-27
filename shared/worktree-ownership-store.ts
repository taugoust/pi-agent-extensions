/** The worktree ownership registry on disk. Callers pass its directory, so it needs no Pi SDK. */
import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { pathIdentity } from "../workflows/worktree/git.ts";
import { validateWorktreeCompletion } from "./worktree-completion-machine.ts";
import { worktreeLock } from "./worktree-lock.ts";
import type { OwnedWorktree, WorktreeReap } from "./worktree-contract.ts";
import type { WorktreeIdentity } from "./worktree-contract.ts";

export function validateReap(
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
export const recordFile = (owner: string, task: string, root: string) =>
  join(root, `${createHash("sha256").update(`${owner}\0${task}`).digest("hex")}.json`);
export const validDirectoryIdentity = (identity: unknown) =>
  !!identity &&
  typeof identity === "object" &&
  ["dev", "ino", "birthtimeMs"].every(
    (key) => typeof (identity as any)[key] === "string" && !!(identity as any)[key],
  ) &&
  ((identity as any).fsType === undefined || typeof (identity as any).fsType === "string");
export const validPhysicalIdentity = (identity: unknown) =>
  validDirectoryIdentity(identity) &&
  ((identity as any).gitDir === undefined ||
    (typeof (identity as any).gitDir === "string" && isAbsolute((identity as any).gitDir)));
export async function syncRegistry(path: string) {
  const directory = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
export function privateRecord(stat: Awaited<ReturnType<typeof fs.lstat>>) {
  return (
    stat.isFile() &&
    !stat.isSymbolicLink() &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o777) === 0o600 &&
    stat.size <= 16384
  );
}
export async function readOwnedWorktree(path: string, root: string, signal?: AbortSignal) {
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

export const pathMembershipRoot = (root: string) => join(root, "paths-v1");
export const pathMembership = (path: string, root: string) =>
  join(pathMembershipRoot(root), createHash("sha256").update(pathIdentity(path)).digest("hex"));
export async function privateDirectory(path: string) {
  const stat = await fs.lstat(path);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (stat.mode & 0o777) !== 0o700 ||
    stat.uid !== process.getuid?.()
  )
    throw new Error("Worktree ownership directory unavailable");
}
export async function publishPathMembership(record: OwnedWorktree, root: string) {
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
export async function openPathMembership(agentDir: string, migrate: boolean) {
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
      const record = await readOwnedWorktree(join(records, file), records);
      if (record) await publishPathMembership(record, records);
    }
    await fs.mkdir(ready, { mode: 0o700 });
    await syncRegistry(root);
    await syncRegistry(records);
  } finally {
    await release();
  }
}
export async function privateRegistry(root: string) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await privateDirectory(root);
}
export function validateBorrowers(value: OwnedWorktree["borrowers"]) {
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
