// Pi Auto Goal status, cleanup and recovery checks for TuiNativeManager.
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ownedWorktrees } from "../shared/subagent-worktrees.ts";
import { type TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import type {
  DelegatedGoalChild,
  PiAutoGoalView,
  GoalOriginBinding,
  DelegatedGoalClearVerification,
} from "../workflows/delegated-goal-contract.ts";
import { parsePrRef } from "../workflows/goal/prs.ts";
import type { GoalPr } from "../shared/goal-state.ts";
import {
  type HumanForgetReport,
  isHumanForgetResourceStatus,
  validHumanForgetResourceViews,
} from "../workflows/human-goal-forget.ts";
import { requestGoalWorker } from "./goal-rpc.ts";
import { managedGoalBinding } from "./managed-goal.ts";
import { type Publication } from "./native-lifecycle-publication-machine.ts";
import {
  bindPiAutoResourceReport,
  readPiAutoClearSnapshot,
  runPiAutoClearProof,
  runPiAutoResourceRecordInspect,
  runPiAutoResourceReport,
  unverifiedPiAutoResourceRows,
  verifyPiAutoClearProof,
} from "./pi-auto-goal-clear.ts";
import { isPiAutoDraftId, piAutoGoalStatusEnvironment } from "./pi-auto-goal-environment.ts";
import {
  type PiAutoRepositoryBinding,
  validatePiAutoWorkerManifest,
  verifyPiAutoGoalCleanup,
  verifyPiAutoGoalSeal,
  verifyPiAutoGoalStatus,
  verifyPiAutoGoalStopped,
  verifyPiAutoUnappliedDraft,
} from "./pi-auto-goal-receipt.ts";
import { callTuiWorker } from "./tui-worker-client.ts";
import { readPrivateJson } from "./tui-worker-store.ts";
import { buildPiAutoRepositoryBindings } from "./tui-worker-tmux.ts";
import { ManagedGoalStopPendingError, waitForGoalStop } from "./goal-stop.ts";
import type { PiAutoGoalController } from "./pi-auto-goal-controller.ts";
import { claimGoalResumeDraft } from "./goal-publication.ts";

const PI_AUTO_STATUS_TIMEOUT_MS = 30_000;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function runPiAutoGoalStatus(
  workerExecutable: string,
  manifestPath: string,
  stateDirectory: string,
): Promise<unknown> {
  if (
    !isAbsolute(workerExecutable) ||
    !workerExecutable.startsWith("/nix/store/") ||
    realpathSync.native(workerExecutable) !== workerExecutable ||
    !isAbsolute(manifestPath)
  )
    return Promise.reject(
      new Error("Pinned Pi Auto worker executable or manifest path is invalid"),
    );
  const executableStat = lstatSync(workerExecutable);
  if (!executableStat.isFile() || executableStat.isSymbolicLink() || !(executableStat.mode & 0o111))
    return Promise.reject(
      new Error("Pinned Pi Auto worker executable is not an immutable executable"),
    );
  return new Promise((resolveOutput, reject) => {
    execFile(
      workerExecutable,
      ["--goal-status", manifestPath],
      {
        encoding: "utf8",
        timeout: PI_AUTO_STATUS_TIMEOUT_MS,
        maxBuffer: 1 << 20,
        env: piAutoGoalStatusEnvironment(stateDirectory),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `Pi Auto worker status failed: ${
                String(stderr).trim().slice(0, 1000) || error.message
              }`,
            ),
          );
          return;
        }
        try {
          resolveOutput(JSON.parse(stdout));
        } catch {
          reject(new Error("Pi Auto worker status returned invalid JSON"));
        }
      },
    );
  });
}
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
function runPiAutoGoalResourceInspect(
  workerExecutable: string,
  manifestPath: string,
  sessionId: string,
  stateDirectory: string,
): Promise<unknown> {
  if (
    !isAbsolute(workerExecutable) ||
    !workerExecutable.startsWith("/nix/store/") ||
    realpathSync.native(workerExecutable) !== workerExecutable ||
    !isAbsolute(manifestPath) ||
    !isPiAutoDraftId(sessionId)
  )
    return Promise.reject(new Error("Pinned Pi Auto resource inspection context is invalid"));
  const executableStat = lstatSync(workerExecutable);
  if (!executableStat.isFile() || executableStat.isSymbolicLink() || !(executableStat.mode & 0o111))
    return Promise.reject(new Error("Pinned Pi Auto worker executable is not immutable"));
  return new Promise((resolveOutput, reject) => {
    execFile(
      workerExecutable,
      ["--goal-resource-inspect", manifestPath, sessionId],
      {
        encoding: "utf8",
        timeout: PI_AUTO_STATUS_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: piAutoGoalStatusEnvironment(stateDirectory),
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(
            new Error(
              `Pi Auto resource journal inspection failed: ${
                String(stderr).trim().slice(0, 1000) || error.message
              }`,
            ),
          );
          return;
        }
        try {
          resolveOutput(JSON.parse(stdout));
        } catch {
          reject(new Error("Pi Auto resource inspection returned invalid JSON"));
        }
      },
    );
  });
}

