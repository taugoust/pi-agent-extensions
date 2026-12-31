import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { promisify } from "node:util";
import type { GoalOriginBinding } from "../workflows/delegated-goal-contract.ts";

const exec = promisify(execFile);
async function gitValue(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    timeout: 5000,
    maxBuffer: 16 * 1024,
  });
  return stdout.trim();
}

export function forgeRepository(remote: string): string | undefined {
  if (!remote || remote.trim() !== remote || /[\r\n\0]/.test(remote)) return undefined;
  let host: string | undefined;
  let path: string | undefined;
  if (/^https:\/\//i.test(remote) || /^ssh:\/\//i.test(remote)) {
    const rawUrl = /^(?:https|ssh):\/\/[^/?#]+(\/[^?#]*)$/i.exec(remote);
    if (!rawUrl) return undefined;
    try {
      const url = new URL(remote);
      if (
        !["https:", "ssh:"].includes(url.protocol) ||
        url.port ||
        url.search ||
        url.hash ||
        !url.hostname
      )
        return undefined;
      host = url.hostname.toLowerCase();
      path = rawUrl[1]!.replace(/^\//, "");
    } catch {
      return undefined;
    }
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(remote);
    if (!scp) return undefined;
    host = scp[1]!.toLowerCase();
    path = scp[2];
  }
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host ?? "") || !path) return undefined;
  const parts = path.split("/");
  if (parts.at(-1)?.endsWith(".git")) parts[parts.length - 1] = parts.at(-1)!.slice(0, -4);
  if (
    parts.length < 2 ||
    parts.some((part) => !/^[A-Za-z0-9_.-]+$/.test(part) || part === "." || part === "..")
  )
    return undefined;
  return `${host}/${parts.join("/")}`;
}

/** Resolve only local Git configuration; never contacts or executes a remote. */
export async function gitForgeRepository(cwd: string, branch: string): Promise<string | undefined> {
  let configured: string[] = [];
  try {
    configured = (await gitValue(cwd, ["config", "--get-all", `branch.${branch}.remote`]))
      .split("\n")
      .filter(Boolean);
  } catch {}
  if (configured.length > 1) configured = [];
  if (configured.length === 1) {
    const remoteName = configured[0]!;
    if (remoteName === ".") return undefined;
    try {
      const urls = (await gitValue(cwd, ["remote", "get-url", "--all", remoteName]))
        .split("\n")
        .filter(Boolean);
      if (urls.length === 1) return forgeRepository(urls[0]!);
      if (urls.length > 1) configured = [];
    } catch {
      configured = [];
    }
  }
  if (configured.length !== 0) return undefined;
  try {
    const urls = (await gitValue(cwd, ["remote", "get-url", "--all", "origin"]))
      .split("\n")
      .filter(Boolean);
    return urls.length === 1 ? forgeRepository(urls[0]!) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a branch publishes to its remote's default branch, as local refs record it.
 * Publish pushes the Goal branch to its upstream (else origin) and refuses that default.
 */
async function publishesToRemoteDefault(cwd: string, branch: string): Promise<boolean> {
  const config = async (key: string) => {
    try {
      return await gitValue(cwd, ["config", "--get", key]);
    } catch {
      return "";
    }
  };
  const remote = (await config(`branch.${branch}.remote`)) || "origin";
  const merge = (await config(`branch.${branch}.merge`)) || `refs/heads/${branch}`;
  let head: string;
  try {
    head = await gitValue(cwd, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`]);
  } catch {
    return false;
  }
  return head === `refs/remotes/${remote}/${merge.replace(/^refs\/heads\//, "")}`;
}

export async function buildPiAutoRepositoryBindings(
  roots: string[],
  origins?: GoalOriginBinding[],
): Promise<GoalOriginBinding[]> {
  if (!roots.length || roots.length > 32 || (origins && origins.length !== roots.length))
    throw new Error("Invalid Pi Auto Goal repository set");
  const bindings: GoalOriginBinding[] = [];
  const paths = new Set<string>();
  const names = new Set<string>();
  const within = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return !rel || (!rel.startsWith("..") && !isAbsolute(rel));
  };
  for (const root of roots) {
    if (!isAbsolute(root)) throw new Error("Pi Auto Goal repositories must be absolute paths");
    const repository = await realpath(root);
    if (repository !== resolve(root) || paths.has(repository))
      throw new Error("Pi Auto Goal repositories must be canonical paths without duplicates");
    const top = await gitValue(repository, ["rev-parse", "--show-toplevel"]);
    if ((await realpath(top)) !== repository)
      throw new Error("Each Pi Auto Goal repository must be a Git root");
    const name = basename(repository);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) || names.has(name))
      throw new Error("Pi Auto Goal repositories need unique safe directory names");
    const assigned_branch = await gitValue(repository, ["branch", "--show-current"]);
    const baseline_commit = await gitValue(repository, ["rev-parse", "HEAD"]);
    if (!assigned_branch || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(baseline_commit))
      throw new Error("Pi Auto Goal repository needs a named branch and commit baseline");
    // Refuse at start what Publish would refuse after the whole VM run.
    if (!origins && (await publishesToRemoteDefault(repository, assigned_branch)))
      throw new Error(
        `Pi Auto Goal can't start on ${name}'s ${assigned_branch} because it is the remote's ` +
          "default branch. Publish needs a separate source branch with its own upstream. " +
          "Create one with git switch -c NAME, git config branch.NAME.remote origin and " +
          "git config branch.NAME.merge refs/heads/NAME, then start the Goal again",
      );
    const forge = await gitForgeRepository(repository, assigned_branch);
    const origin = origins?.[bindings.length];
    if (
      origins &&
      (!origin ||
        origin.repository !== repository ||
        origin.name !== name ||
        origin.assigned_branch !== assigned_branch ||
        origin.forgeRepository !== forge)
    )
      throw new Error("Pi Auto Goal repository branch or identity moved from its origin pin");
    for (const existing of paths)
      if (within(existing, repository) || within(repository, existing))
        throw new Error("Pi Auto Goal repositories must not overlap");
    paths.add(repository);
    names.add(name);
    bindings.push({
      name,
      repository,
      assigned_branch,
      baseline_commit,
      ...(forge ? { forgeRepository: forge } : {}),
    });
  }
  return bindings;
}
