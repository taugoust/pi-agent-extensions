import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  addWorktree,
  administrativeHistoryOids,
  administrativePruneCandidates,
  currentWorktreePath,
  defaultWorktreePath,
  durableRefExists,
  durableRefsContaining,
  formatWorktree,
  listWorktrees,
  localBranchExists,
  pathEntryExists,
  pathIdentity,
  pathsEqual,
  prunePreview,
  pruneWorktrees,
  removeWorktree,
  resolveCommit,
  sameWorktreeIdentity,
  stripTerminalControls,
  symbolicBranch,
  unresolvableSymlinkAncestor,
  validateBranch,
  type WorktreeRecord,
  worktreeAdministrativeDirectory,
  worktreeForBranch,
  worktreeInventory,
  runGit,
} from "./git.js";
import { completionFlow } from "./completion.ts";
import {
  removalPreview,
  removalLossMessage,
  type WorktreeRemovalPreview,
} from "./removal-preview.ts";
import { switchToWorktree } from "./session.js";
import { step as operationStep } from "./operation-machine.js";
import type { WorktreeSettingsRuntime } from "./settings.js";
import { loadWorktreeStatusCards, type WorktreeStatusCard } from "./status.js";

const ACTION_STATUS = "Worktree status";
const ACTION_ADD = "Add worktree";
const ACTION_SWITCH = "Switch worktree";
const ACTION_REMOVE = "Remove worktree";
const ACTION_PRUNE = "Prune stale metadata";
const ACTION_CONFIGURE_ROOT = "Configure worktree root";
const ACTIONS = {
  status: ACTION_STATUS,
  add: ACTION_ADD,
  switch: ACTION_SWITCH,
  remove: ACTION_REMOVE,
  prune: ACTION_PRUNE,
  configure: ACTION_CONFIGURE_ROOT,
} as const;

interface WorktreeMenuState {
  statusCards: WorktreeStatusCard[];
}

interface WorktreeMenuOwner {
  signal: AbortSignal;
  isCurrent(): boolean;
}

function menuOwnerRejected(owner: WorktreeMenuOwner, signal = owner.signal): boolean {
  return !!operationStep(
    { phase: "inspect" },
    {
      type: "owner",
      aborted: signal.aborted,
      current: signal.aborted ? false : owner.isCurrent(),
    },
  ).rejection;
}

interface AdministrativeHistoryRisk {
  label: string;
  oids: string[];
}

interface AddBaseProvenance {
  kind: "existing-local-branch" | "current-branch" | "explicit-commit-ish";
  label: string;
  oid: string;
}

