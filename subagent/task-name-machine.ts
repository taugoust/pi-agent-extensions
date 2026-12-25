import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import { validateSubagentDisplayName, subagentTmuxAlias } from "./tui-names.ts";

export type Identity = Pick<
  TuiWorkerManifest,
  "ownerSessionId" | "taskId" | "groupId" | "childId" | "attempt" | "runtimeId" | "workerEpoch"
>;
export type TaskNameRecord = Identity & {
  version: 1;
  revision: number;
  displayName: string;
  alias: string;
  source: "parent" | "pi" | "paseo";
  previousName?: string;
};
export const identityKeys = [
  "ownerSessionId",
  "taskId",
  "groupId",
  "childId",
  "attempt",
  "runtimeId",
  "workerEpoch",
] as const;
export const identityOnly = (identity: Identity): Identity =>
  Object.fromEntries(identityKeys.map((key) => [key, identity[key]])) as Identity;
export const sameIdentity = (a: Identity, b: Identity): boolean =>
  identityKeys.every((key) => a[key] === b[key]);
export type State = TaskNameRecord | undefined;
export type Event =
  | { type: "claim"; identity: Identity; name: string; occupied: readonly string[] }
  | {
      type: "rename";
      identity: Identity;
      name: string;
      expectedRevision: number;
      source: "pi" | "paseo";
      occupied: readonly string[];
    };
export type Result =
  | { ok: true; state: TaskNameRecord; write: boolean; allocateAlias: boolean }
  | { ok: false; reason: string };

/** Caller holds the root lock and supplies validated persisted metadata and alias facts. */
export function step(prior: State, event: Event): Result {
  let displayName: string | undefined;
  try {
    displayName = validateSubagentDisplayName(event.name);
  } catch (error) {
    return { ok: false, reason: (error as Error).message };
  }
  if (!displayName) return { ok: false, reason: "Canonical task name is required" };
  if (event.type === "claim") {
    if (prior && !sameIdentity(prior, event.identity) && event.identity.attempt <= prior.attempt)
      return { ok: false, reason: "Cannot reclaim canonical name from newer or competing attempt" };
    if (prior && sameIdentity(prior, event.identity))
      return { ok: true, state: prior, write: false, allocateAlias: false };
    return {
      ok: true,
      write: true,
      allocateAlias: !prior,
      state: {
        ...identityOnly(event.identity),
        version: 1,
        revision: (prior?.revision ?? 0) + 1,
        displayName: prior?.displayName ?? displayName,
        alias: prior?.alias ?? subagentTmuxAlias(displayName, [...event.occupied]),
        source: prior?.source ?? "parent",
      },
    };
  }
  if (prior && !sameIdentity(prior, event.identity))
    return { ok: false, reason: "Stale canonical task name authority" };
  // A rename applies to the name as it is now. The last writer wins.
  if (!prior) return { ok: false, reason: "The task has no name to change yet" };
  if (prior.displayName === displayName)
    return { ok: true, state: prior, write: false, allocateAlias: false };
  return {
    ok: true,
    write: true,
    allocateAlias: true,
    state: {
      ...prior,
      displayName,
      alias: subagentTmuxAlias(displayName, [...event.occupied]),
      previousName: prior.displayName,
      source: event.source,
      revision: prior.revision + 1,
    },
  };
}
