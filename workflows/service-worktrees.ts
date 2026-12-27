import { homedir } from "node:os";
import { basename, join, relative, sep } from "node:path";
import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RuntimeLifetime } from "../shared/runtime-lifetime.ts";
import type { createReadRevision } from "../shared/read-revision.ts";
import {
  ancestryStateRoot,
  readJobAncestry,
  type JobAncestry,
} from "../shared/readonly-job-ancestry.ts";
import {
  ownedWorktrees,
  recordedWorktreeOwner,
  worktreeGit,
  type OwnedWorktree,
} from "../shared/subagent-worktrees.ts";
import { harnessReadOnlyRegistry } from "../shared/harness-readonly.ts";
import type { DelegatedGoalEntry } from "./delegated-goals.ts";
import { worktreeGoalProvenance } from "./worktree-goal-provenance.ts";
import { withinDiscoveryBudget, yieldDiscovery } from "./worktree/discovery-budget.ts";
import { workspaceRepositories } from "./worktree/repositories.js";
import {
  listWorktrees,
  runGit,
  pathsEqual,
  pathIdentity,
  stripTerminalControls,
} from "./worktree/git.js";

const WORKTREE_CACHE_MS = 5000;
// Background discovery keeps one pass alive across foreground refreshes, even
// on a busy host. Pi's state is read first under its own safety deadline.
const WORKTREE_DISCOVERY_MS = 120_000;
const WORKTREE_STATE_READ_MS = 30_000;
// Subagent ancestry reads every retained worker. Reuse it across the frequent
// worktree refreshes; it only affects which goal a worktree is shown under.
const ANCESTRY_CACHE_MS = 30_000;
const WORKTREE_TIMEOUT_MESSAGE =
  "Worktree discovery timed out. Showing the worktrees found so far.";