export function registerWorktreeCommand(
  pi: ExtensionAPI,
  settings: WorktreeSettingsRuntime,
  getMenuOwner: () => WorktreeMenuOwner,
): void {
  pi.registerCommand("worktree", {
    description: "Interactively manage Git worktrees and their default root",
    handler: async (args, ctx) => {
      if (args.trim()) {
        const request = /^(complete|cleanup)\s+(subagent-task-[a-f0-9]{24})(?:\s+([\s\S]+))?$/.exec(
          args.trim(),
        );
        if (!request || (request[1] === "cleanup" && request[3])) {
          safeNotify(
            ctx,
            "Usage: /worktree, /worktree complete <task-id> <rationale>, or /worktree cleanup " +
              "<task-id>",
            "warning",
          );
          return;
        }
        try {
          const owner = getMenuOwner();
          await ctx.waitForIdle();
          await completionFlow(
            ctx,
            request[1] as "complete" | "cleanup",
            request[2],
            request[3],
            () => {
              if (menuOwnerRejected(owner)) throw new Error("Worktree command session changed");
            },
          );
        } catch (error) {
          safeNotify(ctx, formatError(error), "error");
        }
        return;
      }
      if (!ctx.hasUI) {
        safeNotify(ctx, "/worktree requires TUI or RPC mode.", "error");
        return;
      }

      try {
        await ctx.waitForIdle();
        const records = await listWorktrees(pi, ctx.cwd, ctx.signal);
        const currentPath = await currentWorktreePath(pi, ctx.cwd, ctx.signal);
        const root = settings.get();
        const warning = root.warning ? " — settings warning" : "";
        const owner = getMenuOwner();
        const { defineMenu, runMenu } = await import("./menu-adapter.js");
        if (menuOwnerRejected(owner)) return;
        const runFlow = async (flow: () => Promise<void>) => {
          try {
            await flow();
          } catch (error) {
            safeNotify(ctx, formatError(error), "error");
          }
          return { kind: "close" } as const;
        };
        const state: WorktreeMenuState = { statusCards: [] };
        type Screen = "main" | "status";
        type Action = keyof typeof ACTIONS;
        const menu = defineMenu<WorktreeMenuState, Screen, Action, ExtensionCommandContext>({
          start: "main",
          screens: {
            main: () => ({
              kind: "actions",
              title: "Git worktrees",
              lines: [
                `Registered: ${records.length}`,
                `Current: ${currentPath}`,
                `Worktree root: ${root.effectiveRoot} (${root.source})${warning}`,
              ],
              items: Object.entries(ACTIONS).map(([id, label]) => ({
                id,
                label,
                action: id as Action,
                busyLabel: id === "status" ? "Inspecting worktrees…" : undefined,
              })),
              hint: "close",
            }),
            status: ({ state: currentState }) => ({
              kind: "browse",
              title: "Worktree status",
              lines: ["Local Git snapshot. No fetch performed."],
              items: currentState.statusCards,
              viewportSize: "adaptive",
              hint: "back",
            }),
          },
          actions: {
            status: async ({ signal }) => {
              try {
                const statusRecords = await listWorktrees(pi, ctx.cwd, signal);
                state.statusCards = await loadWorktreeStatusCards(
                  pi,
                  statusRecords,
                  currentPath,
                  signal,
                );
                if (menuOwnerRejected(owner, signal)) return { kind: "close" };
                return { kind: "to", screen: "status" };
              } catch (error) {
                if (menuOwnerRejected(owner, signal)) return { kind: "close" };
                safeNotify(ctx, formatError(error), "error");
                return { kind: "stay" };
              }
            },
            add: async () => runFlow(() => addFlow(pi, ctx, records, root.effectiveRoot)),
            switch: async ({ signal }) =>
              runFlow(() => switchFlow(pi, ctx, records, currentPath, signal)),
            remove: async ({ signal }) =>
              runFlow(() => removeFlow(pi, ctx, records, currentPath, signal)),
            prune: async () => runFlow(() => pruneFlow(pi, ctx, records)),
            configure: async () => runFlow(() => configureRootFlow(ctx, settings)),
          },
        });
        await runMenu(ctx, menu, {
          getState: () => state,
          signal: owner.signal,
          isCurrent: owner.isCurrent,
        });
      } catch (error) {
        safeNotify(ctx, formatError(error), "error");
      }
    },
  });
}

async function confirmWorktree(
  ctx: ExtensionCommandContext,
  title: string,
  message: string,
): Promise<boolean> {
  const preview = operationStep({ phase: "inspect" }, { type: "preview" });
  const accepted = await ctx.ui.confirm(title, message);
  return operationStep(preview.state, { type: "confirm", accepted }).state.phase === "confirmed";
}

async function configureRootFlow(
  ctx: ExtensionCommandContext,
  settings: WorktreeSettingsRuntime,
): Promise<void> {
  const current = await settings.reload();
  if (!current.canSave) {
    throw new Error(
      current.warning ?? `Fix ${settings.getPath()} before changing pi-worktree settings.`,
    );
  }
  const requested = await ctx.ui.input(
    "Worktree root (blank restores declarative/default root)",
    stripTerminalControls(current.configuredRoot ?? current.effectiveRoot),
  );
  if (requested === undefined) return;
  const configuredRoot = requested.trim() || undefined;
  const updated = await settings.save(configuredRoot);
  safeNotify(
    ctx,
    configuredRoot === undefined
      ? `Worktree root reset to ${updated.effectiveRoot}.`
      : `Worktree root saved as ${updated.effectiveRoot}.`,
    "info",
  );
}

