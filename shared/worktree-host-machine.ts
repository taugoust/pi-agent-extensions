import type { OwnedWorktree } from "./subagent-worktrees.ts";
import type {
  HarnessReadOnlySubagents,
  ReadonlyPage,
  ReadonlySubagentTask,
} from "./harness-readonly.ts";
import type { CompletionInspection } from "./worktree-completion.ts";
import { sameWorktreeIdentity } from "./worktree-provision-machine.ts";
import {
  sameWorktreeDirectoryIdentity,
  sameWorktreePhysicalIdentity,
} from "./worktree-physical-identity.ts";
type Safety = { active: boolean; retained: boolean; activeReason?: string };
type Source = Awaited<ReturnType<NonNullable<HarnessReadOnlySubagents["sessionSource"]>>>;
type Physical = NonNullable<OwnedWorktree["physicalIdentity"]>;
type Directory = NonNullable<OwnedWorktree["checkoutIdentity"]>;
export const pythonBytecode = (path: string) => /(^|\/)__pycache__\/[^/]+\.py[co]$/.test(path);
// Ignored build output that tools regenerate. Only these ignored directories may be removed
// with their contents. Any other ignored file or directory with files blocks cleanup (#689).
const GENERATED_OUTPUT = new Set([
  "node_modules",
  "target",
  "dist",
  "build",
  "out",
  ".direnv",
  ".venv",
  ".cache",
  ".next",
  ".turbo",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
]);
export const generatedOutput = (path: string) =>
  path
    .replace(/\/$/, "")
    .split("/")
    .some((segment) => GENERATED_OUTPUT.has(segment));

type Identity = { ownerSessionId: string; taskId: string; childId: string };
export type State = {
  owner: string;
  root?: Identity;
  allowed: Identity[];
  ownerIds: string[];
};
export type Event =
  | { type: "current"; observedOwner: string; aborted: boolean }
  | { type: "owner-match"; observedOwner: string }
  | { type: "safety-service"; serviceOwner?: string; recordOwner: string }
  | {
      type: "safety-page";
      record: OwnedWorktree;
      snapshot: ReadonlyPage<ReadonlySubagentTask>;
      page: number;
      sourceAvailable: boolean;
    }
  | { type: "safety-source"; record: OwnedWorktree; task: ReadonlySubagentTask; source: Source }
  | { type: "directory"; directory: boolean; symlink: boolean }
  | { type: "provenance"; record: OwnedWorktree; absolute: boolean }
  | { type: "repository"; expected: string; observed: string; common?: boolean }
  | { type: "ref-file"; file: boolean; symlink: boolean; packed: boolean }
  | { type: "idle-root"; reserved: boolean; idle: boolean; pending: boolean }
  | {
      type: "trees";
      record: OwnedWorktree;
      exists: boolean;
      trees: {
        path: string;
        branch?: string;
        lockedReason?: string;
        prunableReason?: string;
        overlaps: boolean;
      }[];
    }
  | {
      type: "physical";
      record: OwnedWorktree;
      path: string;
      gitDir: string;
      physical: Physical;
      checkout: Directory;
      common: string;
    }
  | { type: "inventory"; entries: string[] }
  | { type: "bytecode-files"; paths: string[] }
  | {
      type: "artifact";
      path: string;
      directory: boolean;
      tracked: string[];
      ignored: string[];
      bytecodeOnly?: boolean;
    }
  | { type: "ignored-subtree-entry"; directory: boolean; file: boolean; symlink: boolean }
  | {
      type: "ignored-subtree-directory";
      path: string;
      ignoredPaths: string[];
      entries: boolean[];
      error?: string;
    }
  | {
      type: "bytecode-entry";
      parent: string;
      file: boolean;
      directory: boolean;
      name: string;
      nested?: boolean;
    }
  | { type: "bytecode-directory"; count: number; entries: boolean[] }
  | {
      type: "inspection";
      record: OwnedWorktree;
      reserved: boolean;
      idleRoot: boolean;
      borrower?: Identity;
      cwdWithin: boolean;
      extra?: Safety;
      safetyError?: string;
      processError?: string;
      processFailed: boolean;
      processActive?: boolean;
      facts: Pick<
        CompletionInspection,
        | "remainingFiles"
        | "remainingPaths"
        | "identityChanged"
        | "worktreeExists"
        | "registeredWorktree"
        | "branchOid"
        | "branchIdentity"
        | "branchFsType"
      >;
    }
  | { type: "permission"; outcome: { ok: true } | { ok: false; error: unknown } }
  | { type: "admit-owner"; subjectOwner: string; task: string; manifest: boolean }
  | {
      type: "admit-record";
      subjectOwner: string;
      task: string;
      manifest: boolean;
      record?: OwnedWorktree;
    };
