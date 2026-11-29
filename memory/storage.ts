import { lstat, mkdir, realpath, statfs } from "node:fs/promises";
import { existsSync, lstatSync, realpathSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const NETWORK_FILESYSTEMS = new Set([
  0x6969, // NFS
  0xff534d42, // CIFS/SMB
  0x517b, // SMB2
  0x65735546, // FUSE (conservative: remote and local FUSE cannot be distinguished)
  0x00c36400, // Ceph
  0x0bd00bd0, // Lustre
  0x01021997, // 9P
]);

export type StorageOps = {
  realpath: typeof realpath;
  statfs: typeof statfs;
  mkdir: typeof mkdir;
  lstat: typeof lstat;
};

const defaultOps: StorageOps = { realpath, statfs, mkdir, lstat };

export function stateDatabasePath(env = process.env): string {
  const home = env.HOME || process.env.HOME || homedir();
  const stateHome = env.XDG_STATE_HOME || join(home, ".local", "state");
  return resolve(stateHome, "pi-memory", "memory.db");
}

async function rejectFileSymlink(path: string, ops: StorageOps): Promise<void> {
  try {
    const metadata = await ops.lstat(path);
    if (metadata.isSymbolicLink()) {
      throw new Error(`pi-memory refuses symlinked database files: ${path}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function nearestExistingPath(path: string, ops: StorageOps): Promise<string> {
  let candidate = path;
  while (true) {
    try {
      return await ops.realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        if ((await ops.lstat(candidate)).isSymbolicLink()) {
          throw new Error(`pi-memory refuses unresolved symlink paths: ${candidate}`);
        }
      } catch (linkError) {
        if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError;
      }
      const parent = dirname(candidate);
      if (parent === candidate) throw error;
      candidate = parent;
    }
  }
}

function assertLocalType(path: string, type: number): void {
  const filesystemType = type >>> 0;
  const isDarwinNfs = process.platform === "darwin" && filesystemType === 2;
  if (NETWORK_FILESYSTEMS.has(filesystemType) || isDarwinNfs) {
    throw new Error(`pi-memory refuses network filesystem storage: ${path}`);
  }
}

export function assertLocalFilesystemSync(path: string): void {
  const paths = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`];
  for (const candidate of paths) {
    try {
      if (lstatSync(candidate).isSymbolicLink()) {
        throw new Error(`pi-memory refuses symlinked database files: ${candidate}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    let existing = candidate;
    while (!existsSync(existing)) {
      const parent = dirname(existing);
      if (parent === existing)
        throw new Error(`Could not resolve local storage path: ${candidate}`);
      existing = parent;
    }
    assertLocalType(candidate, statfsSync(realpathSync(existing)).type);
  }
}

export async function assertLocalFilesystem(
  path: string,
  ops: StorageOps = defaultOps,
): Promise<void> {
  const paths = [path, `${path}-wal`, `${path}-shm`, `${path}-journal`, dirname(path)];
  for (const candidate of paths) {
    if (candidate !== dirname(path)) await rejectFileSymlink(candidate, ops);
    const existingPath = await nearestExistingPath(candidate, ops);
    const filesystem = await ops.statfs(existingPath);
    assertLocalType(candidate, Number(filesystem.type));
  }
}

export async function prepareDatabasePath(
  path: string,
  ops: StorageOps = defaultOps,
): Promise<string> {
  const absolutePath = resolve(path);
  await assertLocalFilesystem(absolutePath, ops);
  await ops.mkdir(dirname(absolutePath), { recursive: true, mode: 0o700 });
  await assertLocalFilesystem(absolutePath, ops);
  return absolutePath;
}

export async function openLocalDatabase<T>(
  path: string,
  create: (path: string) => T,
  ops: StorageOps = defaultOps,
): Promise<T> {
  const preparedPath = await prepareDatabasePath(path, ops);
  return create(preparedPath);
}
