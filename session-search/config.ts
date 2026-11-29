import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, realpathSync, statfsSync, lstatSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const LINUX_NFS_MAGIC = 0x6969;
const DARWIN_NFS_FSTYPE = 2;

export interface SessionSearchConfig {
  nodeBinary?: string;
  primer?: { enabled?: boolean };
  embedding?: {
    type: "openai" | "mistral" | "ollama" | "openai-compatible";
    apiKeyEnv?: string;
    model?: string;
    baseUrl?: string;
    url?: string;
    dimensions?: number;
  } | null;
}

export function resolveStateDir(env = process.env): string {
  const stateHome = env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  if (!stateHome.startsWith("/")) throw new Error("XDG_STATE_HOME must be an absolute path");
  return join(stateHome, "pi", "session-search");
}

/** Check existing path components before making the private index directory. */
export function getIndexDirectory(
  sessionDirs: string[],
  env = process.env,
  embedding?: SessionSearchConfig["embedding"],
): string {
  const roots = [...sessionDirs]
    .map((path) => {
      try {
        return realpathSync(path);
      } catch {
        return resolve(path);
      }
    })
    .sort();
  const providerIdentity = embedding
    ? {
        type: embedding.type,
        model: embedding.model ?? null,
        baseUrl: embedding.baseUrl ?? null,
        url: embedding.url ?? null,
        dimensions: embedding.dimensions ?? null,
      }
    : null;
  const namespace = createHash("sha256")
    .update(JSON.stringify({ roots, embedding: providerIdentity }))
    .digest("hex")
    .slice(0, 24);
  return ensureLocalIndexDir(join(resolveStateDir(env), namespace));
}

export function ensureLocalIndexDir(path: string): string {
  const absolute = resolve(path);
  assertNoSymlinkComponents(absolute);
  const existing = nearestExistingPath(absolute);
  assertLocalFilesystem(statfsSync(existing).type, existing);
  mkdirSync(absolute, { recursive: true, mode: 0o700 });
  chmodSync(absolute, 0o700);
  assertNoSymlinkComponents(absolute);
  const canonical = realpathSync(absolute);
  assertLocalFilesystem(statfsSync(canonical).type, canonical);
  assertIndexFilesSafe(canonical);
  return canonical;
}

export function assertLocalFilesystem(
  filesystemType: number | bigint,
  path: string,
  platform = process.platform,
): void {
  const type = Number(filesystemType);
  const isNfs =
    (platform === "linux" && type === LINUX_NFS_MAGIC) ||
    (platform === "darwin" && type === DARWIN_NFS_FSTYPE);
  if (isNfs) throw new Error(`Session search refuses NFS-backed index state: ${path}`);
}

export function assertIndexFilesSafe(indexDir: string): void {
  for (const name of ["sessions-fts.db", "sessions-fts.db-wal", "sessions-fts.db-shm"]) {
    const path = join(indexDir, name);
    try {
      const stats = lstatSync(path);
      if (stats.isSymbolicLink()) {
        throw new Error(`Session search refuses symlinked database file: ${path}`);
      }
      if (!stats.isFile()) {
        throw new Error(`Session search requires regular database files: ${path}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
  }
}

function nearestExistingPath(path: string): string {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new Error("Could not resolve session search state directory");
    current = parent;
  }
  return current;
}

function assertNoSymlinkComponents(path: string): void {
  const segments = path.split("/").filter(Boolean);
  let current = "/";
  for (const segment of segments) {
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) {
        throw new Error(`Session search refuses symlinked state path: ${current}`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }
}