export async function addFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  worktreeRoot: string,
  offerSessionSwitch = true,
): Promise<void> {
  const main = records[0];
  if (!main) throw new Error("Git returned no registered worktrees.");
  if (main.bare) {
    throw new Error("The main worktree is bare. pi-worktree cannot derive a safe default path.");
  }
  if (!existsSync(main.path)) {
    throw new Error(
      `The registered main worktree path is stale: ${main.path}. Repair it with Git first.`,
    );
  }

  const requestedBranch = await ctx.ui.input("Branch for the new worktree", "feat/my-change");
  if (requestedBranch === undefined) return;
  const branchInput = requestedBranch.trim();
  if (!branchInput) throw new Error("Branch name is required.");
  const branch = await validateBranch(pi, ctx.cwd, branchInput, ctx.signal);
  const branchExists = await localBranchExists(pi, ctx.cwd, branch, ctx.signal);
  const occupied = worktreeForBranch(records, branch);
  if (occupied) {
    throw new Error(`Branch ${branch} is already checked out at ${occupied.path}.`);
  }

  let startOid: string | undefined;
  let provenance: AddBaseProvenance;
  if (branchExists) {
    provenance = {
      kind: "existing-local-branch",
      label: branch,
      oid: await resolveCommit(pi, ctx.cwd, `refs/heads/${branch}`, ctx.signal),
    };
  } else {
    const defaultStart = await symbolicBranch(pi, ctx.cwd, ctx.signal);
    const requestedStart = await ctx.ui.input(
      stripTerminalControls(
        defaultStart
          ? `Start point for ${branch} (blank uses ${defaultStart})`
          : `Start point for ${branch} (required because HEAD is detached)`,
      ),
      stripTerminalControls(defaultStart ?? "commit-ish"),
    );
    if (requestedStart === undefined) return;
    const explicitStart = requestedStart.trim();
    const startLabel = explicitStart || defaultStart;
    if (!startLabel) throw new Error("An explicit start point is required from detached HEAD.");
    startOid = await resolveCommit(pi, ctx.cwd, startLabel, ctx.signal);
    provenance = {
      kind: explicitStart ? "explicit-commit-ish" : "current-branch",
      label: startLabel,
      oid: startOid,
    };
  }

  const suggestedPath = defaultWorktreePath(main.path, branch, worktreeRoot);
  const requestedPath = await ctx.ui.input(
    stripTerminalControls(`Worktree path (blank uses ${suggestedPath})`),
    stripTerminalControls(suggestedPath),
  );
  if (requestedPath === undefined) return;
  const targetPath = pathIdentity(
    requestedPath.trim() ? resolve(ctx.cwd, requestedPath.trim()) : suggestedPath,
  );
  assertTargetFilesystemAvailable(targetPath);
  const pathCollision = records.find((record) => pathsEqual(record.path, targetPath));
  if (pathCollision) {
    throw new Error(`The target path is already registered as a worktree: ${pathCollision.path}.`);
  }

  const summary = formatAddPreview(branch, branchExists, provenance, targetPath);
  if (!(await confirmWorktree(ctx, "Create Git worktree", summary))) return;

  assertTargetFilesystemAvailable(targetPath);
  const latestRecords = await listWorktrees(pi, ctx.cwd, ctx.signal);
  const latestOccupied = worktreeForBranch(latestRecords, branch);
  if (latestOccupied) {
    throw new Error(
      `Branch ${branch} is now checked out at ${latestOccupied.path}. Select it again.`,
    );
  }
  const latestPathCollision = latestRecords.find((record) => pathsEqual(record.path, targetPath));
  if (latestPathCollision) {
    throw new Error(
      `The target path is now registered as a worktree: ${latestPathCollision.path}. Select it ` +
        `again.`,
    );
  }
  const branchStillExists = await localBranchExists(pi, ctx.cwd, branch, ctx.signal);
  if (branchStillExists !== branchExists) {
    throw new Error(`Branch ${branch} changed after confirmation. Select it again.`);
  }
  if (branchExists) {
    const latestOid = await resolveCommit(pi, ctx.cwd, `refs/heads/${branch}`, ctx.signal);
    if (latestOid !== provenance.oid) {
      throw new Error(`Branch ${branch} moved after confirmation. Select it again.`);
    }
  }

  assertTargetFilesystemAvailable(targetPath);
  await addWorktree(pi, ctx.cwd, { path: targetPath, branch, startOid }, ctx.signal);
  let created: WorktreeRecord;
  try {
    const updated = await listWorktrees(pi, ctx.cwd, ctx.signal);
    const verified = updated.find((record) => pathsEqual(record.path, targetPath));
    if (!verified || verified.branch !== branch || verified.head !== provenance.oid) {
      throw new Error(
        "the expected path, branch, and approved HEAD were not present in Git porcelain output",
      );
    }
    created = verified;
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

  if (
    offerSessionSwitch &&
    (await confirmWorktree(
      ctx,
      "Switch Pi workspace?",
      stripTerminalControls(`Continue this conversation in ${targetPath}?`),
    ))
  ) {
    const latest = await revalidateWorktreeIdentity(pi, ctx, created);
    if (latest.prunableReason !== undefined || !existsSync(latest.path)) {
      throw new Error("The newly created worktree became unavailable. Select it again.");
    }
    await switchToWorktree(ctx, latest.path);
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

function assertTargetFilesystemAvailable(targetPath: string): void {
  if (pathEntryExists(targetPath)) {
    throw new Error(`The target path already exists: ${targetPath}.`);
  }
  const unsafeAncestor = unresolvableSymlinkAncestor(targetPath);
  if (unsafeAncestor) {
    throw new Error(
      `The target path has an unresolvable symbolic-link ancestor: ${unsafeAncestor}.`,
    );
  }
}

async function switchFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  currentPath: string,
  signal?: AbortSignal,
): Promise<void> {
  const candidates = records.filter(
    (record) =>
      !record.bare &&
      record.prunableReason === undefined &&
      existsSync(record.path) &&
      !pathsEqual(record.path, currentPath),
  );
  const selected = await selectWorktree(ctx, "Switch to worktree", candidates, currentPath, signal);
  if (!selected) return;
  const latest = await revalidateWorktreeIdentity(pi, ctx, selected);
  if (
    operationStep(
      { phase: "inspect" },
      {
        type: "target",
        registered: true,
        sameIdentity: true,
        bare: latest.bare,
        stale: latest.prunableReason !== undefined,
        exists: existsSync(latest.path),
        current: pathsEqual(latest.path, currentPath),
      },
    ).rejection
  ) {
    throw new Error("The selected worktree changed state. Select it again.");
  }
  await switchToWorktree(ctx, latest.path);
}

export async function removeFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  currentPath: string,
  signal?: AbortSignal,
  onTarget?: (path: string) => void,
  selectedPath?: string,
  consent?: {
    onPreview: (preview: WorktreeRemovalPreview) => void;
    confirmedLoss: () => string | undefined;
  },
): Promise<void> {
  const candidates = records.filter(
    (record) => !record.isMain && !record.bare && !pathsEqual(record.path, currentPath),
  );
  const selected = selectedPath
    ? candidates.find((record) => pathsEqual(record.path, selectedPath))
    : await selectWorktree(ctx, "Remove linked worktree", candidates, currentPath, signal);
  if (selectedPath && !selected) throw new Error("Selected worktree cannot be removed");
  if (!selected) return;
  onTarget?.(selected.path);
  if (selected.lockedReason !== undefined) {
    throw new Error(
      `Worktree is locked${selected.lockedReason ? `: ${selected.lockedReason}` : "."} Unlock it ` +
        `explicitly with Git before removal.`,
    );
  }
  if (selected.prunableReason !== undefined || !existsSync(selected.path)) {
    throw new Error("The selected worktree path is stale. Use prune instead of remove.");
  }

  const inventory = classifyRemovalInventory(
    await worktreeInventory(pi, selected.path, ctx.signal),
  );
  const preview = await removalPreview(pi, selected.path, ctx.signal);
  consent?.onPreview(preview);
  const administrativePath = await worktreeAdministrativeDirectory(pi, selected.path, ctx.signal);
  const approvedHistoryRisks = historyRisks(
    selected.path,
    await unreachableAdministrativeHistoryOids(pi, ctx, administrativePath),
  );
  const recoveryWarning = formatAdministrativeRecoveryWarning(approvedHistoryRisks);
  const ignoredWarning = formatIgnoredDataWarning(inventory.ignored);
  const removalWarning =
    ignoredWarning && recoveryWarning
      ? `${ignoredWarning}\n${recoveryWarning.trimStart()}`
      : `${ignoredWarning}${recoveryWarning}`;
  const confirmationTitle =
    inventory.ignored.length > 0
      ? recoveryWarning
        ? "Remove worktree and discard local/recovery data"
        : "Remove worktree and delete ignored files"
      : recoveryWarning
        ? "Remove worktree and discard recovery history"
        : "Remove Git worktree";
  if (
    !(await confirmWorktree(
      ctx,
      confirmationTitle,
      `Delete the worktree directory ${stripTerminalControls(selected.path)}? ` +
        `Branches are preserved. Detached commits may be lost.` +
        `${removalWarning}${stripTerminalControls(removalLossMessage(preview))}`,
    ))
  ) {
    return;
  }

  const beforeRemoval = await listWorktrees(pi, ctx.cwd, ctx.signal);
  const latest = beforeRemoval.find((record) => pathsEqual(record.path, selected.path));
  if (!latest) throw new Error(`Worktree ${selected.path} is no longer registered.`);
  if (!sameWorktreeIdentity(selected, latest)) {
    await removeFlow(pi, ctx, beforeRemoval, currentPath, signal, onTarget, selected.path, consent);
    return;
  }
  if (
    operationStep(
      { phase: "confirmed" },
      {
        type: "removal-state",
        main: latest.isMain,
        locked: latest.lockedReason !== undefined,
        stale: latest.prunableReason !== undefined,
      },
    ).rejection
  ) {
    throw new Error(
      `Worktree ${selected.path} changed state after confirmation. Removal was refused.`,
    );
  }
  const latestInventory = classifyRemovalInventory(
    await worktreeInventory(pi, latest.path, ctx.signal),
  );
  const latestPreview = await removalPreview(pi, latest.path, ctx.signal);
  const hasLosses =
    preview.changedFiles.length > 0 ||
    preview.untrackedFiles.length > 0 ||
    preview.unpushedCommits.length > 0 ||
    preview.activeWorkers.length > 0;
  const removalDecision = operationStep(
    { phase: "confirmed" },
    {
      type: "removal",
      approvedLoss: preview.lossFingerprint,
      latestLoss: latestPreview.lossFingerprint,
      hasLosses,
      consentRequired: !!consent,
      confirmedLoss:
        consent && hasLosses && latestPreview.lossFingerprint === preview.lossFingerprint
          ? consent.confirmedLoss()
          : undefined,
      approvedIgnored: inventory.ignored,
      latestIgnored: latestInventory.ignored,
    },
  );
  if (removalDecision.rejection === "repreview") {
    await removeFlow(pi, ctx, beforeRemoval, currentPath, signal, onTarget, selected.path, consent);
    return;
  }
  if (removalDecision.rejection === "ignored-changed") {
    throw new Error(
      `Removal refused because ignored data changed after confirmation:\n` +
        `${latestInventory.ignored.join("\n") || "(none)"}`,
    );
  }
  await assertAdministrativeHistoryUnchanged(
    pi,
    ctx,
    latest.path,
    administrativePath,
    approvedHistoryRisks,
  );
  await removeWorktree(pi, ctx.cwd, latest.path, ctx.signal, true);
  const updated = await listWorktrees(pi, ctx.cwd, ctx.signal);
  if (updated.some((record) => pathsEqual(record.path, selected.path))) {
    throw new Error(`Git remove returned success, but ${selected.path} is still registered.`);
  }
  safeNotify(ctx, `Removed worktree ${selected.path}.`, "info");
}

export async function pruneFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
): Promise<void> {
  for (const record of records.filter(
    (candidate) => candidate.prunableReason !== undefined && candidate.detached,
  )) {
    await assertDetachedHeadIsDurable(pi, ctx, record);
  }
  const preview = await prunePreview(pi, ctx.cwd, ctx.signal);
  if (!preview) {
    ctx.ui.notify("Git found no stale worktree metadata to prune.", "info");
    return;
  }
  const approvedHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  const safePreview = stripTerminalControls(preview);
  const recoveryWarning = formatAdministrativeRecoveryWarning(approvedHistoryRisks);
  ctx.ui.notify(`git worktree prune --dry-run --verbose\n${safePreview}`, "warning");
  if (
    !(await confirmWorktree(
      ctx,
      recoveryWarning
        ? "Prune metadata and discard recovery history"
        : "Prune stale worktree metadata",
      stripTerminalControls(`${safePreview}${recoveryWarning}`),
    ))
  ) {
    return;
  }
  const latest = await listWorktrees(pi, ctx.cwd, ctx.signal);
  for (const record of latest.filter(
    (candidate) => candidate.prunableReason !== undefined && candidate.detached,
  )) {
    await assertDetachedHeadIsDurable(pi, ctx, record);
  }
  const beforePreviewHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  if (!sameAdministrativeHistoryRisks(approvedHistoryRisks, beforePreviewHistoryRisks)) {
    throw new Error("Stale worktree metadata changed after confirmation. Run prune again.");
  }
  const latestPreview = await prunePreview(pi, ctx.cwd, ctx.signal);
  const finalHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  if (
    operationStep(
      { phase: "confirmed" },
      {
        type: "prune-preview",
        approved: preview,
        latest: latestPreview,
        approvedHistory: approvedHistoryRisks,
        latestHistory: finalHistoryRisks,
      },
    ).rejection
  ) {
    throw new Error("Stale worktree metadata changed after confirmation. Run prune again.");
  }
  const output = await pruneWorktrees(pi, ctx.cwd, ctx.signal);
  safeNotify(
    ctx,
    output ? `Pruned stale worktree metadata:\n${output}` : "Pruned stale worktree metadata.",
    "info",
  );
}