export type Result =
  | {
      ok: true;
      state: State;
      safety?: Safety;
      task?: ReadonlySubagentTask;
      cursor?: string;
      flag?: boolean;
      registered?: boolean;
      repository?: string;
      remaining?: string[];
      ignored?: string[];
      effect?: "skip" | "recurse" | "bytecode" | "retain" | "ignored-container";
      inspection?: CompletionInspection;
    }
  | { ok: false; error: unknown };
/** Authenticated identities are opaque. The shell supplies all observations. */
export function step(state: State, event: Event): Result {
  const reject = (error: unknown): Result => ({ ok: false, error });
  const accept = (data: Omit<Extract<Result, { ok: true }>, "ok" | "state"> = {}): Result => ({
    ok: true,
    state,
    ...data,
  });
  switch (event.type) {
    case "owner-match":
      return event.observedOwner === state.owner ? accept() : reject("Owner mismatch");
    case "safety-service":
      return event.serviceOwner === state.owner && event.recordOwner === state.owner
        ? accept()
        : reject("Worker activity/evidence inventory unavailable for this owner session");
    case "safety-page": {
      const s = event.snapshot;
      if (s.state !== "available" || s.sessionId !== state.owner)
        return reject("Worker activity/evidence inventory is unavailable");
      const task = s.items.find(
        (row) => row.taskId === event.record.taskId && row.childId === event.record.childId,
      );
      if (task)
        return event.sourceAvailable
          ? accept({ task })
          : reject("Verified worker session source unavailable");
      if (!s.nextCursor || event.page >= 19)
        return reject("Worker activity/evidence record unavailable. Cleanup requires owner review");
      return accept({ cursor: s.nextCursor });
    }
    case "safety-source": {
      const { source: s, record: r, task: t } = event;
      if (
        s.taskId !== r.taskId ||
        s.childId !== r.childId ||
        s.attempt !== t.attempt ||
        s.runtimeId !== t.runtimeId ||
        s.cwd !== r.cwd
      )
        return reject("Worker source identity changed");
      return accept({
        safety: {
          active: s.status === "running" || s.reaped !== true,
          retained: false,
          ...(s.reaped !== true && s.status === "failed"
            ? { activeReason: "Reap the failed attempt to allow cleanup." }
            : {}),
        },
      });
    }
    case "directory":
      return event.directory && !event.symlink ? accept() : reject("Worktree path replaced");
    case "provenance": {
      const r = event.record;
      if (!event.absolute || !r.branch || r.path === r.repo || !r.physicalIdentity)
        return reject("Harness worktree provenance unavailable");
      return accept();
    }
    case "repository":
      return event.expected === event.observed
        ? accept()
        : reject(
            event.common ? "Repository common directory changed" : "Repository identity changed",
          );
    case "ref-file":
      return event.file && !event.symlink
        ? accept()
        : reject(event.packed ? "Unsafe packed branch refs" : "Unsafe branch ref");
    case "idle-root":
      return accept({ flag: event.reserved && event.idle && !event.pending });
    case "trees": {
      const { record: r, trees, exists } = event;
      const own = trees.find((t) => t.path === r.path);
      return accept({
        registered: !!own,
        flag:
          (exists
            ? !own ||
              own.branch !== r.branch ||
              own.lockedReason !== undefined ||
              own.prunableReason !== undefined
            : !!own) ||
          trees.some((t) => t.path !== r.path && (t.branch === r.branch || t.overlaps)),
      });
    }
    case "physical": {
      const { record: r } = event;
      return accept({
        flag:
          event.path !== r.path ||
          event.gitDir !== event.physical.gitDir ||
          !sameWorktreePhysicalIdentity(r.physicalIdentity, event.physical) ||
          (r.checkoutIdentity !== undefined &&
            !sameWorktreeDirectoryIdentity(r.checkoutIdentity, event.checkout)) ||
          event.common !== r.commonDir,
      });
    }
    case "bytecode-files":
      return accept({ remaining: event.paths.filter(pythonBytecode) });
    case "inventory": {
      const remaining = new Set<string>();
      let flag = false;
      for (const entry of event.entries) {
        if (entry.startsWith("!! ")) continue;
        if (entry.startsWith("?? ") && pythonBytecode(entry.slice(3))) continue;
        flag = true;
        const protectedEntry = entry.match(/^(?:initialized submodule|index flag [^:]+): (.*)$/);
        const statusPath = entry.length >= 4 ? entry.slice(3) : entry;
        const path = protectedEntry?.[1] ?? statusPath;
        if (path) remaining.add(path);
      }
      return accept({
        flag,
        remaining: [...remaining],
        ignored: event.entries
          .filter((e) => e.startsWith("!! "))
          .map((e) => e.slice(3).replace(/\/$/, "")),
      });
    }
    case "artifact": {
      const { path, tracked, ignored } = event;
      if (path === ".git") return accept({ effect: "skip" });
      if (ignored.some((e) => path === e || path.startsWith(`${e}/`))) {
        if (event.directory && generatedOutput(path)) return accept({ effect: "skip" });
        return accept({ effect: event.directory ? "ignored-container" : "retain" });
      }
      if (event.directory) {
        const untracked = !tracked.includes(path) && !tracked.some((f) => f.startsWith(`${path}/`));
        if (!untracked) return accept({ effect: "recurse" });
        if (ignored.some((e) => e.startsWith(`${path}/`)))
          return accept({ effect: "ignored-container" });
        if (event.bytecodeOnly === undefined) return accept({ effect: "bytecode" });
        return accept({ effect: event.bytecodeOnly ? "skip" : "retain" });
      }
      return accept({ effect: tracked.includes(path) ? "skip" : "retain" });
    }
    case "ignored-subtree-entry":
      return event.directory && !event.symlink
        ? accept({ effect: "recurse", flag: true })
        : accept({ effect: "retain", flag: false });
    case "ignored-subtree-directory": {
      if (event.error) return reject(`Cannot inspect ignored directory: ${event.error}`);
      const ignored = event.ignoredPaths.some(
        (path) => event.path === path || event.path.startsWith(`${path}/`),
      );
      const empty = event.entries.length === 0;
      const safe = empty ? ignored : event.entries.every(Boolean);
      return accept({ effect: safe ? "skip" : "retain", flag: safe });
    }
    case "bytecode-entry": {
      const cache = /(^|\/)__pycache__$/.test(event.parent);
      return accept({
        effect: !cache && event.directory && event.nested === undefined ? "recurse" : "skip",
        flag: cache
          ? event.file && /\.py[co]$/.test(event.name)
          : event.directory && event.nested === true,
      });
    }
    case "bytecode-directory":
      return accept({ flag: event.count > 0 && event.entries.every(Boolean) });
    case "inspection": {
      const { record: r, reserved, idleRoot } = event;
      const extra = event.extra ?? { active: true, retained: false };
      return accept({
        inspection: {
          ...event.facts,
          owned: true,
          released: r.released,
          reap: r.reap,
          branchName: r.branch,
          activeReason: extra.activeReason,
          activityUnavailable: event.processFailed
            ? event.processError
            : !reserved
              ? event.safetyError
              : undefined,
          retained: !!r.retain || r.state !== "ready" || !!r.error || (!reserved && extra.retained),
          active:
            !!r.borrowers?.some(
              (b) => !b.released && !(reserved && sameWorktreeIdentity(b, event.borrower)),
            ) ||
            (!reserved && extra.active) ||
            (!idleRoot && event.cwdWithin) ||
            (event.processActive ?? true),
        },
      });
    }
  }
  if (event.type === "current") {
    if (!state.owner || event.observedOwner !== state.owner || event.aborted)
      return reject("Worktree owner session changed or operation cancelled");
  } else if (event.type === "permission") {
    if (!event.outcome.ok) return reject(event.outcome.error);
  } else {
    const matches = (target: Identity) =>
      target.ownerSessionId === event.subjectOwner && target.taskId === event.task;
    const exact = state.root && matches(state.root) ? state.root : state.allowed.find(matches);
    if (
      event.subjectOwner !== state.owner &&
      !(event.manifest && (state.ownerIds.includes(event.subjectOwner) || exact))
    )
      return reject("Worktree is not in authenticated ancestry");
    if (event.type === "admit-record") {
      if (!event.record)
        return reject(
          event.subjectOwner === state.owner
            ? "Worktree is not owned by the current session"
            : "Exact attributed worktree registry identity unavailable",
        );
      if (event.manifest && exact && event.record.childId !== exact.childId)
        return reject("Exact attributed worktree registry identity unavailable");
    }
  }
  return { ok: true, state };
}
