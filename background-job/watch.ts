import { randomBytes, createHash } from "node:crypto";
import { releaseWatchedOutput } from "./watch-output.mjs";
import type { AgentSHTransportAuthentication } from "../sandbox/api.ts";
import { authenticationBinding, saveSupervisorAuthentication } from "./supervisor-auth.mjs";
import { existsSync, rmSync } from "node:fs";
import { mkdir, realpath, stat, readdir, writeFile, readFile } from "node:fs/promises";
import { join, relative, isAbsolute, basename, dirname } from "node:path";
import { pinRuntimePath } from "./runtime-path.ts";
import { JobStore } from "./store.ts";
import { BackgroundJobManager, resolveExecutable, type SupervisedLogReader } from "./manager.ts";
import { jobOutputEnd, readWatch, saveWatch } from "./watch-runner.mjs";
import { initialReadLease, READ_LEASE_MAX_MS, readLeaseTtl } from "./supervised-read.mjs";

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
    if (
      w.version !== 1 ||
      w.owner !== this.owner ||
      (childId !== undefined && w.childId !== childId)
    )
      throw new Error("Watch belongs to another session or task");
    return w;
  }
  async create(
    cwd: string,
    p: WatchRequest,
    childId?: string,
    supervisor?: () => SupervisedWatchAccess,
  ): Promise<any> {
    if (
      !Array.isArray(p.patterns) ||
      p.patterns.length < 1 ||
      p.patterns.length > 16 ||
      p.patterns.some(
        (r) =>
          !r ||
          Object.keys(r).some((k) => !["name", "match"].includes(k)) ||
          typeof r.name !== "string" ||
          !r.name.trim() ||
          Buffer.byteLength(r.name) > 64 ||
          typeof r.match !== "string" ||
          !r.match.trim() ||
          Buffer.byteLength(r.match) > 256,
      )
    )
      throw new Error("watch requires 1–16 bounded literal patterns");
    if (new Set(p.patterns.map((r) => r.name)).size !== p.patterns.length)
      throw new Error("Pattern names must be unique");
    const pollMs = p.poll_ms ?? 2000;
    if (!Number.isSafeInteger(pollMs) || pollMs < 250 || pollMs > 60000)
      throw new Error("poll_ms must be 250–60000");
    if (
      p.watch_timeout_ms !== undefined &&
      (!Number.isSafeInteger(p.watch_timeout_ms) ||
        p.watch_timeout_ms < 1000 ||
        p.watch_timeout_ms > 7 * 86400000)
    )
      throw new Error("watch_timeout_ms must be 1 second–7 days");
    if (p.from !== undefined && !["start", "end"].includes(p.from)) throw new Error("Invalid from");
    const base = await realpath(cwd);
    let resultPath: string | undefined;
    let jobLog: string | undefined;
    // A native job's own output: its runner rewrites a bounded tail and
    // publishes where that tail sits, so the log may not exist yet.
    let jobOutput: { position: string } | undefined;
    if (p.job_id) {
      const job = await this.jobs.get(p.job_id);
      if (
        job.metadata.sessionId !== this.owner ||
        (childId !== undefined && job.metadata.childId !== childId)
      )
        throw new Error("Associated job belongs to another owner");
      childId ??= job.metadata.childId;
      if (job.metadata.pane && !job.metadata.observed && !p.log_path)
        throw new Error(
          "For stage alerts on a tmux pane, provide its append-only log_path. Pane lifetime and " +
            "output are already tracked without a watcher.",
        );
      resultPath = this.jobs.store.path(p.job_id, "result.json");
      jobLog = job.metadata.observed?.logPath ?? this.jobs.store.path(p.job_id, "output.log");
      if (!job.metadata.observed && !p.log_path)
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
    if (jobOutput) {
      file = jobLog!;
      info = { size: p.from === "start" ? 0 : jobOutputEnd(file, jobOutput.position) };
    } else if (supervisor) {
      // Supervised sessions read logs only through AgentSH, under its file policy.
      access = supervisor();
      file = p.log_path ? access.logPath(p.log_path) : jobLog!;
      // The approval for this read says it also covers the watch's later polls of the file. With
      // read leases it also leases the file to the watch for the watch's own timeout, or four
      // hours without one, capped at the server's maximum.
      const leases = access.leases?.supported === true;
      const leaseTtlMs = readLeaseTtl(p.watch_timeout_ms, access.leases?.maxTtlMs);
      const first = await access.read(file, 0, 1, {
        actor: { label: WATCH_READ_LABEL },
        ...(leases ? { lease: { ttl_ms: leaseTtlMs } } : {}),
      });
      info = { dev: first.device, ino: first.inode, size: first.size };
      const outcome = first.lease;
      const notGranted = outcome?.status === "not_granted" ? outcome.reason : undefined;
      if (leases && notGranted === "target_changed") {
        // A symlink swapped while AgentSH granted the lease: a rotation. Read the new target from
        // its start and lease it through one more approval.
        info = { size: 0 };
      }
      if (leases && notGranted === "lease_limit")
        notice =
          `AgentSH's read lease limit${outcome?.limit ? ` (${outcome.limit})` : ""} is ` +
          "reached, so Pi's own grant covers this watch instead.";
      // The token stays in this private (0600) state file and goes only to AgentSH.
      if (leases) leasing = initialReadLease(outcome, leaseTtlMs);
      supervised = {
        ...access.source,
        ...authenticationBinding(access.authentication),
        authenticationPath: this.file(id) + ".auth",
        actor: { ...access.source.actor, label: "Pi background_job watch", tool_call_id: id },
        path: file,
      };
      // The grant ends with the watch, at its timeout or after a day, or when the file changes.
      const lifetime = Math.min(p.watch_timeout_ms ?? WATCH_GRANT_MS, WATCH_GRANT_MS);
      // Without read leases, or once AgentSH's lease limit is reached, Pi keeps an identity-bound
      // grant for the watch instead.
      grant = {
        watchId: id,
        path: file,
        realPath: first.realPath,
        expiresAt: Date.now() + lifetime,
        identity: `${first.device}:${first.inode}`,
        active: () => this.running(id) && this.granting(id),
        current: () => this.identity(id),
      };
    } else {
      file = await realpath(p.log_path ?? jobLog ?? "");
      const rel = relative(base, file);
      if (file !== jobLog && (rel === ".." || rel.startsWith("../") || isAbsolute(rel)))
        throw new Error("Watched log must be within delegated cwd or belong to an owned job");
      const s = await stat(file);
      if (!s.isFile() || s.uid !== process.getuid?.())
        throw new Error("Watch requires a same-user regular log");
      info = s;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const lock = new JobStore(join(this.root, "lock-state"));
    return await lock.withLock(async (assertOwned) => {
      const all = await this.list();
      if (all.length >= 256)
        throw new Error(
          "Retained watch limit reached (256). Archive old watch records before creating more",
        );
      if (all.filter((w) => w.status === "running").length >= 64)
        throw new Error("Watch limit reached");
      const w = {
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
        status: "running",
        createdAt: new Date().toISOString(),
        deadline: p.watch_timeout_ms ? Date.now() + p.watch_timeout_ms : undefined,
        device: info.dev,
        inode: info.ino,
        offset: p.from === "start" ? 0 : info.size,
        pending: "",
        sequence: 0,
        droppedThrough: 0,
        events: [],
      };
      await assertOwned();
      try {
        if (supervised)
          saveSupervisorAuthentication(supervised.authenticationPath, access!.authentication);
        saveWatch(this.file(id), w);
        await assertOwned();
        await this.ensureRunner(assertOwned);
      } catch (error) {
        rmSync(this.file(id) + ".auth", { force: true });
        await assertOwned();
        w.status = "failed";
        saveWatch(this.file(id), w);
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
      return readWatch(file).status === "running" && !existsSync(file + ".stop");
    } catch {
      return false;
    }
  }
  /** Whether Pi's own grant covers the watch: without read leases, or past the lease limit. */
  granting(id: string): boolean {
    try {
      const w = readWatch(this.file(id));
      return !w.leasing || w.leaseLimited === true;
    } catch {
      return false;
    }
  }
  /** The file identity a running watch expects, as "device:inode"; none after a rotation. */
  identity(id: string): string | undefined {
    try {
      const w = readWatch(this.file(id));
      return this.running(id) && Number.isSafeInteger(w.device) && Number.isSafeInteger(w.inode)
        ? `${w.device}:${w.inode}`
        : undefined;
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
    if (previous?.metadata.sessionId === this.owner) {
      if (["starting", "running"].includes(previous.status)) return;
      if (
        previous.result &&
        Date.parse(previous.result.finishedAt) - Date.parse(previous.metadata.createdAt) < 1000 &&
        Date.now() - Date.parse(previous.result.finishedAt) < 30000
      )
        throw new Error(
          "Watch runner exited during startup. Automatic restart is delayed 30 seconds",
        );
    }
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
    await writeFile(join(this.root, "service"), job.metadata.id, { mode: 0o600 });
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
    if (!Number.isSafeInteger(acknowledged) || acknowledged < 0)
      throw new Error("Invalid acknowledged cursor");
    if (after === undefined) after = acknowledged;
    if (!Number.isSafeInteger(after) || after! < 0) throw new Error("Invalid event cursor");
    const events = w.events.filter((e: any) => e.sequence > after!).slice(0, 32);
    return {
      ...this.summary(w),
      events,
      acknowledged_through: acknowledged,
      next_sequence: events.at(-1)?.sequence ?? after,
      overflow: after! < w.droppedThrough,
    };
  }
  async ack(id: string, through: number, childId?: string) {
    const w = this.load(id, childId);
    if (!Number.isSafeInteger(through) || through < 0 || through > w.sequence)
      throw new Error("Invalid acknowledgement cursor");
    const lock = new JobStore(join(this.root, "ack-lock"));
    await lock.withLock(async (assertOwned) => {
      let previous = 0;
      try {
        previous = Number(await readFile(this.file(id) + ".ack", "utf8"));
      } catch {}
      await assertOwned();
      await writeFile(this.file(id) + ".ack", String(Math.max(previous, through)), { mode: 0o600 });
    });
    return { watch_id: id, acknowledged_through: through };
  }
  async stop(id: string, childId?: string) {
    const watch = this.load(id, childId);
    await writeFile(this.file(id) + ".stop", "stop", { mode: 0o600 });
    releaseWatchedOutput(watch);
    return { watch_id: id, status: "stopping" };
  }
  async recover() {
    if ((await this.list()).some((w) => w.status === "running")) {
      const lock = new JobStore(join(this.root, "lock-state"));
      await lock.withLock(async (assertOwned) => {
        await assertOwned();
        await this.ensureRunner(assertOwned);
      });
    }
  }
}