async function assertAdministrativeHistoryUnchanged(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  selectedPath: string,
  approvedAdministrativePath: string,
  approvedHistoryRisks: readonly AdministrativeHistoryRisk[],
): Promise<void> {
  const latestAdministrativePath = await worktreeAdministrativeDirectory(
    pi,
    selectedPath,
    ctx.signal,
  );
  const latestHistoryRisks = historyRisks(
    selectedPath,
    await unreachableAdministrativeHistoryOids(pi, ctx, latestAdministrativePath),
  );
  if (
    operationStep(
      { phase: "confirmed" },
      {
        type: "history",
        sameAdministrativePath: pathsEqual(approvedAdministrativePath, latestAdministrativePath),
        approved: approvedHistoryRisks,
        latest: latestHistoryRisks,
      },
    ).rejection
  ) {
    throw new Error(
      `Worktree ${selectedPath} administrative recovery history changed after confirmation. ` +
        `Select it again.`,
    );
  }
}

async function inspectAdministrativePruneCandidates(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
): Promise<AdministrativeHistoryRisk[]> {
  const risks: AdministrativeHistoryRisk[] = [];
  for (const candidate of await administrativePruneCandidates(pi, ctx.cwd, ctx.signal)) {
    const headRefs =
      candidate.head && !candidate.indexDirty
        ? await durableRefsContaining(pi, ctx.cwd, candidate.head, ctx.signal)
        : [];
    const branchDurable =
      !candidate.head && !candidate.indexDirty && candidate.branchRef
        ? await durableRefExists(pi, ctx.cwd, candidate.branchRef, ctx.signal)
        : false;
    const decision = operationStep(
      { phase: "inspect" },
      {
        type: "prune-candidate",
        indexDirty: candidate.indexDirty,
        head: candidate.head,
        headRefs,
        branchRef: candidate.branchRef,
        branchDurable,
      },
    );
    if (decision.rejection === "index-dirty") {
      throw new Error(
        `Prune refused because administrative worktree ${candidate.id} contains staged-only ` +
          `index changes.`,
      );
    }
    if (candidate.head) {
      if (decision.rejection === "head-not-durable") {
        throw new Error(
          `Prune refused because administrative worktree ${candidate.id} has detached HEAD ` +
            `${candidate.head}, which is not reachable from a durable ref.`,
        );
      }
    } else if (decision.rejection === "ref-not-durable") {
      throw new Error(
        `Prune refused because administrative worktree ${candidate.id} does not resolve to a ` +
          `durable ref.`,
      );
    }
    risks.push(
      ...historyRisks(
        candidate.id,
        await unreachableAdministrativeHistoryOids(pi, ctx, candidate.administrativePath),
      ),
    );
  }
  return normalizeAdministrativeHistoryRisks(risks);
}

