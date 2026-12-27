import type { GoalPr } from "../../shared/goal-state.ts";
import type { OwnedWorktree } from "../../shared/subagent-worktrees.ts";

import {
  mergedPrBranchCandidates,
  selectMergedPrWorktree,
  type PrRepositoryIdentity,
  type PrWorktreeObservation,
} from "../../shared/worktree-completion-machine.ts";

type FetchRemoteUrls = (repository: string) => Promise<string[]>;
type RepositoryIdentity = PrRepositoryIdentity;

/** Resolve a PR's owned worktree only when its branch and fetch repository identity agree. */
export async function findMergedPrWorktree(
  records: OwnedWorktree[],
  pr: GoalPr,
  fetchRemoteUrls: FetchRemoteUrls,
): Promise<OwnedWorktree | undefined> {
  if (!pr.branch) return undefined;
  const expected = parsePrRepositoryIdentity(pr.ref);
  if (!expected) return undefined;

  const observations: PrWorktreeObservation<OwnedWorktree>[] = [];
  for (const record of mergedPrBranchCandidates(records, pr.branch)) {
    let urls: string[];
    try {
      urls = await fetchRemoteUrls(record.repo);
    } catch {
      observations.push({ record, repositories: undefined });
      break;
    }
    const repositories = urls.map(parseRepositoryIdentity);
    observations.push({ record, repositories });
    // Preserve the original early stop when repository identity cannot be observed.
    if (!repositories.length || repositories.some((identity) => !identity)) break;
  }
  const selected = selectMergedPrWorktree(pr.branch, expected, observations);
  return selected.kind === "one" ? selected.record : undefined;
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