/** Pi Auto Goal checks. They read the manager's retained worker state but never change it. */
export class PiAutoGoalBackend<
  C extends Pick<DelegatedGoalChild, "taskId" | "childId"> & { reaped?: boolean },
  G extends { children: C[] },
> {
  private readonly manager: PiAutoGoalController<C, G>;
  constructor(manager: PiAutoGoalController<C, G>) {
    this.manager = manager;
  }
  async preparePiAutoGoalOrigins(roots: string[], origins?: GoalOriginBinding[]) {
    return await buildPiAutoRepositoryBindings(roots, origins);
  }
  private async piAutoGoalState(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { m } = await this.manager.goalManifest(owner, child, entryId, true);
    const binding = managedGoalBinding(m);
    if (binding.backend !== "pi-auto") throw new Error("Only a Pi Auto Goal has Draft status");
    const retained = (m as any).piAutoGoal;
    const directory = dirname(m.controlSocket);
    const manifestPath = join(directory, "pi-auto-goal-manifest.json");
    if (
      !retained ||
      retained.workerExecutable !== child.piAutoWorkerBin ||
      retained.manifestPath !== manifestPath ||
      typeof retained.stateDirectory !== "string" ||
      !isAbsolute(retained.stateDirectory) ||
      !Array.isArray(retained.repositoryBindings) ||
      !Array.isArray(retained.originBindings) ||
      retained.originBindings.length !== retained.repositoryBindings.length ||
      (retained.resumeDraftId !== undefined && !isPiAutoDraftId(retained.resumeDraftId))
    )
      throw new Error("Pinned Pi Auto executable or repository bindings changed");
    const manifest = readPrivateJson(manifestPath);
    const repositories = retained.repositoryBindings as PiAutoRepositoryBinding[];
    const origins = retained.originBindings as GoalOriginBinding[];
    if (
      origins.some((origin, index) => {
        const attempt = repositories[index];
        return (
          !attempt ||
          origin.name !== attempt.name ||
          origin.repository !== attempt.repository ||
          origin.assigned_branch !== attempt.assigned_branch ||
          origin.forgeRepository !== attempt.forgeRepository
        );
      })
    )
      throw new Error("Pinned Pi Auto Goal branch or repository identity changed");
    return {
      binding,
      manifest,
      manifestPath,
      workerExecutable: retained.workerExecutable as string,
      stateDirectory: retained.stateDirectory as string,
      resourceRecordVersion: retained.resourceRecordVersion as 1 | undefined,
      resourceRecordPath: retained.resourceRecordPath as string | undefined,
      launcherManifestPath: join(directory, "manifest.json"),
      originBindings: origins,
      resumeDraftId: retained.resumeDraftId as string | undefined,
      expected: {
        workerDirectory: directory,
        sessionFile: m.sessionFile,
        repositories,
        resumeDraftId: retained.resumeDraftId as string | undefined,
      },
    };
  }
  private async readPiAutoGoalStatus(owner: string, child: DelegatedGoalChild, entryId: string) {
    const launch = await this.piAutoGoalState(owner, child, entryId);
    const status = await runPiAutoGoalStatus(
      launch.workerExecutable,
      launch.manifestPath,
      launch.stateDirectory,
    );
    return { ...launch, status };
  }
  private async inspectPiAutoGoalResources(
    launch: { workerExecutable: string; manifestPath: string; stateDirectory: string },
    sessionId: string,
  ) {
    return await runPiAutoGoalResourceInspect(
      launch.workerExecutable,
      launch.manifestPath,
      sessionId,
      launch.stateDirectory,
    );
  }
  /** Narrow diagnostic runner seams. Resume keeps its receipt-gated inspector above. */
  private piAutoHumanForgetWorkerSha256(executable: string): string {
    return createHash("sha256").update(readFileSync(executable)).digest("hex");
  }
  private async runPiAutoHumanForgetReport(
    executable: string,
    manifestPath: string,
    stateDirectory: string,
  ) {
    return await runPiAutoResourceReport(executable, manifestPath, stateDirectory);
  }
  private async inspectPiAutoHumanForgetRecord(
    executable: string,
    manifestPath: string,
    sessionId: string,
    stateDirectory: string,
  ) {
    return await runPiAutoResourceRecordInspect(
      executable,
      manifestPath,
      sessionId,
      stateDirectory,
    );
  }
  async preparePiAutoGoalResume(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    expectedOrigins: GoalOriginBinding[],
  ): Promise<
    | {
        piAutoContinuity?: {
          stateDirectory: string;
          resumeDraftId: string;
          repositoryBindings: PiAutoRepositoryBinding[];
          priorResourceRecordPath: string;
          priorManifestPath: string;
        };
        landed?: true;
      }
    | undefined
  > {
    return await this.piAutoGoalContinuity(owner, child, entryId, expectedOrigins);
  }
  private async piAutoGoalContinuity(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    expectedOrigins: GoalOriginBinding[],
  ): Promise<
    | {
        piAutoContinuity?: {
          stateDirectory: string;
          resumeDraftId: string;
          repositoryBindings: PiAutoRepositoryBinding[];
          priorResourceRecordPath: string;
          priorManifestPath: string;
        };
        landed?: true;
      }
    | undefined
  > {
    const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
    if (JSON.stringify(launch.originBindings) !== JSON.stringify(expectedOrigins))
      throw new Error("Saved Goal repository origins differ from the retained Pi Auto attempt");
    const currentBindings = await this.preparePiAutoGoalOrigins(
      launch.originBindings.map((origin) => origin.repository),
      launch.originBindings,
    );
    if (
      verifyPiAutoGoalStopped(
        launch.manifest,
        launch.status,
        launch.binding.identity,
        entryId,
        launch.expected,
      ) === "discarded-failure"
    )
      return undefined;
    const sealed = verifyPiAutoGoalSeal(
      launch.manifest,
      launch.status,
      launch.binding.identity,
      entryId,
      launch.expected,
      { allowFailedSealed: true },
    );
    const status = launch.status as any;
    claimGoalResumeDraft(owner, entryId, status.draft_id);
    const finalization = status.finalization;
    if (finalization?.complete === true) {
      const finished = verifyPiAutoGoalCleanup(
        launch.manifest,
        launch.status,
        launch.binding.identity,
        entryId,
        launch.expected,
      );
      // The host applied a change from this Draft. Its PR, not a new Draft, carries the Goal on.
      return finished.some(
        (repo) => repo.intent === "applied" && repo.result_commit !== repo.baseline_commit,
      )
        ? { landed: true }
        : undefined;
    }
    const resumeDraftId = verifyPiAutoUnappliedDraft(status, sealed);
    if (
      launch.resourceRecordVersion !== 1 ||
      typeof launch.resourceRecordPath !== "string" ||
      !isAbsolute(launch.resourceRecordPath) ||
      resolve(launch.resourceRecordPath) !== launch.resourceRecordPath ||
      dirname(launch.resourceRecordPath) !== launch.expected.workerDirectory ||
      basename(launch.resourceRecordPath) !== "pi-auto-goal-resources.json"
    )
      throw new Error(
        "This older Pi Auto Goal has no complete resource journal. Automatic Resume is refused. " +
          "Use normal human recovery without backfilling the journal.",
      );
    const journal = (await this.inspectPiAutoGoalResources(launch, resumeDraftId)) as any;
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const selectedIdentity = launch.binding.identity;
    if (
      !journal ||
      journal.schema_version !== 1 ||
      journal.kind !== "pi-auto-goal-resource-record" ||
      journal.entry_id !== entryId ||
      journal.session_id !== resumeDraftId ||
      journal.owner_uid !== process.getuid?.() ||
      journal.owner_boot_id !== bootId ||
      journal.identity?.sessionId !== selectedIdentity.sessionId ||
      journal.identity?.runtimeId !== selectedIdentity.runtimeId ||
      journal.identity?.taskId !== selectedIdentity.taskId ||
      journal.identity?.childId !== selectedIdentity.childId ||
      journal.identity?.jobId !== selectedIdentity.jobId ||
      journal.identity?.attempt !== selectedIdentity.attempt ||
      journal.identity?.workerEpoch !== selectedIdentity.workerEpoch ||
      journal.manifest?.path !== launch.manifestPath ||
      journal.launcher?.path !== launch.launcherManifestPath ||
      !/^[a-f0-9]{64}$/.test(journal.header_digest ?? "") ||
      !Number.isSafeInteger(journal.sequence) ||
      !Array.isArray(journal.resources) ||
      journal.resources.length !== journal.sequence ||
      JSON.stringify(journal.repos) !== JSON.stringify((launch.manifest as any).repos) ||
      canonicalJson(journal.origin_bindings) !== canonicalJson(launch.originBindings) ||
      canonicalJson(journal.repository_bindings) !== canonicalJson(launch.expected.repositories)
    )
      throw Object.assign(new Error("The Pi Auto resource journal belongs to a different Draft"), {
        code: "pi_auto_journal_mismatch",
      });
    if (
      currentBindings.some(
        (binding, index) =>
          binding.baseline_commit !== launch.expected.repositories[index]?.baseline_commit,
      )
    )
      throw new Error(
        "Host repository HEAD moved since the unfinalized Pi Auto Draft; refusing Resume",
      );
    return {
      piAutoContinuity: {
        stateDirectory: launch.stateDirectory,
        resumeDraftId,
        repositoryBindings: launch.expected.repositories,
        priorResourceRecordPath: launch.resourceRecordPath,
        priorManifestPath: launch.manifestPath,
      },
    };
  }
  async waitPiAutoGoalExit(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    timeoutMs = 30_000,
  ) {
    const deadline = Date.now() + timeoutMs;
    let lastStatusError = "wrapper has not exited";
    while (Date.now() < deadline) {
      const { m } = await this.manager.goalManifest(owner, child, entryId, true);
      if ((await this.manager.tmux.inspect(m)).dead) {
        try {
          const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
          verifyPiAutoGoalStopped(
            launch.manifest,
            launch.status,
            launch.binding.identity,
            entryId,
            launch.expected,
          );
          return;
        } catch (error) {
          lastStatusError = error instanceof Error ? error.message : String(error);
        }
      }
      await pause(50);
    }
    throw new Error(`Pi Auto worker did not exit with a valid seal receipt: ${lastStatusError}`);
  }
  async stopPiAutoGoalAttempt(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
  ): Promise<void> {
    const { m } = await this.manager.goalManifest(owner, child, entryId, true);
    const binding = managedGoalBinding(m);
    if (binding.backend !== "pi-auto")
      throw new Error("Graceful Goal teardown requires the pinned Pi Auto backend");
    if (!(await this.manager.tmux.inspect(m)).dead) {
      const cancelled = await callTuiWorker(m, { operation: "cancel" }, { timeoutMs: 5_000 });
      if (!cancelled.ok && !(await this.manager.tmux.inspect(m)).dead)
        throw new Error("Pi Auto worker cancellation was not confirmed");
      if (!(await this.manager.tmux.inspect(m)).dead) {
        await waitForGoalStop(async () => {
          const status = await callTuiWorker(m, { operation: "status" }, { timeoutMs: 1_000 });
          if (!status.ok || (status.data as any)?.active !== false)
            throw new ManagedGoalStopPendingError();
        }, this.manager.goalStopTimeoutMs);
        const stopped = await requestGoalWorker(binding.path, {
          token: binding.token,
          identity: binding.identity,
          request: { operation: "shutdown" },
        });
        if (!(stopped as any)?.stopped || (stopped as any)?.executionStopped !== true)
          throw new Error("The Pi Auto worker did not confirm that it shut down");
      }
    }
    await this.waitPiAutoGoalExit(owner, child, entryId);
  }
  /** Guest checkouts disappear with the verified VM volume. Host-managed descendants
   * are independent resources: neither an empty VM nor a human override proves those gone.
   * Inspect only; cleanup must still go through normal guarded worktree/reap controls.
   */
  private async verifyPiAutoHostCleanup(owner: string, child: DelegatedGoalChild, entryId: string) {
    const { g, c, m } = await this.manager.goalManifest(owner, child, entryId, true);
    if (!c.reaped && !(await this.manager.tmux.inspect(m)).dead)
      throw new Error(
        "Pi Auto controlling host worker must exit before final cleanup verification",
      );
    const roots = [{ ...g, children: [c] }];
    const owners = new Set<string>();
    const descendants = this.manager.descendantGroups(owner, roots, owners, true, true);
    if (this.manager.inventoryErrors.length)
      throw new Error("Pi Auto host descendant inventory is unverifiable");
    if (descendants.some((group) => group.children.some((item) => item.reaped !== true)))
      throw new Error("Pi Auto host descendants must be reaped before completion");
    const targets = [
      { ownerSessionId: owner, taskId: c.taskId, childId: c.childId },
      ...this.manager.worktreeTargets(descendants),
    ];
    const records = await ownedWorktrees();
    if (
      records.some((record) =>
        [record, ...(record.borrowers ?? [])].some(
          (identity) =>
            owners.has(identity.ownerSessionId) ||
            targets.some(
              (target) =>
                target.ownerSessionId === identity.ownerSessionId &&
                target.taskId === identity.taskId &&
                target.childId === identity.childId,
            ),
        ),
      )
    )
      throw Object.assign(
        new Error(
          "This Goal still owns host worktrees. Remove them with the worktree cleanup controls " +
            "first.",
        ),
        { code: "pi_auto_host_worktrees_remain" },
      );
  }
  async verifyGoalCleanup(owner: string, child: DelegatedGoalChild, entryId: string) {
    await this.manager.verifyGoalStopped(owner, child, entryId);
    await this.verifyPiAutoHostCleanup(owner, child, entryId);
    const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
    const kind = verifyPiAutoGoalStopped(
      launch.manifest,
      launch.status,
      launch.binding.identity,
      entryId,
      launch.expected,
    );
    // A fully discarded failed bootstrap is cleanup, never sealed output.
    if (kind === "sealed")
      return verifyPiAutoGoalCleanup(
        launch.manifest,
        launch.status,
        launch.binding.identity,
        entryId,
        launch.expected,
      );
    // Discarded failed bootstraps are cleanup, never sealed output authority.
    return [];
  }
  async verifyGoalCompletion(owner: string, child: DelegatedGoalChild, entryId: string) {
    await this.manager.verifyGoalStopped(owner, child, entryId);
    await this.verifyPiAutoHostCleanup(owner, child, entryId);
    const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
    return verifyPiAutoGoalStatus(
      launch.manifest,
      launch.status,
      launch.binding.identity,
      entryId,
      launch.expected,
    );
  }
  async verifyGoalPublishedPr(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    pr: GoalPr,
  ) {
    await this.manager.verifyGoalStopped(owner, child, entryId);
    const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
    // Publication precedes merge-driven host worktree cleanup. Only final completion
    // (including the human override) requires that independent host cleanup proof.
    const verified = verifyPiAutoGoalStatus(
      launch.manifest,
      launch.status,
      launch.binding.identity,
      entryId,
      launch.expected,
    );
    const parsed = parsePrRef(pr.ref);
    const matches = verified.repositories.filter(
      (candidate) =>
        candidate.forgeRepository?.toLowerCase() === parsed.repo &&
        candidate.assigned_branch === pr.branch &&
        candidate.result_commit === (pr.head ?? pr.headSha),
    );
    if (matches.length !== 1)
      throw new Error(
        "Published PR does not uniquely match an applied repository, branch and head",
      );
    const repository = matches[0];
    const origin = repository
      ? launch.originBindings.find((candidate) => candidate.repository === repository.repository)
      : undefined;
    if (!repository || !origin || repository.result_commit === origin.baseline_commit)
      throw new Error("Published PR does not match a changed host-applied repository in this Goal");
    if (!pr.branch || pr.branch !== origin.assigned_branch)
      throw new Error("Published PR source branch does not match its pinned Goal branch");
    if (!(pr.head ?? pr.headSha) || (pr.head ?? pr.headSha) !== repository.result_commit)
      throw new Error(
        "Host forge verification did not bind the PR head to the applied result commit",
      );
  }
  /** Fresh clear-only authority; never reused by normal stop or launch reconciliation. */
  async verifyGoalClearable(owner: string, context: DelegatedGoalClearVerification) {
    const { entry, child, intent, entryRevision } = context;
    if (
      !child ||
      child.backend !== "pi-auto" ||
      entryRevision !== entry.revision ||
      entry.status === "active" ||
      intent.entryId !== entry.id ||
      intent.action !== "goals.start" ||
      typeof intent.requestId !== "string" ||
      !intent.requestId ||
      typeof intent.writerEpoch !== "string" ||
      !intent.writerEpoch ||
      !Number.isSafeInteger(intent.expectedEntryRevision) ||
      intent.expectedEntryRevision < 1 ||
      intent.expectedEntryRevision > entryRevision ||
      intent.previousChild !== null ||
      !isDeepStrictEqual(child, entry.child)
    )
      throw new Error("Only a failed Pi Auto Start can be cleared this way");
    const { c, m } = await this.manager.goalManifest(owner, child, entry.id, true);
    const recordPath = join(dirname(m.controlSocket), "pi-auto-goal-resources.json");
    if (m.piAutoGoal?.resourceRecordVersion !== 1 || m.piAutoGoal.resourceRecordPath !== recordPath)
      throw new Error(
        `Pi cannot check this Goal's cleanup. A human can run /goal forget ${entry.id}`,
      );
    await this.manager.verifyGoalHostStopped(owner, child, entry.id, c, m);
    await this.verifyPiAutoHostCleanup(owner, child, entry.id);
    const launch = await this.piAutoGoalState(owner, child, entry.id);
    validatePiAutoWorkerManifest(
      launch.manifest,
      launch.binding.identity,
      entry.id,
      launch.expected,
    );
    const nonce = randomBytes(16).toString("hex");
    const proof = await runPiAutoClearProof(
      launch.workerExecutable,
      launch.manifestPath,
      launch.stateDirectory,
      nonce,
    );
    const manifest = readPiAutoClearSnapshot(launch.manifestPath);
    const launcherPath = join(dirname(m.controlSocket), "manifest.json");
    const launcher = readPiAutoClearSnapshot(launcherPath);
    const record = readPiAutoClearSnapshot(recordPath);
    const abortPath = join(dirname(m.controlSocket), "launch-abort");
    const abort = readPiAutoClearSnapshot(abortPath);
    if (
      abort.bytes.toString("utf8") !== "abort\n" ||
      typeof process.getuid !== "function" ||
      !isDeepStrictEqual(JSON.parse(manifest.bytes.toString("utf8")), launch.manifest) ||
      !isDeepStrictEqual(JSON.parse(launcher.bytes.toString("utf8")), m)
    )
      throw new Error("Retained launch changed during clear verification");
    const tracked = m.piAutoGoal as typeof m.piAutoGoal & {
      priorResourceRecordPath?: string;
      priorManifestPath?: string;
    };
    verifyPiAutoClearProof(proof, {
      nonce,
      entryId: entry.id,
      identity: launch.binding.identity,
      manifest: { path: launch.manifestPath, sha256: manifest.sha256 },
      launcher: { path: launcherPath, sha256: launcher.sha256 },
      worker: {
        path: launch.workerExecutable,
        sha256: createHash("sha256").update(readFileSync(launch.workerExecutable)).digest("hex"),
      },
      record: {
        path: recordPath,
        sha256: record.sha256,
        document: JSON.parse(record.bytes.toString("utf8")),
      },
      launchAbort: { path: abortPath, sha256: abort.sha256 },
      uid: process.getuid(),
      bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      stateDirectory: launch.stateDirectory,
      priorRecordPath: tracked?.priorResourceRecordPath,
      priorManifestPath: tracked?.priorManifestPath,
      repositories: launch.expected.repositories,
      origins: launch.originBindings,
    });
    await this.manager.goalManifest(owner, child, entry.id, true);
    await this.verifyPiAutoHostCleanup(owner, child, entry.id);
  }
  /** Read-only display of the retained Draft and Go's current VM resource checks.
   * Logical stop, reap and receipt lifecycle flags never become physical VM claims.
   */
  async piAutoGoalView(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
  ): Promise<PiAutoGoalView> {
    const checkedAt = () => {
      const at = Date.now();
      return Number.isSafeInteger(at) && at >= 0 && at <= 8_640_000_000_000_000 ? at : null;
    };
    const unknown = () => ({
      draftId: null,
      checkedAt: checkedAt(),
      vm: [],
      summary: "VM resource state is unknown.",
    });
    try {
      const launch = await this.piAutoGoalState(owner, child, entryId);
      validatePiAutoWorkerManifest(
        launch.manifest,
        launch.binding.identity,
        entryId,
        launch.expected,
      );
      const report = await this.humanForgetReport(owner, child, entryId);
      let draftId: string | null = null;
      let vm: PiAutoGoalView["vm"] = [];
      if (report.state === "readable") {
        // These rows are already authenticated by the existing Go report binder.
        const sessions = report.entries.filter((item) => item.kind === "session");
        if (sessions.length) {
          const session = sessions[0];
          if (
            sessions.length !== 1 ||
            !isPiAutoDraftId(session.key) ||
            session.key !== session.key.toLowerCase() ||
            session.resource.session_id !== session.key ||
            (launch.resumeDraftId !== undefined && session.key !== launch.resumeDraftId)
          )
            throw new Error("Pi Auto diagnostic session identity is inconsistent");
          draftId = session.key;
        }
        vm = report.entries.flatMap(({ kind, key, status }) => {
          if (kind !== "vm_launch" && kind !== "vm_identity" && kind !== "vm_boot") return [];
          if (status === "recorded") throw new Error("Invalid VM resource diagnostic status");
          return [{ kind, key, status }];
        });
        // Display bounds only. Never truncate a checked roster into an apparent complete view.
        if (
          vm.length > 1000 ||
          vm.some(({ key }) => !key || key.length > 1024 || /[\0\r\n]/.test(key))
        )
          vm = [];
      }
      if (draftId === null) {
        // Receipt identity is separate from current physical resource observations.
        try {
          const retained = await this.readPiAutoGoalStatus(owner, child, entryId);
          if ((retained.status as any)?.sealed === true)
            verifyPiAutoGoalSeal(
              launch.manifest,
              retained.status,
              launch.binding.identity,
              entryId,
              launch.expected,
              { allowFailedSealed: true },
            );
          else
            verifyPiAutoGoalStopped(
              launch.manifest,
              retained.status,
              launch.binding.identity,
              entryId,
              launch.expected,
            );
          const retainedId = (retained.status as any).draft_id;
          if (isPiAutoDraftId(retainedId) && retainedId === retainedId.toLowerCase())
            draftId = retainedId;
        } catch {
          // No authenticated retained Draft identity is available.
        }
      }
      const after = await this.piAutoGoalState(owner, child, entryId);
      if (!isDeepStrictEqual(after, launch))
        throw new Error("Pi Auto Goal attempt changed during diagnostic inspection");
      return {
        draftId,
        checkedAt: checkedAt(),
        vm,
        summary: vm.length
          ? "Go VM resource checks. " +
            `${vm.filter((item) => item.status === "present").length} present, ` +
            `${vm.filter((item) => item.status === "gone").length} gone, ` +
            `${vm.filter((item) => item.status === "unknown").length} unknown.`
          : "VM resource state is unknown.",
      };
    } catch {
      // Do not leak runner errors, unverified rows or a successor's Draft identity.
      return unknown();
    }
  }
  /** Read-only diagnostics for the human UI. Never an automatic absence certificate. */
  async humanForgetReport(
    owner: string,
    child: DelegatedGoalChild | null,
    entryId: string,
  ): Promise<HumanForgetReport> {
    if (!this.manager.lifecycleContext(owner, undefined, false))
      throw new Error("Managed Goal owner context changed");
    const legacy = (): HumanForgetReport => ({
      state: "legacy",
      entries: [],
      cleanupCommands: [],
      note: "This Goal has no complete resource record. Pi cannot check its cleanup.",
    });
    if (!child || child.backend !== "pi-auto") return legacy();
    let recordPath: string | undefined;
    try {
      const { m } = await this.manager.goalManifest(owner, child, entryId, true);
      if (!m.piAutoGoal) return legacy();
      const tracked = m.piAutoGoal;
      if (
        !Object.hasOwn(tracked, "resourceRecordVersion") &&
        !Object.hasOwn(tracked, "resourceRecordPath")
      )
        return legacy();
      recordPath = join(dirname(m.controlSocket), "pi-auto-goal-resources.json");
      if (tracked.resourceRecordVersion !== 1 || tracked.resourceRecordPath !== recordPath)
        throw new Error("Resource record marker is invalid");
      const binding = managedGoalBinding(m);
      const launcherPath = join(dirname(m.controlSocket), "manifest.json");
      const manifestSnapshot = readPiAutoClearSnapshot(tracked.manifestPath);
      const launcherSnapshot = readPiAutoClearSnapshot(launcherPath);
      const recordSnapshot = readPiAutoClearSnapshot(recordPath);
      const manifestDocument = JSON.parse(manifestSnapshot.bytes.toString("utf8"));
      const launcherDocument = JSON.parse(launcherSnapshot.bytes.toString("utf8"));
      if (
        !isDeepStrictEqual(
          manifestDocument,
          (await this.piAutoGoalState(owner, child, entryId)).manifest,
        ) ||
        !isDeepStrictEqual(launcherDocument, m)
      )
        throw new Error("Retained launch changed during resource inspection");
      const value: any = await this.runPiAutoHumanForgetReport(
        tracked.workerExecutable,
        tracked.manifestPath,
        tracked.stateDirectory,
      );
      let retainedSessionId: unknown;
      try {
        retainedSessionId = JSON.parse(recordSnapshot.bytes.toString("utf8"))?.session_id;
      } catch {
        throw new Error("Retained resource record header is not readable");
      }
      if (typeof retainedSessionId !== "string")
        throw new Error("Retained resource record has no session identity");
      const inspected = await this.inspectPiAutoHumanForgetRecord(
        tracked.workerExecutable,
        tracked.manifestPath,
        retainedSessionId,
        tracked.stateDirectory,
      );
      const entries = bindPiAutoResourceReport(value, {
        record: { path: recordPath, ...recordSnapshot },
        inspected,
        sessionId: retainedSessionId,
        manifest: {
          path: tracked.manifestPath,
          ...manifestSnapshot,
          document: manifestDocument,
        },
        launcher: { path: launcherPath, ...launcherSnapshot, document: launcherDocument },
        entryId,
        identity: binding.identity,
        uid: process.getuid?.() ?? -1,
        worker: {
          path: tracked.workerExecutable,
          sha256: this.piAutoHumanForgetWorkerSha256(tracked.workerExecutable),
        },
        bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim(),
      });
      const manifestAfter = readPiAutoClearSnapshot(tracked.manifestPath);
      const launcherAfter = readPiAutoClearSnapshot(launcherPath);
      const recordAfter = readPiAutoClearSnapshot(recordPath);
      if (
        manifestAfter.sha256 !== manifestSnapshot.sha256 ||
        launcherAfter.sha256 !== launcherSnapshot.sha256 ||
        recordAfter.sha256 !== recordSnapshot.sha256
      )
        throw new Error("Retained snapshot changed during resource inspection");
      // The generic wrapped header and every row were bound above to the same
      // Go-inspected snapshots. Do not reinterpret it as Go's flat CLI report.
      const views = entries.map((item: any, index: number) => {
        if (
          item.sequence !== index + 1 ||
          typeof item.kind !== "string" ||
          typeof item.key !== "string" ||
          !item.key ||
          !item.resource ||
          typeof item.resource !== "object" ||
          Array.isArray(item.resource) ||
          !isHumanForgetResourceStatus(item.kind, item.status) ||
          (item.detail !== undefined && typeof item.detail !== "string")
        )
          throw new Error("Resource check entry does not match its reservation");
        return {
          sequence: item.sequence,
          kind: item.kind,
          key: item.key,
          resource: item.resource,
          status: item.status,
          ...(typeof item.detail === "string" ? { detail: item.detail } : {}),
        };
      });
      if (!validHumanForgetResourceViews(views))
        throw new Error("Resource check inventory has invalid completion linkage");
      const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
      return {
        state: "readable",
        recordPath,
        recordSha256: value.record.sha256,
        entries: views,
        cleanupCommands: views.some((item: any) => item.status === "present")
          ? [`${quote(tracked.workerExecutable)} --goal-repair ${quote(tracked.manifestPath)}`]
          : [],
        note: "These checks are a snapshot. Review them before acting.",
      };
    } catch {
      let unverifiedRows: unknown[] = [];
      if (recordPath) {
        try {
          unverifiedRows = unverifiedPiAutoResourceRows(readPiAutoClearSnapshot(recordPath).bytes);
        } catch {
          // Preserve an empty list only when no snapshot rows can safely be extracted.
        }
      }
      return {
        state: "unverified",
        ...(recordPath ? { recordPath } : {}),
        entries: [],
        unverifiedRows,
        cleanupCommands: [],
        note:
          "The pinned Go inspection and retained snapshot could not be bound. " +
          "Every displayed row is unverified. Report this bug with the Goal ID and record path; " +
          "do not include credentials.",
      };
    }
  }
  /** Owner check only for explicit human disposition, never cleanup or stop proof.
   * Registry/UI additionally require non-active state, no open PR and refused reconciliation.
   * Missing/corrupt resource records cannot disable this human-only escape hatch.
   */
  async verifyLegacyGoalForget(owner: string, _child: DelegatedGoalChild | null, entryId: string) {
    if (!this.manager.lifecycleContext(owner, undefined, false))
      throw new Error("Managed Goal owner context changed");
    if (!entryId) throw new Error("Choose a saved Goal to forget");
  }
  /** Whether the attempt's receipt shows its VM stopped with the Draft sealed. Any doubt is no. */
  async stoppedSealed(owner: string, child: DelegatedGoalChild, entryId: string) {
    try {
      const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
      return (
        verifyPiAutoGoalStopped(
          launch.manifest,
          launch.status,
          launch.binding.identity,
          entryId,
          launch.expected,
        ) === "sealed"
      );
    } catch {
      return false;
    }
  }
  /** A Pi Auto Goal is stopped only when its worker reports the VM stopped. */
  async verifyVmStopped(
    owner: string,
    child: DelegatedGoalChild,
    entryId: string,
    m: TuiWorkerManifest,
  ) {
    try {
      const launch = await this.readPiAutoGoalStatus(owner, child, entryId);
      verifyPiAutoGoalStopped(
        launch.manifest,
        launch.status,
        launch.binding.identity,
        entryId,
        launch.expected,
      );
    } catch (error) {
      const legacy =
        m.piAutoGoal &&
        !Object.hasOwn(m.piAutoGoal, "resourceRecordVersion") &&
        !Object.hasOwn(m.piAutoGoal, "resourceRecordPath");
      if (legacy)
        throw new Error(
          "This older Goal has no complete resource record, so Pi cannot check its cleanup.\n" +
            "Its VM may still run after the host worker exited.\n" +
            `A human can review its resources with /goal forget ${entryId}.\n` +
            "Forget removes only the Goal records. It does not clean up resources.\n" +
            `Details. ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      const worker = m.piAutoGoal?.workerExecutable ?? child.piAutoWorkerBin;
      const manifest = m.piAutoGoal?.manifestPath;
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const action =
        worker && manifest
          ? `${quote(worker)} --goal-repair ${quote(manifest)}`
          : "repair or discard the Goal's Draft";
      throw new Error(
        "Pi could not confirm that the Pi Auto VM stopped.\n" +
          `To clean it up, run ${action}.\n` +
          "If repair fails, leave this Goal blocked and report it.\n" +
          `Details. ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}