async function unreachableAdministrativeHistoryOids(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  administrativePath: string,
): Promise<string[]> {
  const unreachable: string[] = [];
  for (const oid of await administrativeHistoryOids(pi, ctx.cwd, administrativePath, ctx.signal)) {
    const refs = await durableRefsContaining(pi, ctx.cwd, oid, ctx.signal);
    if (refs.length === 0) unreachable.push(oid);
  }
  return [...new Set(unreachable)].sort();
}

function historyRisks(label: string, oids: string[]): AdministrativeHistoryRisk[] {
  return oids.length > 0 ? [{ label, oids }] : [];
}

function normalizeAdministrativeHistoryRisks(
  risks: readonly AdministrativeHistoryRisk[],
): AdministrativeHistoryRisk[] {
  return risks
    .map((risk) => ({ label: risk.label, oids: [...new Set(risk.oids)].sort() }))
    .filter((risk) => risk.oids.length > 0)
    .sort((left, right) => left.label.localeCompare(right.label));
}

function sameAdministrativeHistoryRisks(
  left: readonly AdministrativeHistoryRisk[],
  right: readonly AdministrativeHistoryRisk[],
): boolean {
  return !operationStep(
    { phase: "confirmed" },
    {
      type: "history",
      sameAdministrativePath: true,
      approved: left,
      latest: right,
    },
  ).rejection;
}

