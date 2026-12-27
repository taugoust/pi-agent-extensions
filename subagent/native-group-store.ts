import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  opendirSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { borrowObserverLock, ownerLockPath, takeOwnerLock } from "./owner-lock.ts";
import { atomicPrivateJson, privateDirectory, readPrivateJson } from "./tui-worker-store.ts";
import { physicalPath } from "./physical-path.ts";

type MembershipGroup = {
  id: string;
  owner: string;
  children: Array<{
    childId: string;
    taskId: string;
    activityCwd?: string;
    spec: { cwd: string; worktreeInfo?: { path: string } };
  }>;
};
const jobPattern = /^subagent-job-[a-f0-9]{24}$/;
const kinds = ["owner", "child", "task", "path", "jobs"];
type Receipt = { owner: string; keys: Array<[string, string]> };
const membershipRoot = (root: string) => join(root, "group-membership-v1");
const markerPath = (root: string) => join(membershipRoot(root), "complete.json");
const receiptPath = (root: string, id: string) => join(membershipRoot(root), "jobs", `${id}.json`);
const keyPath = (root: string, kind: string, key: string) =>
  join(membershipRoot(root), kind, createHash("sha256").update(key).digest("hex"));

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readReceipt(root: string, id: string): Receipt {
  const receipt = readPrivateJson(receiptPath(root, id)) as Receipt;
  if (
    typeof receipt.owner !== "string" ||
    !Array.isArray(receipt.keys) ||
    receipt.keys.some(
      ([kind, key]) => !kinds.includes(kind) || kind === "jobs" || typeof key !== "string",
    )
  )
    throw new Error("Invalid native membership receipt");
  return receipt;
}

function memberships(group: MembershipGroup): Array<[string, string]> {
  const keys: Array<[string, string]> = [["owner", group.owner]];
  for (const child of group.children) {
    keys.push(["child", child.childId], ["task", child.taskId]);
    const intended = resolve(child.activityCwd ?? child.spec.worktreeInfo?.path ?? child.spec.cwd);
    let path = physicalPath(intended).path;
    for (;;) {
      keys.push(["path", path]);
      const parent = dirname(path);
      if (parent === path) break;
      path = parent;
    }
  }
  return keys;
}

