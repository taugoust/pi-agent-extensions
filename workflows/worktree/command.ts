import { existsSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  administrativeHistoryOids,
  administrativePruneCandidates,
  currentWorktreePath,
  durableRefExists,
  durableRefsContaining,
  formatWorktree,
  listWorktrees,
  pathIdentity,
  pathsEqual,
  prunePreview,
  pruneWorktrees,
  removeWorktree,
  sameWorktreeIdentity,
  stripTerminalControls,
  type WorktreeRecord,
  worktreeAdministrativeDirectory,
  worktreeInventory,
} from "./git.js";
import { completionFlow } from "./completion.ts";
import { addFlow } from "./add-flow.ts";
export { addFlow } from "./add-flow.ts";
import {
  removalPreview,
  removalLossMessage,
  type WorktreeRemovalPreview,
} from "./removal-preview.ts";
import { switchToWorktree } from "./session.js";
import { step as operationStep } from "./operation-machine.js";
import { bindCommand, commandFor } from "./command-runtime.ts";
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
        const commandOwner = getMenuOwner();
        ctx = bindCommand(pi, ctx, commandOwner.isCurrent, commandOwner.signal);
        await ctx.waitForIdle();
        const records = await listWorktrees(pi, ctx.cwd, ctx.signal);
        const currentPath = await currentWorktreePath(pi, ctx.cwd, ctx.signal);
        const root = settings.get();
        const warning = root.warning ? " — settings warning" : "";
        const owner = getMenuOwner();
        const { defineMenu, runMenu } = await import("./menu-adapter.js");
        if (menuOwnerRejected(owner)) return;
        const runFlow = async (flow: () => Promise<void>, signal?: AbortSignal) => {
          commandFor(ctx).includeSignal(signal);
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
            add: async ({ signal }) =>
              runFlow(() => addFlow(pi, ctx, records, root.effectiveRoot), signal),
            switch: async ({ signal }) =>
              runFlow(() => switchFlow(pi, ctx, records, currentPath, signal)),
            remove: async ({ signal }) =>
              runFlow(() => removeFlow(pi, ctx, records, currentPath, signal)),
            prune: async ({ signal }) => runFlow(() => pruneFlow(pi, ctx, records), signal),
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
  commandFor(ctx).policy({ type: "preview" });
  const accepted = await ctx.ui.confirm(title, message);
  return commandFor(ctx).policy({ type: "confirm", accepted }).state.phase === "confirmed";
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

async function switchFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  currentPath: string,
  signal?: AbortSignal,
): Promise<void> {
  ctx = bindCommand(pi, ctx, undefined, signal);
  commandFor(ctx).begin("switch");
  const candidates = eligibleCandidates(ctx, records, currentPath, "switch");
  const selected = await selectWorktree(ctx, "Switch to worktree", candidates, currentPath, signal);
  commandFor(ctx).policy({ type: "choose", id: selected?.path, required: false, action: "switch" });
  if (!selected) return;
  commandFor(ctx).target(selected);
  const latest = await revalidateWorktreeIdentity(pi, ctx, selected);
  if (
    commandFor(ctx).policy({
      type: "target",
      registered: true,
      sameIdentity: true,
      bare: latest.bare,
      stale: latest.prunableReason !== undefined,
      exists: existsSync(latest.path),
      current: pathsEqual(latest.path, currentPath),
    }).rejection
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
  ctx = bindCommand(pi, ctx, undefined, signal);
  commandFor(ctx).begin("remove");
  const candidates = eligibleCandidates(ctx, records, currentPath, "remove");
  const selected = selectedPath
    ? candidates.find((record) => pathsEqual(record.path, selectedPath))
    : await selectWorktree(ctx, "Remove linked worktree", candidates, currentPath, signal);
  const selection = commandFor(ctx).policy({
    type: "choose",
    required: !!selectedPath,
    id: selected?.path,
    action: "remove",
  });
  if (selection.rejection === "selection") throw new Error("Selected worktree cannot be removed");
  if (!selected) return;
  commandFor(ctx).target(selected);
  const selectedRecords = await listWorktrees(pi, ctx.cwd, ctx.signal);
  const initial = selectedRecords.find((record) => pathsEqual(record.path, selected.path));
  const admission = commandFor(ctx).policy({
    type: "target",
    registered: !!initial,
    sameIdentity: true,
    bare: initial?.bare ?? false,
    stale: initial?.prunableReason !== undefined,
    exists: !!initial && existsSync(initial.path),
    current: !!initial && pathsEqual(initial.path, currentPath),
  });
  if (admission.rejection)
    throw new Error("Selected worktree became unavailable. Select it again.");
  if (
    commandFor(ctx).policy({
      type: "removal-identity",
      same: sameWorktreeIdentity(selected, initial!),
    }).effect === "repreview"
  ) {
    await removeFlow(
      pi,
      ctx,
      selectedRecords,
      currentPath,
      signal,
      onTarget,
      selected.path,
      consent,
    );
    return;
  }
  const initialEligibility = commandFor(ctx).policy({
    type: "selection",
    required: true,
    candidate: candidateObservation(initial!, currentPath),
  });
  onTarget?.(selected.path);
  if (selection.rejection === "locked" || initialEligibility.rejection === "locked") {
    throw new Error(
      `Worktree is locked${selected.lockedReason ? `: ${selected.lockedReason}` : "."} Unlock it ` +
        `explicitly with Git before removal.`,
    );
  }
  if (selection.rejection === "stale" || initialEligibility.rejection === "stale") {
    throw new Error("The selected worktree path is stale. Use prune instead of remove.");
  }

  const inventory = classifyRemovalInventory(
    await worktreeInventory(pi, selected.path, ctx.signal),
  );
  const preview = await removalPreview(pi, selected.path, ctx.signal);
  consent?.onPreview(preview);
  const administrativePath = await worktreeAdministrativeDirectory(pi, selected.path, ctx.signal);
  const approvedHistoryRisks =
    selection.effect === "observe-history"
      ? historyRisks(
          selected.path,
          await unreachableAdministrativeHistoryOids(pi, ctx, administrativePath),
        )
      : [];
  commandFor(ctx).policy({
    type: "approve-removal",
    loss: preview.lossFingerprint,
    ignored: inventory.ignored,
    hasLosses:
      preview.changedFiles.length > 0 ||
      preview.untrackedFiles.length > 0 ||
      preview.unpushedCommits.length > 0 ||
      preview.activeWorkers.length > 0,
    administrativePath: pathIdentity(administrativePath),
    risks: approvedHistoryRisks,
  });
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
  const observed = beforeRemoval.find((record) => pathsEqual(record.path, selected.path));
  const registration = commandFor(ctx).policy({
    type: "target",
    registered: !!observed,
    sameIdentity: true,
    bare: false,
    stale: false,
    exists: true,
    current: false,
  });
  if (registration.rejection) throw new Error(`Worktree ${selected.path} is no longer registered.`);
  const latest = observed!;
  if (
    commandFor(ctx).policy({
      type: "removal-identity",
      same: sameWorktreeIdentity(selected, latest!),
    }).effect === "repreview"
  ) {
    await removeFlow(pi, ctx, beforeRemoval, currentPath, signal, onTarget, selected.path, consent);
    return;
  }
  if (
    commandFor(ctx).policy({
      type: "removal-state",
      main: latest.isMain,
      locked: latest.lockedReason !== undefined,
      stale: latest.prunableReason !== undefined,
    }).rejection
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
  const removalDecision = commandFor(ctx).policy({
    type: "recheck-removal",
    loss: latestPreview.lossFingerprint,
    consentRequired: !!consent,
    confirmedLoss:
      consent && hasLosses && latestPreview.lossFingerprint === preview.lossFingerprint
        ? consent.confirmedLoss()
        : undefined,
    ignored: latestInventory.ignored,
  });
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
  await assertAdministrativeHistoryUnchanged(pi, ctx, latest.path);
  await removeWorktree(pi, ctx.cwd, latest.path, ctx.signal, true);
  const updated = await listWorktrees(pi, ctx.cwd, ctx.signal);
  if (
    commandFor(ctx).policy({
      type: "removed",
      stillRegistered: updated.some((record) => pathsEqual(record.path, selected.path)),
    }).rejection
  ) {
    throw new Error(`Git remove returned success, but ${selected.path} is still registered.`);
  }
  safeNotify(ctx, `Removed worktree ${selected.path}.`, "info");
}

export async function pruneFlow(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
): Promise<void> {
  ctx = bindCommand(pi, ctx);
  commandFor(ctx).begin("prune");
  for (const record of pruneHeadCandidates(ctx, records)) {
    await assertDetachedHeadIsDurable(pi, ctx, record);
  }
  const preview = await prunePreview(pi, ctx.cwd, ctx.signal);
  const observation = commandFor(ctx).policy({ type: "prune-observed", preview });
  if (observation.effect !== "observe-history") {
    ctx.ui.notify("Git found no stale worktree metadata to prune.", "info");
    return;
  }
  const approvedHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  commandFor(ctx).policy({ type: "approve-prune", preview, risks: approvedHistoryRisks });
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
  for (const record of pruneHeadCandidates(ctx, latest)) {
    await assertDetachedHeadIsDurable(pi, ctx, record);
  }
  const beforePreviewHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  if (
    commandFor(ctx).policy({ type: "recheck-prune", preview, risks: beforePreviewHistoryRisks })
      .rejection
  ) {
    throw new Error("Stale worktree metadata changed after confirmation. Run prune again.");
  }
  const latestPreview = await prunePreview(pi, ctx.cwd, ctx.signal);
  const finalHistoryRisks = await inspectAdministrativePruneCandidates(pi, ctx);
  if (
    commandFor(ctx).policy({
      type: "recheck-prune",
      preview: latestPreview,
      risks: finalHistoryRisks,
    }).rejection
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
    commandFor(ctx).policy({
      type: "recheck-history",
      administrativePath: pathIdentity(latestAdministrativePath),
      risks: latestHistoryRisks,
    }).rejection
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
    const decision = commandFor(ctx).policy({
      type: "prune-candidate",
      indexDirty: candidate.indexDirty,
      head: candidate.head,
      headRefs,
      branchRef: candidate.branchRef,
      branchDurable,
    });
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
    if (decision.effect !== "observe-history") throw new Error("History inspection was refused.");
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
  const commits: { oid: string; refs: readonly string[] }[] = [];
  for (const oid of await administrativeHistoryOids(pi, ctx.cwd, administrativePath, ctx.signal)) {
    commits.push({ oid, refs: await durableRefsContaining(pi, ctx.cwd, oid, ctx.signal) });
  }
  return commandFor(ctx).policy({ type: "history-observed", commits }).oids!;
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
  const refs =
    record.detached && record.head
      ? await durableRefsContaining(pi, ctx.cwd, record.head, ctx.signal)
      : [];
  const decision = commandFor(ctx).policy({
    type: "detached",
    detached: record.detached,
    head: record.head,
    refs,
  });
  if (decision.rejection === "missing-head")
    throw new Error(`Detached worktree ${record.path} has no HEAD object. Refusing.`);
  if (decision.rejection === "head-not-durable") {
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
  const decision = commandFor(ctx).policy({
    type: "target",
    registered: !!latest,
    sameIdentity: latest ? sameWorktreeIdentity(selected, latest) : false,
    bare: false,
    stale: false,
    exists: true,
    current: false,
  });
  if (decision.rejection === "unregistered") {
    throw new Error(`Worktree ${selected.path} is no longer registered.`);
  }
  if (decision.rejection === "identity") {
    throw new Error(`Worktree ${selected.path} changed identity. Select it again.`);
  }
  return latest!;
}

function pruneHeadCandidates(ctx: ExtensionCommandContext, records: readonly WorktreeRecord[]) {
  const decision = commandFor(ctx).policy({
    type: "prune-heads",
    records: records.map((record) => ({
      id: record.path,
      stale: record.prunableReason !== undefined,
      detached: record.detached,
    })),
  });
  return records.filter((record) => decision.candidates?.includes(record.path));
}
function candidateObservation(record: WorktreeRecord, currentPath: string) {
  return {
    id: record.path,
    main: record.isMain,
    bare: record.bare,
    current: pathsEqual(record.path, currentPath),
    stale: record.prunableReason !== undefined,
    exists: existsSync(record.path),
    locked: record.lockedReason !== undefined,
  };
}
function eligibleCandidates(
  ctx: ExtensionCommandContext,
  records: readonly WorktreeRecord[],
  currentPath: string,
  action: "switch" | "remove",
): WorktreeRecord[] {
  const decision = commandFor(ctx).policy({
    type: "candidates",
    action,
    candidates: records.map((record) => candidateObservation(record, currentPath)),
  });
  return records.filter((record) => decision.candidates?.includes(record.path));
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
  if (commandFor(ctx).owner().rejection) return undefined;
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
  // The bound ctx.ui.select already waits through the command runtime.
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
