import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  addWorktree,
  defaultWorktreePath,
  listWorktrees,
  localBranchExists,
  pathEntryExists,
  pathIdentity,
  pathsEqual,
  resolveCommit,
  runGit,
  sameWorktreeIdentity,
  stripTerminalControls,
  symbolicBranch,
  unresolvableSymlinkAncestor,
  validateBranch,
  type WorktreeRecord,
  worktreeAdministrativeDirectory,
} from "./git.ts";
import { switchToWorktree } from "./session.js";
import { bindCommand, commandFor } from "./command-runtime.ts";
import type { Event as AddEvent } from "./add-machine.ts";

interface AddBaseProvenance {
  kind: "existing-local-branch" | "current-branch" | "explicit-commit-ish";
  label: string;
  oid: string;
}

export async function addFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  worktreeRoot: string,
  offerSessionSwitch = true,
): Promise<void> {
  ctx = bindCommand(pi, ctx);
  const runtime = commandFor(ctx);
  runtime.begin("add");
  let decisionBranch: string | undefined;
  const decide = (event: AddEvent) => {
    const result = runtime.add(event);
    if (result.rejection) {
      throw new Error(addRejectionMessage(result.rejection, event, decisionBranch));
    }
    return result;
  };
  const main = records[0];
  decide({
    type: "main",
    present: !!main,
    bare: main?.bare ?? false,
    pathExists: !!main && existsSync(main.path),
  });

  const requestedBranch = await ctx.ui.input("Branch for the new worktree", "feat/my-change");
  const inputResult = decide({ type: "branch-input", value: requestedBranch });
  if (inputResult.state.phase === "cancelled") return;
  let branch: string;
  try {
    branch = await validateBranch(pi, ctx.cwd, inputResult.state.branchInput!, ctx.signal);
  } catch (error) {
    const validation = runtime.add({ type: "branch-validation-failed" });
    if (validation.rejection !== "invalid-branch") {
      throw new Error("Worktree branch validation was refused.");
    }
    throw error;
  }
  decisionBranch = branch;
  const localExists = await localBranchExists(pi, ctx.cwd, branch, ctx.signal);
  const branchDecision = decide({
    type: "branch",
    name: branch,
    localExists,
    worktrees: records.map((record) => ({
      path: record.path,
      branch: record.branch,
      head: record.head,
    })),
  });

  const branchExists = branchDecision.state.branchExists!;
  if (branchDecision.effect === "request-start") {
    const defaultStart = await symbolicBranch(pi, ctx.cwd, ctx.signal);
    const requestedStart = await ctx.ui.input(
      stripTerminalControls(
        defaultStart
          ? `Start point for ${branch} (blank uses ${defaultStart})`
          : `Start point for ${branch} (required because HEAD is detached)`,
      ),
      stripTerminalControls(defaultStart ?? "commit-ish"),
    );
    const request = decide({
      type: "base-request",
      requested: requestedStart,
      defaultLabel: defaultStart,
    });
    if (request.state.phase === "cancelled") return;
  }
  if (
    branchDecision.effect !== "request-start" &&
    branchDecision.effect !== "resolve-existing-base"
  ) {
    throw new Error("Worktree base selection was refused.");
  }
  const baseRequest = runtime.state.add.baseRequest;
  if (!baseRequest) throw new Error("Worktree base selection was not recorded.");
  const startOid = await resolveCommit(
    pi,
    ctx.cwd,
    baseRequest.kind === "existing-local-branch"
      ? `refs/heads/${baseRequest.label}`
      : baseRequest.label,
    ctx.signal,
  );
  const baseState = decide({ type: "base-resolved", oid: startOid });
  const provenance = baseState.state.base!;

  const suggestedPath = defaultWorktreePath(main!.path, branch, worktreeRoot);
  const requestedPath = await ctx.ui.input(
    stripTerminalControls(`Worktree path (blank uses ${suggestedPath})`),
    stripTerminalControls(suggestedPath),
  );
  if (requestedPath === undefined) {
    decide({ type: "cancel" });
    return;
  }
  const targetPath = pathIdentity(
    requestedPath.trim() ? resolve(ctx.cwd, requestedPath.trim()) : suggestedPath,
  );
  const pathFacts = targetPathFacts(targetPath, records);
  decide({ type: "path", path: targetPath, ...pathFacts });
  const summary = formatAddPreview(branch, branchExists, provenance, targetPath);
  decide({ type: "preview" });
  if (!(await confirmWorktree(ctx, "Create Git worktree", summary))) {
    decide({ type: "confirm", accepted: false });
    return;
  }
  decide({ type: "confirm", accepted: true });

  decide({ type: "recheck-path", ...targetPathFacts(targetPath, records) });
  const latestRecords = await listWorktrees(pi, ctx.cwd, ctx.signal);
  const branchStillExists = await localBranchExists(pi, ctx.cwd, branch, ctx.signal);
  const branchObservation = {
    localExists: branchStillExists,
    worktrees: latestRecords.map((record) => ({
      path: record.path,
      branch: record.branch,
      head: record.head,
    })),
  };
  const branchRecheck = decide({ type: "recheck-branch", ...branchObservation });
  if (branchRecheck.effect === "resolve-branch-oid") {
    const latestOid = await resolveCommit(pi, ctx.cwd, `refs/heads/${branch}`, ctx.signal);
    decide({ type: "recheck-branch-oid", branchOid: latestOid });
  }
  decide({ type: "recheck-path", ...targetPathFacts(targetPath, latestRecords) });

  await addWorktree(
    pi,
    ctx.cwd,
    {
      path: targetPath,
      branch,
      startOid: runtime.state.add.startOid,
    },
    ctx.signal,
  );
  let created: WorktreeRecord;
  try {
    const updated = await listWorktrees(pi, ctx.cwd, ctx.signal);
    decide({
      type: "created",
      worktrees: updated.map((record) => ({
        pathMatches: pathsEqual(record.path, targetPath),
        branch: record.branch,
        head: record.head,
      })),
    });
    created = updated.find((record) => pathsEqual(record.path, targetPath))!;
  } catch (error) {
    throw new Error(
      `Git add completed, so the worktree was retained at ${targetPath}, but verification ` +
        `failed: ${formatError(error)}. Inspect git worktree list before retrying.`,
    );
  }
  const commonDir = (
    await runGit(
      pi,
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      targetPath,
      ctx.signal,
    )
  ).stdout.trim();
  const gitDir = await worktreeAdministrativeDirectory(pi, targetPath, ctx.signal);
  const gitStat = await stat(gitDir);
  pi.appendEntry("workflow-worktree-created", {
    version: 1,
    ownerSessionId: ctx.sessionManager.getSessionId(),
    path: created.path,
    commonDir,
    gitDir,
    identity: {
      dev: String(gitStat.dev),
      ino: String(gitStat.ino),
      birthtimeMs: String(gitStat.birthtimeMs),
    },
    createdAt: new Date().toISOString(),
  });
  safeNotify(ctx, `Created worktree ${targetPath} on branch ${branch}.`, "info");

  if (offerSessionSwitch) {
    runtime.target(created);
    if (
      await confirmWorktree(
        ctx,
        "Switch Pi workspace?",
        stripTerminalControls(`Continue this conversation in ${targetPath}?`),
      )
    ) {
      const latest = await revalidateWorktreeIdentity(pi, ctx, created);
      await switchToWorktree(ctx, latest.path);
    }
  }
}

