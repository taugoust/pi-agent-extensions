import { randomBytes, createHash } from "node:crypto";
import { step } from "./watch-machine.mjs";
import { releaseWatchedOutput, retainWatchedOutput, retainedOutput } from "./watch-output.mjs";
import type { AgentSHTransportAuthentication } from "../sandbox/api.ts";
import { authenticationBinding, saveSupervisorAuthentication } from "./supervisor-auth.mjs";
import { existsSync, renameSync, rmSync } from "node:fs";
import { mkdir, realpath, stat, readdir, writeFile, readFile } from "node:fs/promises";
import { join, relative, isAbsolute, basename, dirname } from "node:path";
import { pinRuntimePath } from "./runtime-path.ts";
import { JobStore } from "./store.ts";
import { BackgroundJobManager, resolveExecutable, type SupervisedLogReader } from "./manager.ts";
import { jobOutputEnd, readWatch, saveWatch } from "./watch-runner.mjs";
import { READ_LEASE_MAX_MS, releaseReadLease } from "./supervised-read.mjs";

export type WatchRequest = {
  log_path?: string;
  patterns: Array<{ name: string; match: string }>;
  from?: "start" | "end";
  poll_ms?: number;
  watch_timeout_ms?: number;
  job_id?: string;
};
/**
 * Log access in a supervised session. The first read runs in the tool call, so an approval
 * prompt belongs to it; the watch runner then polls the supervisor socket directly.
 */
export type SupervisedWatchAccess = {
  source: { socketPath: string; sessionId: string; actor: Record<string, unknown> };
  authentication: AgentSHTransportAuthentication;
  logPath(path: string): string;
  read: SupervisedLogReader;
  /** AgentSH read leases: when supported, a watch leases its file instead of a Pi-side grant. */
  leases?: { supported: boolean; maxTtlMs?: number };
  /**
   * Register the watch with the sandbox, so a read the user allows covers the watch's later polls
   * of the same file. Returns whether its first read is covered already.
   */
  grant?(grant: {
    watchId: string;
    path: string;
    realPath: string;
    expiresAt: number;
    /** The file identity of the first read, as "device:inode". */
    identity: string;
    active: () => boolean;
    /** The identity the watch currently expects, or undefined right after a rotation. */
    current: () => string | undefined;
  }): boolean;
};
/** A watch's first read is approved for its later polls too, for at most a day. */
const WATCH_GRANT_MS = READ_LEASE_MAX_MS;
const WATCH_READ_LABEL =
  "Pi background_job watch (allowing it also covers the watch's polls of this file until unwatch " +
  "or expiry)";