function formatAdministrativeRecoveryWarning(risks: readonly AdministrativeHistoryRisk[]): string {
  if (risks.length === 0) return "";
  const entries = risks
    .map(
      (risk) =>
        `${stripTerminalControls(risk.label)}: ${risk.oids.map(stripTerminalControls).join(", ")}`,
    )
    .join(". ");
  return (
    ` Administrative recovery warning: these commits are not reachable from a branch, tag, ` +
    `or remote ref: ${entries}. Discarding their recovery pointers means they may later be ` +
    `garbage-collected.`
  );
}

interface RemovalInventory {
  ignored: string[];
  protected: string[];
}

function classifyRemovalInventory(lines: readonly string[]): RemovalInventory {
  const ignored: string[] = [];
  const protectedData: string[] = [];
  for (const line of lines) {
    (line.startsWith("!! ") ? ignored : protectedData).push(line);
  }
  return {
    ignored: normalizeInventory(ignored),
    protected: normalizeInventory(protectedData),
  };
}

function normalizeInventory(lines: readonly string[]): string[] {
  return [...new Set(lines)].sort();
}

function formatIgnoredDataWarning(ignored: readonly string[]): string {
  if (ignored.length === 0) return "";
  return (
    ` Ignored files and directories that will be deleted:\n` +
    `${ignored.map(stripTerminalControls).join("\n")}`
  );
}