function targetPathFacts(targetPath: string, records: readonly WorktreeRecord[]) {
  return {
    exists: pathEntryExists(targetPath),
    unsafeAncestor: unresolvableSymlinkAncestor(targetPath) ?? undefined,
    registered: records.some((record) => pathsEqual(record.path, targetPath)),
  };
}
function addRejectionMessage(
  rejection: string,
  event: AddEvent,
  branch: string | undefined,
): string {
  switch (rejection) {
    case "missing-main":
      return "Git returned no registered worktrees.";
    case "bare-main":
      return "The main worktree is bare. pi-worktree cannot derive a safe default path.";
    case "stale-main":
      return "The registered main worktree path is stale. Repair it with Git first.";
    case "empty-branch":
      return "Branch name is required.";
    case "missing-start":
      return "An explicit start point is required from detached HEAD.";
    case "occupied-branch": {
      const path =
        event.type === "branch" || event.type === "recheck-branch"
          ? event.worktrees.find(
              (worktree) => worktree.branch === (event.type === "branch" ? event.name : branch),
            )?.path
          : undefined;
      return `Branch is already checked out${path ? ` at ${path}` : ""}.`;
    }
    case "invalid-provenance":
      return "The selected branch base could not be verified.";
    case "path-exists":
      return `The target path already exists${event.type === "path" ? `: ${event.path}` : ""}.`;
    case "unsafe-path": {
      const ancestor =
        event.type === "path" || event.type === "recheck-path" ? event.unsafeAncestor : undefined;
      return (
        `The target path has an unresolvable symbolic-link ancestor` +
        (ancestor ? `: ${ancestor}` : ".")
      );
    }
    case "registered-path":
      return "The target path is already registered as a worktree.";
    case "branch-changed":
      return "Branch changed after confirmation. Select it again.";
    case "branch-moved":
      return "Branch moved after confirmation. Select it again.";
    case "created-worktree-mismatch":
      return (
        "Git add completed, so the worktree was retained, but verification failed. " +
        "Inspect git worktree list before retrying."
      );
    default:
      return "Worktree add decision was refused. Select it again.";
  }
}
function formatAddPreview(
  branch: string,
  branchExists: boolean,
  provenance: AddBaseProvenance,
  targetPath: string,
): string {
  const base =
    provenance.kind === "existing-local-branch"
      ? `existing local branch ${quoteTerminalValue(provenance.label)}`
      : provenance.kind === "current-branch"
        ? `current branch ${quoteTerminalValue(provenance.label)}`
        : `explicit commit-ish ${quoteTerminalValue(provenance.label)}`;
  return [
    `Branch: ${quoteTerminalValue(branch)} (${branchExists ? "existing" : "new"} local branch)`,
    `Base: ${base}`,
    `Base commit: ${provenance.oid}`,
    `Path: ${quoteTerminalValue(targetPath)}`,
  ].join(". ");
}
function quoteTerminalValue(value: string): string {
  let quoted = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      quoted += `\\u${code.toString(16).padStart(4, "0")}`;
    } else if (character === "\\" || character === '"') {
      quoted += `\\${character}`;
    } else {
      quoted += character;
    }
  }
  return `"${quoted}"`;
}
async function confirmWorktree(
  ctx: ExtensionCommandContext,
  title: string,
  message: string,
): Promise<boolean> {
  commandFor(ctx).policy({ type: "preview" });
  const accepted = await ctx.ui.confirm(title, message);
  return commandFor(ctx).policy({ type: "confirm", accepted }).state.phase === "confirmed";
}
async function revalidateWorktreeIdentity(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  selected: WorktreeRecord,
): Promise<WorktreeRecord> {
  const latest = (await listWorktrees(pi, ctx.cwd, ctx.signal)).find((record) =>
    pathsEqual(record.path, selected.path),
  );
  const decision = commandFor(ctx).policy({
    type: "target",
    registered: !!latest,
    sameIdentity: !!latest && sameWorktreeIdentity(selected, latest),
    bare: latest?.bare ?? false,
    stale: latest?.prunableReason !== undefined,
    exists: !!latest && existsSync(latest.path),
    current: false,
  });
  if (decision.rejection) {
    throw new Error("The newly created worktree became unavailable. Select it again.");
  }
  return latest!;
}
function safeNotify(
  ctx: ExtensionCommandContext,
  message: string,
  level: "info" | "warning" | "error",
): void {
  try {
    ctx.ui.notify(stripTerminalControls(message), level);
  } catch {
    console.error(message);
  }
}
function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