const runnerPath = pinRuntimePath(
  new URL("./watch-runner.mjs", import.meta.url),
  "background-job watch runner",
);
const validId = (id: string) => {
  if (!/^watch-[0-9a-f]{24}$/.test(id)) throw new Error("Invalid watch_id");
  return id;
};
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
export class WatchManager {
  readonly root: string;
  constructor(
    readonly jobs: BackgroundJobManager,
    readonly owner: string,
  ) {
    this.root = join(
      jobs.store.root,
      "watches",
      createHash("sha256").update(owner).digest("hex").slice(0, 32),
    );
  }
  private file(id: string) {
    return join(this.root, validId(id) + ".json");
  }
  private load(id: string, childId?: string): any {
    const w = readWatch(this.file(id));
    const result = step(w, { type: "owner", owner: this.owner, childId });
    if (result.rejected) throw new Error(result.rejected);
    return w;
  }
  async create(
    cwd: string,
    p: WatchRequest,
    childId?: string,
    supervisor?: () => SupervisedWatchAccess,
  ): Promise<any> {
    const validation = step({}, { type: "create-validation", request: p });
    if (validation.rejected) throw new Error(validation.rejected);
    const pollMs = validation.pollMs;
    const base = await realpath(cwd);
    let resultPath: string | undefined;
    let jobLog: string | undefined;
    // A native job's own output: its runner rewrites a bounded tail and
    // publishes where that tail sits, so the log may not exist yet.
    let jobOutput: { position: string } | undefined;
    if (p.job_id) {
      const job = await this.jobs.get(p.job_id);
      const admission = step(
        {},
        {
          type: "job-admission",
          metadata: job.metadata,
          owner: this.owner,
          childId,
          logPath: p.log_path,
        },
      );
      if (admission.rejected) throw new Error(admission.rejected);
      childId = admission.childId;
      resultPath = this.jobs.store.path(p.job_id, "result.json");
      jobLog = job.metadata.observed?.logPath ?? this.jobs.store.path(p.job_id, "output.log");
      if (admission.jobOutput)
        jobOutput = { position: this.jobs.store.path(p.job_id, "output-position.json") };
    }
    // Supervised polls name the watch, so a grant for its first read can cover them.
    const id = `watch-${randomBytes(12).toString("hex")}`;
    let file: string;
    let info: { dev?: number; ino?: number; size: number };
    let grant: Parameters<NonNullable<SupervisedWatchAccess["grant"]>>[0] | undefined;
    let access: SupervisedWatchAccess | undefined;
    let supervised:
      | (SupervisedWatchAccess["source"] & {
          path: string;
          authenticationPath: string;
          generation?: number;
          incarnationId?: string;
        })
      | undefined;
    let leasing: Record<string, unknown> = {};
    let notice: string | undefined;
    const acquisition = step(
      {},
      {
        type: "initial-source",
        jobOutput: Boolean(jobOutput),
        supervisor: Boolean(supervisor),
        from: p.from,
      },
    );
    if (acquisition.source === "job-output") {
      file = jobLog!;
      info = { size: acquisition.locateEnd ? jobOutputEnd(file, jobOutput!.position) : 0 };
    } else if (acquisition.source === "supervised") {
      // Supervised sessions read logs only through AgentSH, under its file policy.
      access = supervisor!();
      file = p.log_path ? access.logPath(p.log_path) : jobLog!;
      // The approval for this read says it also covers the watch's later polls of the file. With
      // read leases it also leases the file to the watch for the watch's own timeout, or four
      // hours without one, capped at the server's maximum.
      const leases = access.leases?.supported === true;
      const initial = step(
        {},
        {
          type: "lease-initial-request",
          supported: leases,
          timeout: p.watch_timeout_ms,
          serverMax: access.leases?.maxTtlMs,
          maxTtl: READ_LEASE_MAX_MS,
          now: Date.now(),
        },
      );
      const leaseTtlMs = initial.ttl;
      const first = await access.read(file, 0, 1, {
        actor: { label: WATCH_READ_LABEL },
        ...(initial.lease ? { lease: initial.lease } : {}),
      });
      info = { dev: first.device, ino: first.inode, size: first.size };
      const outcome = first.lease;
      const admitted = step(
        {},
        { type: "lease-initial-result", supported: leases, outcome, ttl: leaseTtlMs },
      );
      if (admitted.resetIdentity) {
        // A symlink swapped while AgentSH granted the lease: a rotation. Read the new target from
        // its start and lease it through one more approval.
        info = { size: 0 };
      }
      if (admitted.limited)
        notice =
          `AgentSH's read lease limit${outcome?.limit ? ` (${outcome.limit})` : ""} is ` +
          "reached, so Pi's own grant covers this watch instead.";
      // The token stays in this private (0600) state file and goes only to AgentSH.
      leasing = admitted.state;
      supervised = {
        ...access.source,
        ...authenticationBinding(access.authentication),
        authenticationPath: this.file(id) + ".auth",
        actor: { ...access.source.actor, label: "Pi background_job watch", tool_call_id: id },
        path: file,
      };
      // The grant ends with the watch, at its timeout or after a day, or when the file changes.
      const grantTiming = step(
        {},
        {
          type: "lease-initial-request",
          supported: leases,
          timeout: p.watch_timeout_ms,
          maxTtl: WATCH_GRANT_MS,
          now: Date.now(),
        },
      );
      // Without read leases, or once AgentSH's lease limit is reached, Pi keeps an identity-bound
      // grant for the watch instead.
      grant = {
        watchId: id,
        path: file,
        realPath: first.realPath,
        expiresAt: grantTiming.grantExpiresAt,
        identity: `${first.device}:${first.inode}`,
        active: () => this.running(id) && this.granting(id),
        current: () => this.identity(id),
      };
    } else {
      file = await realpath(p.log_path ?? jobLog ?? "");
      const rel = relative(base, file);
      const containment = {
        ownedLog: file === jobLog,
        outside: rel === ".." || rel.startsWith("../") || isAbsolute(rel),
      };
      const pathAdmission = step(
        {},
        { type: "native-admission", ...containment, regular: true, sameUser: true },
      );
      if (pathAdmission.rejected) throw new Error(pathAdmission.rejected);
      const s = await stat(file);
      const admission = step(
        {},
        {
          type: "native-admission",
          ...containment,
          regular: s.isFile(),
          sameUser: s.uid === process.getuid?.(),
        },
      );
      if (admission.rejected) throw new Error(admission.rejected);
      info = s;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = new JobStore(join(this.root, "lock-state"));
    return await lock.withLock(async (assertOwned) => {
      await this.reconcileOwnerSettlementLocked(assertOwned);
      const all = await this.list();
      const admission = step({}, { type: "create-admission", records: all });
      if (admission.rejected) throw new Error(admission.rejected);
      const w = step(
        {},
        {
          type: "create-record",
          now: Date.now(),
          timeout: p.watch_timeout_ms,
          from: p.from,
          info,
          record: {
            version: 1,
            id,
            owner: this.owner,
            childId,
            path: file,
            cwd: base,
            patterns: p.patterns,
            pollMs,
            resultPath,
            jobOutput,
            ...(supervised ? { supervised, ...leasing } : {}),
          },
        },
      ).state;
      await assertOwned();
      try {
        if (supervised)
          saveSupervisorAuthentication(supervised.authenticationPath, access!.authentication);
        if (!saveWatch(this.file(id), w))
          throw new Error("Watch cleanup is in progress. Retry creating the watch");
        await assertOwned();
        await this.ensureRunner(assertOwned);
      } catch (error) {
        rmSync(this.file(id) + ".auth", { force: true });
        await assertOwned();
        saveWatch(this.file(id), step(w, { type: "startup-failed" }).state);
        throw error;
      }
      if (grant) access?.grant?.(grant);
      return { ...this.summary(w), ...(notice ? { notice } : {}) };
    });
  }
  /** Whether a watch still runs; a stop request counts as stopped. */
  running(id: string): boolean {
    try {
      const file = this.file(id);
      return step(readWatch(file), { type: "grant-view", stop: existsSync(file + ".stop") })
        .running;
    } catch {
      return false;
    }
  }
  /** Whether Pi's own grant covers the watch: without read leases, or past the lease limit. */
  granting(id: string): boolean {
    try {
      const w = readWatch(this.file(id));
      return step(w, { type: "grant-view" }).granting;
    } catch {
      return false;
    }
  }
  /** The file identity a running watch expects, as "device:inode"; none after a rotation. */
  identity(id: string): string | undefined {
    try {
      const w = readWatch(this.file(id));
      return step(w, { type: "grant-view", stop: !this.running(id) }).identity;
    } catch {
      return undefined;
    }
  }
  private summary(w: any) {
    // An owned job's own log is internal; name the job instead of its log file.
    const job = w.jobOutput && w.resultPath ? basename(dirname(w.resultPath)) : undefined;
    return {
      watch_id: w.id,
      status: w.status,
      ...(job ? { job_id: job } : { log_path: w.path }),
      label: job ?? basename(w.path),
      sequence: w.sequence,
      dropped_through: w.droppedThrough,
      child_id: w.childId,
    };
  }
  private async ensureRunner(assertOwned?: () => Promise<void>) {
    let previous;
    try {
      const id = (await readFile(join(this.root, "service"), "utf8")).trim();
      previous = await this.jobs.get(id);
    } catch {}
    const recovery = step(
      {},
      {
        type: "runner-recovery",
        previous,
        owner: this.owner,
        now: Date.now(),
      },
    );
    if (recovery.action === "keep") return;
    if (recovery.action === "delay")
      throw new Error(
        "Watch runner exited during startup. Automatic restart is delayed 30 seconds",
      );
    const node = await resolveExecutable("node");
    const runner = runnerPath();
    await assertOwned?.();
    const job = await this.jobs.start({
      command: `${quote(node)} ${quote(runner)} ${quote(this.root)}`,
      cwd: this.root,
      sessionId: this.owner,
      name: "Persistent log watch service",
      infrastructure: true,
    });
    await assertOwned?.();
    // Replace atomically: a reader must never see the truncated file mid-write.
    const service = join(this.root, "service");
    const temporary = `${service}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(temporary, job.metadata.id, { mode: 0o600 });
    renameSync(temporary, service);
  }
  async list(childId?: string, strict = false): Promise<any[]> {
    let names: string[];
    try {
      names = await readdir(this.root);
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return [];
    }
    const result = [];
    for (const name of names.filter((n) => /^watch-[0-9a-f]{24}\.json$/.test(n))) {
      try {
        result.push(this.summary(this.load(name.slice(0, -5), childId)));
      } catch (error) {
        if (strict) throw error;
      }
    }
    return result;
  }
  async events(id: string, after?: number, childId?: string): Promise<any> {
    const w = this.load(id, childId);
    let acknowledged = 0;
    try {
      acknowledged = Number(await readFile(this.file(id) + ".ack", "utf8"));
    } catch {}
    const result = step(w, { type: "events", after, acknowledged });
    if (result.rejected) throw new Error(result.rejected);
    return { ...this.summary(w), ...result.view };
  }
  async ack(id: string, through: number, childId?: string) {
    const w = this.load(id, childId);
    const validation = step(w, { type: "ack", through, previous: 0 });
    if (validation.rejected) throw new Error(validation.rejected);
    const lock = new JobStore(join(this.root, "ack-lock"));
    await lock.withLock(async (assertOwned) => {
      let previous = 0;
      try {
        previous = Number(await readFile(this.file(id) + ".ack", "utf8"));
      } catch {}
      await assertOwned();
      const result = step(w, { type: "ack", through, previous });
      await writeFile(this.file(id) + ".ack", String(result.state.acknowledged), { mode: 0o600 });
    });
    return { watch_id: id, acknowledged_through: through };
  }
  async stop(id: string, childId?: string) {
    const watch = this.load(id, childId);
    await writeFile(this.file(id) + ".stop", "stop", { mode: 0o600 });
    releaseWatchedOutput(watch);
    return { watch_id: id, status: step(watch, { type: "stop-request" }).status };
  }
  private settlementGate() {
    return join(this.root, "owner-settling");
  }
  /** Prevent runner scans from starting or committing while owner cleanup is in progress. */
  async beginOwnerSettlementLocked(
    reason: "session-shutdown" | "dead-owner-reap",
    assertOwned: () => Promise<void> = async () => {},
    runnerEvidence: Array<{
      id: string;
      ownerPid: number;
      ownerToken?: string;
      sessionId?: string;
      infrastructure?: boolean;
      name?: string;
    }> = [],
  ) {
    for (const evidence of runnerEvidence)
      if (
        !/^job-[0-9a-f]{24}$/.test(evidence.id) ||
        evidence.sessionId !== this.owner ||
        evidence.infrastructure !== true ||
        evidence.name !== "Persistent log watch service" ||
        !Number.isSafeInteger(evidence.ownerPid) ||
        (evidence.ownerToken !== undefined && typeof evidence.ownerToken !== "string")
      )
        throw new Error("Watch runner cleanup evidence is invalid");
    await this.reconcileOwnerSettlementLocked(assertOwned);
    await assertOwned();
    const gate = this.settlementGate();
    const temporary = `${gate}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    await writeFile(
      temporary,
      JSON.stringify({
        version: 1,
        owner: this.owner,
        reason,
        createdAt: Date.now(),
        runners: runnerEvidence,
      }),
      { mode: 0o600 },
    );
    renameSync(temporary, gate);
    await assertOwned();
  }
  async finishOwnerSettlementLocked(assertOwned: () => Promise<void> = async () => {}) {
    await assertOwned();
    rmSync(this.settlementGate(), { force: true });
  }
  /** Retry a cleanup interrupted after its durable gate was written. Caller holds lock-state. */
  async reconcileOwnerSettlementLocked(assertOwned: () => Promise<void> = async () => {}) {
    let gate: any;
    try {
      gate = JSON.parse(await readFile(this.settlementGate(), "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (
      gate?.version !== 1 ||
      gate.owner !== this.owner ||
      !["session-shutdown", "dead-owner-reap"].includes(gate.reason) ||
      !Number.isSafeInteger(gate.createdAt) ||
      !Array.isArray(gate.runners)
    )
      throw new Error("Watch owner cleanup evidence is invalid");
    await assertOwned();
    const runners: Array<{ id: string; result: unknown }> = [];
    for (const evidence of gate.runners) {
      if (
        !/^job-[0-9a-f]{24}$/.test(evidence?.id ?? "") ||
        evidence.sessionId !== this.owner ||
        evidence.infrastructure !== true ||
        evidence.name !== "Persistent log watch service" ||
        !Number.isSafeInteger(evidence.ownerPid) ||
        (evidence.ownerToken !== undefined && typeof evidence.ownerToken !== "string")
      )
        throw new Error("Watch runner cleanup evidence is invalid");
      let runner;
      try {
        runner = await this.jobs.get(evidence.id);
      } catch (error) {
        if (
          (error as any)?.code !== "BACKGROUND_JOB_NOT_FOUND" &&
          (error as NodeJS.ErrnoException).code !== "ENOENT"
        )
          throw error;
      }
      if (!runner) continue;
      if (
        runner.metadata.sessionId !== evidence.sessionId ||
        runner.metadata.infrastructure !== evidence.infrastructure ||
        runner.metadata.name !== evidence.name ||
        runner.metadata.ownerPid !== evidence.ownerPid ||
        runner.metadata.ownerToken !== evidence.ownerToken
      )
        throw new Error("Watch runner ownership changed during cleanup recovery");
      if (!runner.result) {
        if (gate.reason === "dead-owner-reap")
          throw new Error("Dead-owner runner cancellation was not confirmed");
        await assertOwned();
        await this.jobs.cancel(evidence.id);
      }
      runners.push({ id: evidence.id, result: runner.result });
    }
    await this.preserveOwnerOutputLocked();
    await this.settleOwnerLocked(gate.reason, assertOwned);
    for (const runner of runners) {
      await assertOwned();
      await this.jobs.reap(runner.id);
    }
    await this.finishOwnerSettlementLocked(assertOwned);
    return true;
  }
  /** Capture the dead owner's exact watch-runner record after cancellation has completed. */
  async ownerRunnerEvidenceLocked() {
    let id: string;
    try {
      id = (await readFile(join(this.root, "service"), "utf8")).trim();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    if (!/^job-[0-9a-f]{24}$/.test(id))
      throw new Error("Watch runner identity is invalid during cleanup");
    let runner;
    try {
      runner = await this.jobs.get(id);
    } catch (error) {
      if (
        (error as any)?.code === "BACKGROUND_JOB_NOT_FOUND" ||
        (error as NodeJS.ErrnoException).code === "ENOENT"
      )
        return [];
      throw error;
    }
    if (
      runner.metadata.sessionId !== this.owner ||
      runner.metadata.infrastructure !== true ||
      runner.metadata.name !== "Persistent log watch service" ||
      !runner.result
    )
      throw new Error("Dead-owner watch runner is not conclusively stopped");
    return [runner.metadata];
  }
  /** Preserve watched job bytes before their job records are reaped. Caller holds lock-state. */
  async preserveOwnerOutputLocked() {
    const records = await this.list(undefined, true);
    for (const record of records) {
      if (!record.job_id) continue;
      const watch = readWatch(this.file(record.watch_id));
      if (record.status !== "running" && watch.retainOutput !== true) continue;
      retainWatchedOutput(this.jobs.store.root, record.job_id);
      if (!existsSync(join(retainedOutput(this.jobs.store.root, record.job_id), "output.log")))
        throw new Error("Could not preserve unread watched job output");
    }
  }
  /** Settle owned watches after owner death. Caller holds lock-state and the settlement gate. */
  async settleOwnerLocked(
    reason: "session-shutdown" | "dead-owner-reap",
    assertOwned: () => Promise<void> = async () => {},
  ) {
    const records = await this.list(undefined, true);
    let settled = 0;
    for (const record of records) {
      await assertOwned();
      const file = this.file(record.watch_id);
      const watch = readWatch(file);
      const stopped = step(watch, {
        type: "owner-stopped",
        owner: this.owner,
        reason,
        now: Date.now(),
      });
      if (stopped.rejected) throw new Error(stopped.rejected);
      const lease = step(stopped.state, { type: "lease-end" });
      if ((stopped.settled || lease.token) && !saveWatch(file, lease.state, true))
        throw new Error("Could not persist settled watch state");
      rmSync(file + ".stop", { force: true });
      if (lease.token) await releaseReadLease(lease.state.supervised, lease.token);
      if (lease.state.supervised?.authenticationPath)
        rmSync(lease.state.supervised.authenticationPath, { force: true });
      await assertOwned();
      if (stopped.settled) settled++;
    }
    return settled;
  }
  async recover() {
    const hasGate = existsSync(this.settlementGate());
    if (!hasGate && !step({}, { type: "recover-needed", records: await this.list() }).needed)
      return;
    const lock = new JobStore(join(this.root, "lock-state"));
    await lock.withLock(async (assertOwned) => {
      await this.reconcileOwnerSettlementLocked(assertOwned);
      const records = await this.list();
      if (step({}, { type: "recover-needed", records }).needed)
        await this.ensureRunner(assertOwned);
    });
  }
}