async function assertDetachedHeadIsDurable(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  record: WorktreeRecord,
): Promise<void> {
  if (!record.detached) return;
  if (!record.head)
    throw new Error(`Detached worktree ${record.path} has no HEAD object. Refusing.`);
  const refs = await durableRefsContaining(pi, ctx.cwd, record.head, ctx.signal);
  if (refs.length === 0) {
    throw new Error(
      `Detached HEAD ${record.head} at ${record.path} is not reachable from a local branch, tag, ` +
        `or remote ref. Preserve it before continuing.`,
    );
  }
}

async function revalidateWorktreeIdentity(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  selected: WorktreeRecord,
): Promise<WorktreeRecord> {
  const latest = (await listWorktrees(pi, ctx.cwd, ctx.signal)).find((record) =>
    pathsEqual(record.path, selected.path),
  );
  const decision = operationStep(
    { phase: "inspect" },
    {
      type: "target",
      registered: !!latest,
      sameIdentity: latest ? sameWorktreeIdentity(selected, latest) : false,
      bare: false,
      stale: false,
      exists: true,
      current: false,
    },
  );
  if (decision.rejection === "unregistered") {
    throw new Error(`Worktree ${selected.path} is no longer registered.`);
  }
  if (decision.rejection === "identity") {
    throw new Error(`Worktree ${selected.path} changed identity. Select it again.`);
  }
  return latest!;
}

async function selectWorktree(
  ctx: ExtensionCommandContext,
  title: string,
  records: readonly WorktreeRecord[],
  currentPath: string,
  signal?: AbortSignal,
): Promise<WorktreeRecord | undefined> {
  if (records.length === 0) {
    ctx.ui.notify("No eligible worktrees are available for this action.", "info");
    return undefined;
  }
  const { defineMenu, runMenu } = await import("./menu-adapter.js");
  if (signal?.aborted || ctx.signal?.aborted) return undefined;
  let selected: WorktreeRecord | undefined;
  const menu = defineMenu<undefined, "worktrees", "choose", ExtensionCommandContext>({
    start: "worktrees",
    screens: {
      worktrees: () => ({
        kind: "choice",
        title,
        enableSearch: true,
        items: records.map((record, index) => ({
          id: record.path,
          label: `${index + 1}. ${formatWorktree(record, currentPath)}`,
          searchText: [record.path, record.branch, record.head].filter(Boolean).join(" "),
        })),
        action: "choose",
        hint: "close",
      }),
    },
    actions: {
      choose: async ({ itemId }) => {
        selected = records.find((record) => record.path === itemId);
        return selected ? { kind: "close" } : { kind: "rejected" };
      },
    },
  });
  await runMenu(ctx, menu, {
    getState: () => undefined,
    signal,
    isCurrent: () => !signal?.aborted,
  });
  return selected;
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
