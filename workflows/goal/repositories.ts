import { execFile as execFileCallback } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

export const MAX_SAVED_GOAL_REPOSITORIES = 32;
const MAX_ROOT_BYTES = 4096;

function git(args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolveOutput, reject) => {
    execFileCallback(
      "git",
      args,
      { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024, signal },
      (error, stdout, stderr) => {
        if (error) {
          reject(new Error(stderr.trim() || error.message));
          return;
        }
        resolveOutput(stdout.trim());
      },
    );
  });
}

function containsPath(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

async function canonicalGitRoot(value: string, signal?: AbortSignal): Promise<string> {
  if (!isAbsolute(value) || value.length > MAX_ROOT_BYTES || value.includes("\0"))
    throw new Error("Repository roots must be absolute paths of at most 4096 characters");
  const absolute = resolve(value);
  const stat = await lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error(`Repository root must be a real directory: ${absolute}`);
  const canonical = await realpath(absolute);
  if (canonical !== absolute)
    throw new Error(`Repository root must not use a symlink: ${absolute}`);
  const root = await git(["-C", canonical, "rev-parse", "--show-toplevel"], signal);
  const canonicalRoot = await realpath(root);
  if (canonicalRoot !== canonical)
    throw new Error(`Repository path is not the canonical Git root: ${canonical}`);
  return canonical;
}

/** Validate explicit canonical Git roots. No discovery, sibling expansion or inference occurs. */
export async function validateSavedGoalRepositories(
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<string[]> {
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > MAX_SAVED_GOAL_REPOSITORIES)
    throw new Error(`Specify between 1 and ${MAX_SAVED_GOAL_REPOSITORIES} repository roots`);
  const canonical: string[] = [];
  for (const root of roots) {
    if (typeof root !== "string") throw new Error("Repository roots must be path strings");
    canonical.push(await canonicalGitRoot(root, signal));
  }
  if (new Set(canonical).size !== canonical.length)
    throw new Error("Repository roots must be unique");
  for (let i = 0; i < canonical.length; i++) {
    for (let j = i + 1; j < canonical.length; j++) {
      if (containsPath(canonical[i], canonical[j]) || containsPath(canonical[j], canonical[i]))
        throw new Error("Repository roots must not overlap or contain one another");
    }
  }
  return canonical;
}

/** Defaults only to the repository containing the owner Pi cwd; never scans siblings. */
export async function defaultSavedGoalRepository(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  let root: string;
  try {
    root = await git(["-C", cwd, "rev-parse", "--show-toplevel"], signal);
  } catch (error) {
    signal?.throwIfAborted();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw error;
    return undefined;
  }
  return await canonicalGitRoot(root, signal);
}

export function validatePersistedRepositoryRoots(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_SAVED_GOAL_REPOSITORIES ||
    value.some(
      (root) =>
        typeof root !== "string" ||
        !isAbsolute(root) ||
        root.length > MAX_ROOT_BYTES ||
        resolve(root) !== root,
    ) ||
    new Set(value).size !== value.length
  )
    return undefined;
  const roots = value as string[];
  for (let i = 0; i < roots.length; i++)
    for (let j = i + 1; j < roots.length; j++)
      if (containsPath(roots[i], roots[j]) || containsPath(roots[j], roots[i])) return undefined;
  return [...roots];
}
