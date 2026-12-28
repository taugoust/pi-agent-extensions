import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { takeOwnerLockAsync } from "../subagent/owner-lock.ts";

const DEFAULT_LOCK_WAIT_MS = 60_000;

export type StorageLockResult<T> = {
  result: T;
  next?: string;
};

export interface AccountStorageBackend {
  readAsync<T>(
    reader: (current: string | undefined) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T>;
  withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T>;
}

export class FileAccountStorageBackend implements AccountStorageBackend {
  constructor(
    private readonly filePath: string,
    private readonly options: { waitMs?: number } = {},
  ) {}

  async readAsync<T>(
    reader: (current: string | undefined) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (!this.fileOrLockExistsForRead()) {
      const result = await reader(undefined);
      signal?.throwIfAborted();
      return result;
    }
    return this.locked(async (current) => ({ result: await reader(current) }), signal);
  }

  async withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const parent = dirname(this.filePath);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    chmodSync(parent, 0o700);
    return this.locked(mutator, signal);
  }

  private async locked<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    const release = await takeOwnerLockAsync(`${this.filePath}.flock`, {
      waitMs: this.options.waitMs ?? DEFAULT_LOCK_WAIT_MS,
      signal,
    });
    if (!release) throw Object.assign(new Error("Accounts file is locked."), { code: "ELOCKED" });
    try {
      signal?.throwIfAborted();
      const { result, next } = await mutator(readPrivateRegularFileIfExists(this.filePath));
      signal?.throwIfAborted();
      if (next !== undefined) this.writePrivate(next);
      return result;
    } finally {
      release();
    }
  }

  private fileOrLockExistsForRead(): boolean {
    if (pathEntryExists(this.filePath)) return true;
    if (pathEntryExists(`${this.filePath}.flock`)) return true;
    // Close the publication race between checking the file and its lock.
    return pathEntryExists(this.filePath);
  }

  private writePrivate(contents: string): void {
    const tempPath = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tempPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
      chmodSync(tempPath, 0o600);
      renameSync(tempPath, this.filePath);
      chmodSync(this.filePath, 0o600);
    } finally {
      rmSync(tempPath, { force: true });
    }
  }
}

function readPrivateRegularFileIfExists(filePath: string): string | undefined {
  return pathEntryExists(filePath) ? readPrivateRegularFile(filePath) : undefined;
}

function pathEntryExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function readPrivateRegularFile(filePath: string): string {
  const info = lstatSync(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Accounts path must be a regular file: ${filePath}`);
  }
  let descriptor: number | undefined;
  try {
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (!fstatSync(descriptor).isFile()) {
      throw new Error(`Accounts path must be a regular file: ${filePath}`);
    }
    fchmodSync(descriptor, 0o600);
    return readFileSync(descriptor, "utf8");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export class InMemoryAccountStorageBackend implements AccountStorageBackend {
  private value: string | undefined;

  async readAsync<T>(
    reader: (current: string | undefined) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const result = await reader(this.value);
    signal?.throwIfAborted();
    return result;
  }

  async withLockAsync<T>(
    mutator: (current: string | undefined) => Promise<StorageLockResult<T>>,
    signal?: AbortSignal,
  ): Promise<T> {
    signal?.throwIfAborted();
    const { result, next } = await mutator(this.value);
    signal?.throwIfAborted();
    if (next !== undefined) this.value = next;
    return result;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error;
}