export function createWorkflowWorktrees(
  pi: ExtensionAPI,
  context: () => ExtensionContext,
  lifetime: RuntimeLifetime,
  sessionId: string,
  current: () => void,
  entries: () => DelegatedGoalEntry[],
  readRevision: ReturnType<typeof createReadRevision>,
) {
  let worktreeCache:
    | {
        rows: any[];
        error: string | null;
        at: number;
        repositoryCount?: number;
        container?: boolean;
      }
    | undefined;
  let inventory = new AbortController();
  let reading: Promise<void> | undefined;
  let scheduled: (() => Promise<void>) | undefined;
  let completionInventory: { records: OwnedWorktree[]; error: string | null } | undefined;
  function worktreeLoading() {
    return !worktreeCache || !!scheduled || !!reading;
  }
  function publishWorktreeLoading() {
    readRevision.observe("worktreeLoading", worktreeLoading());
  }
  function publishWorktrees(value: typeof worktreeCache) {
    worktreeCache = value;
    readRevision.observe("worktrees", [
      value?.rows ?? [],
      value?.error ?? null,
      value?.repositoryCount ?? 0,
      value?.container ?? false,
    ]);
    publishWorktreeLoading();
  }
  function publishCompletions(value: typeof completionInventory) {
    completionInventory = value;
    readRevision.observe("completions", [
      value?.records.flatMap(worktreeCompletionView) ?? [],
      value?.error ?? null,
    ]);
  }
  publishWorktrees(undefined);
  publishCompletions(undefined);
  let repositoryCache:
    | {
        cwd: string;
        at: number;
        value: Awaited<ReturnType<typeof workspaceRepositories>>;
      }
    | undefined;
  async function filesystemIdentity(path: string) {
    const item = await stat(path);
    return { dev: String(item.dev), ino: String(item.ino), birthtimeMs: String(item.birthtimeMs) };
  }
  async function repositories(signal = lifetime.signal) {
    const cwd = context().cwd;
    if (repositoryCache?.cwd === cwd && Date.now() - repositoryCache.at < 30_000)
      return repositoryCache.value;
    const value = await withinDiscoveryBudget(signal, () =>
      lifetime.run("repositories", () =>
        workspaceRepositories(pi, cwd, signal, { timeoutMs: WORKTREE_DISCOVERY_MS }),
      ),
    );
    current();
    if (cwd !== context().cwd) throw new Error("Workspace changed during repository discovery");
    repositoryCache = { cwd, at: Date.now(), value };
    return value;
  }
  function sessionCreatedRecords() {
    const entries =
      context().sessionManager.getEntries?.() ?? context().sessionManager.getBranch?.() ?? [];
    return (entries as any[]).flatMap((entry) => {
      const created = entry?.type === "custom" && entry.customType === "workflow-worktree-created";
      const data = created ? entry.data : undefined;
      const ours = data?.version === 1 && data.ownerSessionId === sessionId;
      const valid =
        ours &&
        [data.path, data.commonDir, data.gitDir].every(
          (value: unknown) => typeof value === "string",
        ) &&
        validPhysicalIdentity(data.identity);
      return valid ? [data] : [];
    });
  }
  function validPhysicalIdentity(value: any) {
    return (
      value &&
      typeof value.dev === "string" &&
      typeof value.ino === "string" &&
      typeof value.birthtimeMs === "string"
    );
  }
  function samePhysicalIdentity(actual: any, expected: any) {
    return (
      validPhysicalIdentity(expected) &&
      actual.dev === expected.dev &&
      actual.ino === expected.ino &&
      actual.birthtimeMs === expected.birthtimeMs
    );
  }
  async function allSessionCreatedRecords(signal?: AbortSignal) {
    const manual = sessionCreatedRecords();
    const owned = (await ownedWorktrees(sessionId, signal)).filter(
      (record) =>
        record.ownerSessionId === sessionId && validPhysicalIdentity(record.physicalIdentity),
    );
    const recorded = owned.map((record) => ({
      ownerSessionId: record.ownerSessionId,
      path: record.path,
      commonDir: record.commonDir,
      identity: record.physicalIdentity,
    }));
    return [...manual, ...recorded];
  }
  /** Absolute common and per-worktree Git directories of a checkout. */
  async function gitDirectories(path: string, signal: AbortSignal) {
    const [commonDir, gitDir] = await Promise.all([
      runGit(pi, ["rev-parse", "--path-format=absolute", "--git-common-dir"], path, signal),
      runGit(pi, ["rev-parse", "--path-format=absolute", "--git-dir"], path, signal),
    ]);
    return { commonDir: commonDir.stdout.trim(), gitDir: gitDir.stdout.trim() };
  }
  async function locateTrackedWorktree(path: string, tracked: any[], signal: AbortSignal) {
    for (const item of tracked) {
      try {
        const records = await listWorktrees(pi, item.commonDir, signal);
        const record = records.find((row) => pathsEqual(row.path, path));
        if (record) return item.commonDir;
      } catch {}
    }
    return undefined;
  }
  let ancestryCache: { at: number; key: string; value: JobAncestry | undefined } | undefined;
  // Same session and same state directories: reuse the last result for a while.
  function cachedAncestry(): JobAncestry | undefined {
    const root = ancestryStateRoot(process.env, homedir());
    const key = JSON.stringify([
      sessionId,
      ...["groups", "workers"].map((name) => {
        try {
          return statSync(join(root, name)).mtimeMs;
        } catch {
          return null;
        }
      }),
    ]);
    if (
      ancestryCache &&
      ancestryCache.key === key &&
      Date.now() - ancestryCache.at < ANCESTRY_CACHE_MS
    )
      return ancestryCache.value;
    let value: JobAncestry | undefined;
    try {
      value = readJobAncestry(root, sessionId);
    } catch {}
    ancestryCache = { at: Date.now(), key, value };
    return value;
  }
  function worktreeCacheFresh() {
    return worktreeCache && Date.now() - worktreeCache.at < WORKTREE_CACHE_MS;
  }
  async function refreshWorktrees() {
    if (reading) return reading;
    if (lifetime.closed || worktreeCacheFresh()) return;
    const cwd = context().cwd;
    const pass = inventory;
    const baseSignal = AbortSignal.any([lifetime.signal, pass.signal]);
    // Reading Pi's state first: only the safety deadline applies. The discovery
    // budget starts once the repository search begins.
    let inventorySignal = AbortSignal.any([
      baseSignal,
      AbortSignal.timeout(WORKTREE_STATE_READ_MS),
    ]);
    const valid = () => !baseSignal.aborted && context().cwd === cwd;
    const read = <T>(fn: () => Promise<T>) =>
      withinDiscoveryBudget(inventorySignal, () => lifetime.run("worktree-state-read", fn));
    const rows: any[] = [];
    const mergePartialRows = () => {
      const merged = new Map(
        (worktreeCache?.rows ?? []).map((row) => [pathIdentity(row.path), row]),
      );
      for (const row of rows) merged.set(pathIdentity(row.path), row);
      return [...merged.values()].slice(0, 100);
    };
    const timedOut = () => {
      if (!valid()) return;
      const message = WORKTREE_TIMEOUT_MESSAGE;
      publishCompletions({ records: completionInventory?.records ?? [], error: message });
      publishWorktrees({
        ...worktreeCache,
        at: Date.now(),
        rows: mergePartialRows(),
        error: message,
      });
    };
    inventorySignal.addEventListener("abort", timedOut, { once: true });
    const discover = async () => {
      try {
        const ownership = await read(() => ownedWorktrees(undefined, inventorySignal));
        if (valid() && !inventorySignal.aborted) {
          const records = ownership.filter((record) => record.ownerSessionId === sessionId);
          publishCompletions({ records, error: null });
        }
        const mine = ownership.filter((record) => record.ownerSessionId === sessionId);
        const ancestry = cachedAncestry();
        const provenance = worktreeGoalProvenance(sessionId, entries(), ancestry);
        const presentationOwned = ownership.filter(
          (record) => provenance(record).goalScopeSessionId === sessionId,
        );
        const createdRecords = await read(() => allSessionCreatedRecords(inventorySignal));
        // Discovery only: descendant records do not enter completion/removal ownership.
        const roots = new Set([...mine, ...presentationOwned].map((record) => record.commonDir));
        for (const item of createdRecords) roots.add(item.commonDir);
        inventorySignal.removeEventListener("abort", timedOut);
        inventorySignal = AbortSignal.any([baseSignal, AbortSignal.timeout(WORKTREE_DISCOVERY_MS)]);
        inventorySignal.addEventListener("abort", timedOut, { once: true });
        const discovered = await read(() => repositories(inventorySignal));
        const active = discovered.active;
        for (const root of discovered.roots) roots.add(root);
        const warnings = [...discovered.warnings];
        if (!ancestry || ancestry.unavailable) {
          warnings.push(
            "Some Goal worktree ancestry is unavailable. Only verified associations are shown.",
          );
        }
        if (discovered.limited || roots.size > 64)
          warnings.push(
            "Repository discovery is limited to two directory levels and 64 repository roots. " +
              "Open a repository directly to inspect more.",
          );
        const repositoryPaths = new Set<string>();
        const service = harnessReadOnlyRegistry()?.subagents;
        const workers =
          service?.sessionId === sessionId
            ? await service.list({ sessionId, limit: 50 }).catch(() => undefined)
            : undefined;
        const sessionCreated = new Map<string, any[]>();
        for (const record of createdRecords) {
          const key = pathIdentity(record.path);
          sessionCreated.set(key, [...(sessionCreated.get(key) ?? []), record]);
        }
        for (const root of [...roots].slice(0, 64)) {
          if (!valid()) return;
          if (inventorySignal.aborted) {
            lifetime.signal.throwIfAborted();
            warnings.push(WORKTREE_TIMEOUT_MESSAGE);
            break;
          }
          current();
          if (rows.length >= 100) break;
          let records;
          try {
            await yieldDiscovery(inventorySignal);
            records = await read(() => listWorktrees(pi, root, inventorySignal));
          } catch {
            lifetime.signal.throwIfAborted();
            warnings.push(`Cannot list worktrees for ${root}`);
            continue;
          }
          const repositoryPath = records.find((record) => record.isMain)?.path ?? root;
          repositoryPaths.add(repositoryPath);
          const relativeName = relative(context().cwd, repositoryPath);
          const repositoryLabel = stripTerminalControls(
            !relativeName || relativeName === ".." || relativeName.startsWith(`..${sep}`)
              ? basename(repositoryPath)
              : relativeName,
          );
          for (const record of records) {
            if (rows.length >= 100 || inventorySignal.aborted) break;
            await yieldDiscovery(inventorySignal);
            if (rows.some((row) => pathsEqual(row.path, record.path))) continue;
            const owned = ownership.find(
              (row) => pathsEqual(row.path, record.path) && row.branch === record.branch,
            );
            if (record.bare || (active && record.isMain && !owned)) continue;
            let changedFiles: number | null = null;
            try {
              const fields = (
                await worktreeGit(
                  [
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--ignore-submodules=none",
                  ],
                  record.path,
                  inventorySignal,
                )
              ).split("\0");
              changedFiles = 0;
              for (let i = 0; i < fields.length; i++)
                if (fields[i]) {
                  changedFiles++;
                  if (/^[RC]|^.[RC]/.test(fields[i])) i++;
                }
            } catch {}
            let createdInSession = false;
            const candidates = sessionCreated.get(pathIdentity(record.path));
            if (candidates?.length) {
              try {
                const dirs = await gitDirectories(record.path, inventorySignal);
                const identity = await filesystemIdentity(dirs.gitDir);
                createdInSession = candidates.some(
                  (created) =>
                    created.ownerSessionId === sessionId &&
                    pathIdentity(dirs.commonDir) === pathIdentity(created.commonDir) &&
                    (!created.gitDir ||
                      pathIdentity(dirs.gitDir) === pathIdentity(created.gitDir)) &&
                    samePhysicalIdentity(identity, created.identity),
                );
              } catch {}
            }
            // Path/branch matches preserve legacy fields, but are not proof of ownership.
            let recordedOwner;
            if (owned && validPhysicalIdentity(owned.physicalIdentity)) {
              try {
                const commonDirArgs = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
                const gitDirArgs = ["rev-parse", "--path-format=absolute", "--git-dir"];
                const [commonDir, gitDir] = await Promise.all([
                  runGit(pi, commonDirArgs, record.path, inventorySignal),
                  runGit(pi, gitDirArgs, record.path, inventorySignal),
                ]);
                const sameRepository =
                  pathIdentity(commonDir.stdout.trim()) === pathIdentity(owned.commonDir);
                const gitDirIdentity = await filesystemIdentity(gitDir.stdout.trim());
                if (sameRepository && samePhysicalIdentity(gitDirIdentity, owned.physicalIdentity))
                  recordedOwner = recordedWorktreeOwner(owned);
              } catch {}
            }
            const worker =
              owned?.ownerSessionId === sessionId && workers?.state === "available"
                ? workers.items.find((row) => row.childId === owned.childId)
                : undefined;
            rows.push({
              repositoryPath,
              repositoryLabel,
              path: record.path,
              createdInSession,
              branch: record.branch ?? null,
              head: record.head ?? null,
              main: record.isMain,
              current: !!active && pathsEqual(record.path, active),
              locked: record.lockedReason !== undefined,
              stale: record.prunableReason !== undefined,
              detached: record.detached,
              changedFiles,
              ...(recordedOwner ? { recordedOwner, ...provenance(recordedOwner) } : {}),
              ownerTaskId: owned?.taskId,
              ownerTitle: owned?.title,
              workerStatus: worker?.status,
              inUse: !!owned && !owned.released,
              includedChanges: owned?.state === "ready" && owned.includedChanges,
              setupError:
                owned?.state === "failed" ? (owned.error ?? "Worker launch failed") : undefined,
            });
            // Publish completed rows without ending the single-flight background pass.
            if (valid() && !inventorySignal.aborted)
              publishWorktrees({
                at: Date.now(),
                rows: mergePartialRows(),
                error: null,
                repositoryCount: repositoryPaths.size,
                container: !active,
              });
          }
        }
        current();
        if (
          inventorySignal.aborted &&
          !warnings.some((warning) => warning === WORKTREE_TIMEOUT_MESSAGE)
        )
          warnings.push(WORKTREE_TIMEOUT_MESSAGE);
        if (rows.length >= 100)
          warnings.push(
            "Showing the first 100 worktrees. Open a repository directly to inspect more.",
          );
        rows.sort(
          (a, b) =>
            a.repositoryPath.localeCompare(b.repositoryPath) ||
            Number(b.main) - Number(a.main) ||
            a.path.localeCompare(b.path),
        );
        if (!valid() || inventorySignal.aborted) return;
        publishWorktrees({
          at: Date.now(),
          error: warnings.length ? stripTerminalControls(warnings.join("\n")).slice(0, 2000) : null,
          rows: rows.slice(0, 100),
          repositoryCount: repositoryPaths.size,
          container: !active,
        });
      } catch (error) {
        if (inventorySignal.aborted) timedOut();
        else if (valid()) {
          const reason = error instanceof Error ? error.message : "Git unavailable";
          const message = stripTerminalControls(reason).slice(0, 2000);
          publishCompletions({ records: completionInventory?.records ?? [], error: message });
          const partialRows = rows.length ? rows : (worktreeCache?.rows ?? []);
          publishWorktrees({ at: Date.now(), rows: partialRows, error: message });
        }
      } finally {
        inventorySignal.removeEventListener("abort", timedOut);
      }
    };
    reading = lifetime.run("worktrees", discover).finally(() => {
      if (inventory === pass) {
        reading = undefined;
        publishWorktreeLoading();
      }
    });
    publishWorktreeLoading();
    return reading;
  }
  function worktreeCompletionView(record: OwnedWorktree) {
    if (!record.completion) return [];
    const retained = record.retain === true || record.state === "failed" || !!record.error;
    return [{ ...record.completion, path: record.path, branch: record.branch, retained }];
  }
  async function worktreeRepository(path: string, signal: AbortSignal) {
    const mine = await ownedWorktrees(sessionId);
    const tracked = await allSessionCreatedRecords();
    const owned = mine.find((record) => pathsEqual(record.path, path));
    const trackedHere = tracked.some(
      (record) => record.ownerSessionId === sessionId && pathsEqual(record.path, path),
    );
    if (trackedHere && !owned) {
      const found = await locateTrackedWorktree(path, tracked, signal);
      if (found) return found;
    }
    if (owned) return owned.commonDir;
    const roots = new Set(mine.map((record) => record.commonDir));
    const lookup = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
    const discovered = await workspaceRepositories(pi, context().cwd, lookup);
    current();
    for (const root of discovered.roots) roots.add(root);
    for (const root of roots) {
      try {
        if ((await listWorktrees(pi, root, lookup)).some((record) => pathsEqual(record.path, path)))
          return root;
      } catch {
        lookup.throwIfAborted();
      }
    }
    throw new Error("Worktree is no longer available in this session's repositories");
  }

  return {
    schedule() {
      if (scheduled || reading || worktreeCacheFresh()) return;
      // Serve the foreground reply before any cold filesystem/Git work starts.
      scheduled = lifetime.after("schedule-worktrees", 0, () => {
        scheduled = undefined;
        return refreshWorktrees();
      });
      publishWorktreeLoading();
    },
    repositoryFor: worktreeRepository,
    invalidate() {
      publishWorktrees(undefined);
    },
    workspaceChanged() {
      inventory.abort();
      inventory = new AbortController();
      reading = undefined;
      void scheduled?.();
      scheduled = undefined;
      publishWorktrees(undefined);
      publishCompletions(undefined);
      repositoryCache = undefined;
    },
    snapshot() {
      return {
        worktreeCompletions: (completionInventory?.records ?? []).flatMap(worktreeCompletionView),
        worktreeCompletionError: completionInventory?.error ?? null,
        worktrees: worktreeCache?.rows ?? [],
        worktreeError: worktreeCache?.error ?? null,
        worktreeLoading: worktreeLoading(),
        worktreeRepositoryCount: worktreeCache?.repositoryCount ?? 0,
        worktreeContainer: worktreeCache?.container ?? false,
      };
    },
  };
}