/** Publish candidates before the source. Interrupted publication can only add stale candidates. */
export function publishNativeGroupMembership(root: string, group: MembershipGroup): void {
  if (!jobPattern.test(group.id)) throw new Error("Invalid native group identity");
  privateDirectory(join(membershipRoot(root), "jobs"), true);
  let previous: Array<[string, string]> = [];
  try {
    previous = readReceipt(root, group.id).keys;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const keys = [
    ...new Map(
      [...previous, ...memberships(group)].map((key) => [JSON.stringify(key), key]),
    ).values(),
  ];
  if (JSON.stringify(previous) !== JSON.stringify(keys))
    atomicPrivateJson(receiptPath(root, group.id), { owner: group.owner, keys });
  for (const [kind, key] of keys) {
    const directory = keyPath(root, kind, key);
    try {
      mkdirSync(directory, { mode: 0o700 });
      syncDirectory(dirname(directory));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    privateDirectory(directory);
    const path = join(directory, group.id);
    if (!existsSync(path)) atomicPrivateJson(path, null);
  }
}

/** Remove every published membership only after removing the source. */
export function removeNativeGroupMembership(
  root: string,
  group: Pick<MembershipGroup, "id">,
): void {
  const receipt = readReceipt(root, group.id);
  syncDirectory(join(root, "groups"));
  for (const [kind, key] of receipt.keys) {
    try {
      unlinkSync(join(keyPath(root, kind, key), group.id));
      syncDirectory(keyPath(root, kind, key));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  unlinkSync(receiptPath(root, group.id));
  syncDirectory(join(membershipRoot(root), "jobs"));
}

function sourceExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

/** Finish source-before-membership removal after a crash, under the exact owner's OS lease. */
export function cleanupNativeGroupMembership(root: string): void {
  const directory = privateDirectory(join(membershipRoot(root), "jobs"), true);
  for (const name of readdirSync(directory)) {
    const id = name.slice(0, -5);
    if (!name.endsWith(".json") || !jobPattern.test(id)) continue;
    const source = join(root, "groups", `${id}.json`);
    if (sourceExists(source)) continue;
    const receipt = readReceipt(root, id);
    const release = borrowObserverLock(ownerLockPath(root, receipt.owner));
    if (!release) continue;
    try {
      if (!sourceExists(source)) removeNativeGroupMembership(root, { id });
    } finally {
      release();
    }
  }
}

/** Called only by the existing upgrade floor after it has refused live old Pi and Paseo. */
export function initializeNativeGroupStore(root: string): void {
  const directory = privateDirectory(membershipRoot(root), true);
  if (existsSync(markerPath(root))) return;
  const release = takeOwnerLock(join(directory, "transition.flock"), { waitMs: 30_000 });
  if (!release) throw new Error("Native group membership transition is busy");
  try {
    if (existsSync(markerPath(root))) return;
    for (const kind of kinds) privateDirectory(join(directory, kind), true);
    const groups = join(root, "groups");
    for (const name of sourceExists(groups) ? readdirSync(groups) : []) {
      if (!jobPattern.test(name.slice(0, -5)) || !name.endsWith(".json")) continue;
      const group = readPrivateJson(join(root, "groups", name)) as MembershipGroup;
      if (`${group.id}.json` !== name || typeof group.owner !== "string")
        throw new Error("Invalid retained native group membership");
      publishNativeGroupMembership(root, group);
    }
    atomicPrivateJson(markerPath(root), { version: 1 });
    syncDirectory(root);
  } finally {
    release();
  }
}

/** Open ready membership or an empty root. Retained data requires the existing upgrade floor. */
export function openNativeGroupStore(root: string): void {
  const directory = privateDirectory(membershipRoot(root), true);
  if (existsSync(markerPath(root))) return;
  const release = takeOwnerLock(join(directory, "transition.flock"), { waitMs: 30_000 });
  if (!release) throw new Error("Native group membership initialization is busy");
  try {
    if (existsSync(markerPath(root))) return;
    const groups = opendirSync(join(root, "groups"));
    try {
      if (groups.readSync())
        throw new Error("Retained native groups require the existing shared upgrade floor");
    } finally {
      groups.closeSync();
    }
    for (const kind of kinds) privateDirectory(join(directory, kind), true);
    atomicPrivateJson(markerPath(root), { version: 1 });
    syncDirectory(root);
  } finally {
    release();
  }
}

function readMembership(root: string, kind: string, key: string, evidence?: Set<string>): string[] {
  evidence?.add(markerPath(root));
  evidence?.add(membershipRoot(root)).add(join(membershipRoot(root), kind));
  privateDirectory(membershipRoot(root));
  const marker = readPrivateJson(markerPath(root)) as { version: number };
  if (marker.version !== 1) throw new Error("Native group membership transition is incomplete");
  const directory = keyPath(root, kind, key);
  evidence?.add(directory);
  try {
    privateDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return readdirSync(directory, { withFileTypes: true }).map((entry) => {
    const path = join(directory, entry.name);
    evidence?.add(path);
    if (!entry.isFile() || !jobPattern.test(entry.name))
      throw new Error("Invalid native group membership entry");
    return entry.name;
  });
}

/** Read-only candidates. Always validate the exact source identity before using a candidate. */
export const readNativeOwnerGroups = (root: string, owner: string, evidence?: Set<string>) =>
  readMembership(root, "owner", owner, evidence);
export const readNativeChildGroups = (root: string, child: string, evidence?: Set<string>) =>
  readMembership(root, "child", child, evidence);
export const readNativeTaskGroups = (root: string, task: string, evidence?: Set<string>) =>
  readMembership(root, "task", task, evidence);
export const readNativePathGroups = (root: string, path: string, evidence?: Set<string>) =>
  readMembership(root, "path", resolve(path), evidence);
