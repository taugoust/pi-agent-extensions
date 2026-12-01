import type { GoalPr } from "./prs.ts";
import type { OwnedWorktree } from "../../shared/subagent-worktrees.ts";

type FetchRemoteUrls = (repository: string) => Promise<string[]>;
type RepositoryIdentity = { host: string; path: string };

/** Resolve a PR's owned worktree only when its branch and fetch repository identity agree. */
export async function findMergedPrWorktree(
  records: OwnedWorktree[],
  pr: GoalPr,
  fetchRemoteUrls: FetchRemoteUrls,
): Promise<OwnedWorktree | undefined> {
  if (!pr.branch) return undefined;
  const expected = parsePrRepositoryIdentity(pr.ref);
  if (!expected) return undefined;

  const matches: OwnedWorktree[] = [];
  for (const record of records) {
    if (record.branch !== pr.branch) continue;
    let urls: string[];
    try {
      urls = await fetchRemoteUrls(record.repo);
    } catch {
      return undefined;
    }
    if (!urls.length) return undefined;
    const identities = urls.map(parseRepositoryIdentity);
    if (identities.some((identity) => !identity)) return undefined;
    if (identities.some((identity) => sameRepository(identity!, expected))) matches.push(record);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

function parsePrRepositoryIdentity(ref: string): RepositoryIdentity | undefined {
  const match = /^([^/]+)\/(.+)#\d+$/.exec(ref);
  if (!match) return undefined;
  const path = normalizeRepositoryPath(match[2]);
  if (!path) return undefined;
  return { host: match[1].toLowerCase(), path };
}

function parseRepositoryIdentity(value: string): RepositoryIdentity | undefined {
  const input = value.trim();
  let host: string | undefined;
  let path: string | undefined;
  if (/^https:\/\//i.test(input) || /^ssh:\/\//i.test(input)) {
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return undefined;
    }
    if (
      (url.protocol !== "https:" && url.protocol !== "ssh:") ||
      url.port ||
      url.search ||
      url.hash
    )
      return undefined;
    host = url.hostname;
    path = url.pathname;
  } else {
    const match = /^(?:[^/@:]+@)?([^/:]+):(.+)$/.exec(input);
    if (!match) return undefined;
    [, host, path] = match;
  }

  const normalizedPath = normalizeRepositoryPath(path?.replace(/\.git$/i, "") ?? "");
  if (!host || !normalizedPath) return undefined;
  return { host: host.toLowerCase(), path: normalizedPath };
}

function normalizeRepositoryPath(value: string): string | undefined {
  const parts = value.replace(/^\/+|\/+$/g, "").split("/");
  if (parts.length < 2 || parts.some((part) => !part)) return undefined;
  return parts.map((part) => part.toLowerCase()).join("/");
}

function sameRepository(left: RepositoryIdentity, right: RepositoryIdentity): boolean {
  return left.host === right.host && left.path === right.path;
}
