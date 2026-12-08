// Explicit gate parsing and typed-output validation adapted from nicobailon/pi-subagents
// src/runs/shared/acceptance.ts at 3ce6185a. MIT, Copyright (c) 2026 Nico Bailon.
// See agents/LICENSE and THIRD_PARTY.md. No upstream shell runner or cache is used.
import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  openSync,
  closeSync,
  fstatSync,
  readSync,
  opendirSync,
  lstatSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { join, dirname } from "node:path";
import type { JobParams } from "../shared/background-job.ts";
import { step, type Event } from "./verification-machine.ts";
import { schemaCheck } from "./verification-output.ts";
export { applyTypedVerifyOutput } from "./verification-output.ts";

function advance(record: VerificationRecord, event: Event) {
  const result = step({ record }, event);
  if (!result.accepted) throw new Error(result.reason);
  const next = result.state.record;
  if (record.runs.length === next.runs.length) {
    next.runs = next.runs.map((run, index) => Object.assign(record.runs[index], run));
  }
  Object.assign(record, next);
  return result.effects;
}

export type VerificationGate = {
  command: string;
  timeoutMs?: number;
  output?: "json";
  schema?: Record<string, unknown>;
  verdict?: { path: string[]; equals: string | number | boolean | null };
};
export type VerificationIdentity = {
  ownerSessionId: string;
  taskId: string;
  childId: string;
  attempt: number;
  workerEpoch: string;
  runtimeId: string;
  cwd: string;
};
export type VerificationStatus =
  | "not-configured"
  | "checking"
  | "passed"
  | "failed"
  | "unavailable"
  | "interrupted"
  | "cancelled"
  | "timed-out"
  | "stale";
export type VerificationRun = {
  gate: VerificationGate;
  status: VerificationStatus;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  jobId?: string;
  dispatchId?: string;
  exitCode: number | null;
  signal?: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  error?: string;
  structuredOutput?: unknown;
  businessVerdict?: boolean;
  workspaceBefore?: string;
  workspaceAfter?: string;
  dispatchState?: "not-dispatched" | "intent" | "observed" | "cleanup-pending" | "cleaned";
  evidenceCaptured?: boolean;
};
export type VerificationRecord = {
  version: 1;
  identity: VerificationIdentity;
  contract: string;
  status: VerificationStatus;
  runs: VerificationRun[];
};
export type VerificationJobs = {
  start(callId: string, command: string, signal?: AbortSignal): Promise<any>;
  execute(callId: string, params: JobParams, signal?: AbortSignal): Promise<any>;
  /** Trusted supervisor metadata lookup, not a model-provided job ID/name claim. */
  resolve?(callId: string, command: string, jobId?: string): Promise<string | null | undefined>;
  /** Re-read actual supervisor result/streams and bind them to this dispatch/cwd/command. */
  attest?(run: VerificationRun, identity: VerificationIdentity): Promise<boolean>;
};
// Process-private receipts are intentionally not serialized. Worker JSON, even a
// perfectly shaped record with matching fingerprints, is never verification authority.
const liveReceipts = new WeakMap<VerificationRecord, string>();
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const scalar = (v: unknown) =>
  v === null ||
  typeof v === "string" ||
  typeof v === "boolean" ||
  (typeof v === "number" && Number.isFinite(v));

/** Adapted from upstream parseGateInput; no cwd/env/allowFailure or inferred gates. */
export function validateVerification(input: unknown): VerificationGate[] {
  if (input === undefined) return [];
  if (
    !Array.isArray(input) ||
    input.length < 1 ||
    input.length > 8 ||
    Buffer.byteLength(JSON.stringify(input)) > 32 * 1024
  )
    throw new Error("verification requires 1–8 bounded explicit gates");
  return input.map((g) => {
    if (!object(g)) throw new Error("verification gate must be an object");
    for (const k of Object.keys(g))
      if (!["command", "timeoutMs", "output", "schema", "verdict"].includes(k))
        throw new Error(`gate.${k} is not supported`);
    if (typeof g.command !== "string" || !g.command.trim() || Buffer.byteLength(g.command) > 8192)
      throw new Error("gate requires a bounded non-empty command");
    if (g.output !== undefined && g.output !== "json")
      throw new Error('gate.output must be "json"');
    if (
      g.timeoutMs !== undefined &&
      (!Number.isSafeInteger(g.timeoutMs) || g.timeoutMs < 1 || g.timeoutMs > 600_000)
    )
      throw new Error("gate.timeoutMs must be 1–600000");
    if (g.schema !== undefined) {
      if (g.output !== "json") throw new Error('gate.schema requires output: "json"');
      schemaCheck(g.schema, undefined, true);
    }
    if (
      g.verdict !== undefined &&
      (g.output !== "json" ||
        !object(g.verdict) ||
        Object.keys(g.verdict).some((k) => !["path", "equals"].includes(k)) ||
        !Array.isArray(g.verdict.path) ||
        g.verdict.path.length > 16 ||
        g.verdict.path.some((k: unknown) => typeof k !== "string" || k.length > 256) ||
        !Object.hasOwn(g.verdict, "equals") ||
        !scalar(g.verdict.equals))
    )
      throw new Error("gate.verdict requires JSON output, path and scalar equals");
    return structuredClone(g) as VerificationGate;
  });
}
export const verificationContract = (gates: VerificationGate[]) => hash(JSON.stringify(gates));
export function initialVerification(
  identity: VerificationIdentity,
  gates: VerificationGate[],
): VerificationRecord {
  const contract = verificationContract(gates);
  const result = step(
    { record: { version: 1, identity, contract, status: "not-configured", runs: [] } },
    { type: "initialize", identity, gates, contract },
  );
  if (!result.accepted) throw new Error(result.reason);
  return result.state.record;
}

/** Repository-committed scope for workspace identity, relative to the identity root. */
export const VERIFICATION_SCOPE_FILE = ".pi/verification-scope.json";
type VerificationScope = { inputs: string[]; outputs: string[] };

function scopePaths(value: unknown, field: string, required: boolean): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || (required && !value.length) || value.length > 64)
    throw new Error(
      `${VERIFICATION_SCOPE_FILE}: ${field} must be ${required ? "a non-empty" : "an"} ` +
        `array of at most 64 paths`,
    );
  return value.map((path) => {
    if (
      typeof path !== "string" ||
      !path ||
      path.length > 512 ||
      path.startsWith("/") ||
      path.endsWith("/") ||
      path.split("/").some((part) => !part || part === "." || part === ".." || part === ".git")
    )
      throw new Error(
        `${VERIFICATION_SCOPE_FILE}: ${field} entries must be relative paths ` +
          `inside the workspace, without . or .. segments or .git`,
      );
    return `/${path}`;
  });
}

/**
 * Reads the optional scope file. A present but unreadable, linked or malformed file fails
 * closed.
 */
function readVerificationScope(root: string): VerificationScope | undefined {
  const path = join(root, VERIFICATION_SCOPE_FILE);
  let text: string;
  try {
    if (!lstatSync(path).isFile())
      throw new Error(`${VERIFICATION_SCOPE_FILE} must be a regular file`);
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  if (Buffer.byteLength(text) > 64 * 1024)
    throw new Error(`${VERIFICATION_SCOPE_FILE} exceeds 64 KiB`);
  const value = JSON.parse(text);
  if (
    !object(value) ||
    value.version !== 1 ||
    Object.keys(value).some((k) => !["version", "inputs", "outputs"].includes(k))
  )
    throw new Error(
      `${VERIFICATION_SCOPE_FILE} must be {"version":1,"inputs":[...],"outputs"?:[...]}`,
    );
  return {
    inputs: scopePaths(value.inputs, "inputs", true),
    outputs: scopePaths(value.outputs, "outputs", false),
  };
}

const within = (key: string, path: string) => key === path || key.startsWith(`${path}/`);

/** Cwd tree bytes/modes, including untracked/ignored files, excluding only .git metadata.
 * No git/shell execution, environment fingerprint, cache, or claim of full reproducibility.
 * Refuse symlinks/special files and oversized trees rather than omit relevant inputs.
 * A committed verification scope narrows the tree to its declared inputs minus its outputs. */
export function workspaceIdentity(cwd: string): string {
  const actualCwd = realpathSync(cwd),
    digest = createHash("sha256");
  let root = actualCwd;
  // Include sibling inputs when cwd is nested inside a Git worktree. Do not run
  // git or follow its metadata links; this is a byte-tree identity, not a revision claim.
  for (let directory = actualCwd; ; directory = dirname(directory)) {
    try {
      lstatSync(join(directory, ".git"));
      root = directory;
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    if (dirname(directory) === directory) break;
  }
  const scope = readVerificationScope(root);
  // The scope file itself is always an input, so editing it revokes acceptance.
  const inputs = scope ? [...scope.inputs, `/${VERIFICATION_SCOPE_FILE}`] : undefined;
  const skip = (key: string) =>
    !!scope &&
    (scope.outputs.some((path) => within(key, path)) ||
      !inputs!.some((path) => within(key, path) || within(path, key)));
  let files = 0,
    bytes = 0;
  const visit = (directory: string, relative: string, depth: number) => {
    if (depth > 64) throw new Error("Workspace identity depth limit exceeded");
    const handle = opendirSync(directory),
      names: string[] = [];
    try {
      for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (entry.name === ".git") continue;
        if (names.length + files >= 20_000)
          throw new Error("Workspace identity file limit exceeded");
        names.push(entry.name);
      }
    } finally {
      handle.closeSync();
    }
    for (const name of names.sort()) {
      if (name === ".git" || skip(`${relative}/${name}`)) continue;
      if (++files > 20_000) throw new Error("Workspace identity file limit exceeded");
      const path = join(directory, name),
        key = `${relative}/${name}`,
        s = lstatSync(path);
      if (s.isSymbolicLink() || (!s.isDirectory() && !s.isFile()))
        throw new Error(`Workspace identity unsupported entry: ${key}`);
      digest.update(JSON.stringify([key, s.mode]));
      if (s.isDirectory()) visit(path, key, depth + 1);
      else {
        if ((bytes += s.size) > 64 * 1024 * 1024)
          throw new Error("Workspace identity byte limit exceeded");
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const before = fstatSync(fd),
            content = createHash("sha256"),
            chunk = Buffer.alloc(Math.min(s.size + 1, 64 * 1024));
          let length = 0,
            count = 0;
          while (
            length <= s.size &&
            (count = readSync(fd, chunk, 0, Math.min(chunk.length, s.size + 1 - length), null)) > 0
          ) {
            content.update(chunk.subarray(0, count));
            length += count;
          }
          const after = fstatSync(fd);
          if (
            length !== s.size ||
            before.ino !== s.ino ||
            before.mtimeMs !== after.mtimeMs ||
            before.size !== after.size
          )
            throw new Error("Workspace changed during identity capture");
          digest.update(content.digest("hex"));
        } finally {
          closeSync(fd);
        }
      }
    }
  };
  digest.update(JSON.stringify({ root, cwd: actualCwd, ...(scope ? { scope } : {}) }));
  visit(root, "", 0);
  return digest.digest("hex");
}

function captureEvidence(run: VerificationRun, response: any): void {
  const d = response?.details;
  if (
    !d ||
    d.job_id !== run.jobId ||
    !["completed", "failed", "cancelled", "lost"].includes(d.status) ||
    (response?.isError && d.status !== "failed") ||
    d.streams?.available !== true ||
    typeof d.streams.stdout !== "string" ||
    typeof d.streams.stderr !== "string" ||
    (d.exit_code !== null && !Number.isSafeInteger(d.exit_code)) ||
    Buffer.byteLength(d.streams.stdout) > 50 * 1024 ||
    Buffer.byteLength(d.streams.stderr) > 50 * 1024
  )
    throw new Error("Literal terminal verification evidence unavailable/invalid. Retain job logs");
  run.stdout = d.streams.stdout;
  run.stderr = d.streams.stderr;
  run.truncated = !!(d.streams.stdout_truncated || d.streams.stderr_truncated);
  run.exitCode = d.exit_code;
  if (typeof d.signal === "string") run.signal = d.signal;
}

async function cleanupVerificationRun(
  record: VerificationRecord,
  index: number,
  jobs: VerificationJobs,
  persist: () => void,
): Promise<void> {
  const run = record.runs[index];
  const identity = record.identity;
  if (!advance(record, { type: "cleanup-plan", index }).includes("resolve")) return;
  if (!run.dispatchId || !jobs.resolve)
    throw new Error("Supervised dispatch resolution unavailable. Retain intent and job logs");
  // Even an unavailable/throwing start may have launched a durable process. Resolve
  // by trusted backend metadata, never by a persisted arbitrary job ID alone.
  const resolved = await jobs.resolve(run.dispatchId, run.gate.command, run.jobId);
  if (!advance(record, { type: "resolved", index, jobId: resolved }).includes("continue")) {
    persist();
    return;
  }
  const jobId = run.jobId!;
  let durable = true;
  try {
    persist();
  } catch {
    durable = false;
  }
  const status = await jobs.execute(run.dispatchId, { action: "status", job_id: jobId });
  const cleanup = advance(record, {
    type: "supervisor",
    index,
    cleanup: true,
    jobId: status?.details?.job_id,
    status: status?.details?.status,
  });
  if (cleanup.includes("cancel-job")) {
    const cancelled = await jobs.execute(run.dispatchId, { action: "cancel", job_id: jobId });
    if (cancelled?.isError) throw new Error("Verification cancellation refused");
  }
  const output = await jobs.execute(run.dispatchId, { action: "output", job_id: jobId });
  captureEvidence(run, output);
  if (!jobs.attest || !(await jobs.attest(run, identity)))
    throw new Error("Verification cleanup evidence attestation unavailable. Retain logs");
  advance(record, { type: "dispatch", index, observation: "evidence" });
  if (!durable) throw new Error("Evidence persistence failed. Terminal job retained for recovery");
  persist(); // Literal supervisor evidence is durable BEFORE any destructive removal.
  const reaped = await jobs.execute(run.dispatchId, { action: "reap", job_id: jobId });
  advance(record, { type: "dispatch", index, observation: "cleaned", refused: !!reaped?.isError });
  persist();
}

/** Supervised jobs only. Persist BEFORE dispatch and after every observed transition.
 * No automatic replay: restart is interrupted, with durable job IDs left for recovery/cleanup. */
export async function runVerification(
  record: VerificationRecord,
  gates: VerificationGate[],
  jobs: VerificationJobs | undefined,
  persist: () => void,
  signal?: AbortSignal,
): Promise<void> {
  advance(record, { type: "begin" });
  persist();
  for (const gate of gates) {
    const started = Date.now();
    advance(record, { type: "add-gate", gate, startedAt: new Date(started).toISOString() });
    const index = record.runs.length - 1;
    const run = record.runs[index];
    persist();
    const callId = `verify:${record.identity.workerEpoch}:${randomBytes(12).toString("hex")}`;
    advance(record, { type: "identify", index, dispatchId: callId });
    persist();
    const deadline = started + (gate.timeoutMs ?? 120_000);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), gate.timeoutMs ?? 120_000);
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;
    try {
      if (
        advance(record, {
          type: "gate-control",
          index,
          phase: "before-start",
          aborted: !!signal?.aborted,
        }).includes("stop")
      )
        break;
      if (!jobs) throw new Error("Supervised verification backend/permission unavailable");
      run.workspaceBefore = workspaceIdentity(record.identity.cwd);
      persist();
      if (
        advance(record, {
          type: "gate-control",
          index,
          phase: "before-start",
          timedOut: Date.now() >= deadline,
        }).includes("stop")
      )
        break;
      advance(record, { type: "dispatch", index, observation: "intent" });
      persist();
      const result = await jobs.start(callId, gate.command, combined);
      const details = result?.details;
      advance(record, {
        type: "dispatch",
        index,
        observation: "observed",
        jobId: details?.job_id,
        refused: !!result?.isError,
      });
      persist();
      let terminal: any;
      for (;;) {
        if (
          advance(record, {
            type: "gate-control",
            index,
            phase: "poll",
            aborted: !!signal?.aborted,
            timedOut: Date.now() >= deadline,
          }).includes("cancel-job")
        ) {
          await jobs.execute(callId, { action: "cancel", job_id: run.jobId });
          terminal = await jobs.execute(callId, { action: "output", job_id: run.jobId });
          break;
        }
        terminal = await jobs.execute(callId, { action: "status", job_id: run.jobId });
        if (
          advance(record, {
            type: "supervisor",
            index,
            isError: terminal?.isError,
            jobId: terminal?.details?.job_id,
            status: terminal?.details?.status,
          }).includes("terminal")
        )
          break;
        // Verification remains an internal synchronous workflow. The public
        // background-job API now yields instead of providing a blocking wait.
        await new Promise((resolve) =>
          setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now()))),
        );
      }
      const d = terminal?.details;
      captureEvidence(run, terminal);
      if (!jobs.attest || !(await jobs.attest(run, record.identity)))
        throw new Error("Live supervisor attestation unavailable or evidence mismatched");
      advance(record, { type: "dispatch", index, observation: "evidence" });
      if (run.truncated)
        run.error = "Literal verification streams were truncated. Verification cannot pass";
      advance(record, {
        type: "gate-control",
        index,
        phase: "terminal",
        aborted: !!signal?.aborted,
        timedOut: timeout.signal.aborted,
        terminalStatus: d.status,
      });
      const fingerprint = workspaceIdentity(record.identity.cwd);
      advance(record, { type: "gate-workspace", index, fingerprint });
    } catch (e) {
      advance(record, {
        type: "gate-control",
        index,
        phase: "error",
        aborted: !!signal?.aborted,
        timedOut: timeout.signal.aborted,
      });
      run.error = String(e).slice(0, 1024);
    } finally {
      clearTimeout(timer);
      run.finishedAt = new Date().toISOString();
      run.durationMs = Date.now() - started;
      // Evidence becomes durable before job logs may be removed. On storage failure
      // still cancel active execution, but retain terminal logs for manual recovery.
      let durable = true;
      try {
        persist();
      } catch {
        durable = false;
        advance(record, { type: "gate-control", index, phase: "persistence-error" });
      }
      if (jobs) {
        try {
          await cleanupVerificationRun(record, index, jobs, () => {
            if (!durable) throw new Error("Evidence persistence failed");
            persist();
          });
        } catch (e) {
          advance(record, { type: "gate-control", index, phase: "cleanup-error" });
          run.error =
            `Cleanup incomplete (${run.jobId ?? run.dispatchId}): ` + `${String(e).slice(0, 1024)}`;
          if (durable) persist();
        }
      }
      if (!durable)
        throw new Error(
          `Verification evidence persistence failed. ` +
            `Inspect retained job ${run.jobId ?? "(dispatch unconfirmed)"}`,
        );
    }
    if (advance(record, { type: "gate-control", index, phase: "next" }).includes("stop")) break;
  }
  const completed = step({ record }, { type: "complete", gates, aborted: !!signal?.aborted });
  if (!completed.accepted) throw new Error(completed.reason);
  Object.assign(record, completed.state.record);
  persist();
  if (completed.effects.includes("mint-receipt"))
    liveReceipts.set(record, hash(JSON.stringify(record)));
}
export async function recoverVerification(
  record: VerificationRecord,
  jobs: VerificationJobs | undefined,
  persist: () => void,
): Promise<void> {
  const recovery = step({ record }, { type: "recover", finishedAt: new Date().toISOString() });
  if (!recovery.accepted) throw new Error(recovery.reason);
  Object.assign(record, recovery.state.record);
  for (const effect of recovery.effects) if (effect === "persist") persist();
  if (!recovery.effects.includes("cleanup")) return;
  if (!jobs) return; // No backend authority: retain IDs/intents, never replay or accept.
  for (const [index, run] of record.runs.entries()) {
    if (!advance(record, { type: "recovery-plan", index }).includes("resolve")) continue;
    try {
      await cleanupVerificationRun(record, index, jobs, persist);
      advance(record, { type: "recovered", index, finishedAt: new Date().toISOString() });
      persist();
    } catch (e) {
      advance(record, { type: "gate-control", index, phase: "persistence-error" });
      run.error =
        `Cleanup incomplete (${run.jobId ?? run.dispatchId}): ` + `${String(e).slice(0, 1024)}`;
      persist();
    }
  }
}
export function verificationSummary(record: VerificationRecord) {
  return {
    ...record,
    runs: record.runs.map(({ stdout, stderr, structuredOutput, ...run }) => ({
      ...run,
      stdoutBytes: Buffer.byteLength(stdout),
      stderrBytes: Buffer.byteLength(stderr),
      structuredOutputAvailable: structuredOutput !== undefined,
    })),
  };
}
export function currentVerification(
  record: VerificationRecord | undefined,
  identity: VerificationIdentity,
  gates: VerificationGate[],
): VerificationRecord {
  const receipt = record && liveReceipts.get(record);
  const projection = step(
    { record: record ?? initialVerification(identity, gates) },
    {
      type: "project",
      identity,
      gates,
      contract: verificationContract(gates),
      receipt: !!record && receipt === hash(JSON.stringify(record)),
    },
  );
  if (!projection.accepted) throw new Error(projection.reason);
  let result = projection.state.record;
  if (projection.effects.includes("workspace")) {
    let fingerprint: string | undefined;
    try {
      fingerprint = workspaceIdentity(identity.cwd);
    } catch {
      /* Observation unavailable. */
    }
    const observed = step(
      { record: result },
      { type: "workspace", fingerprint, gateCount: gates.length },
    );
    if (!observed.accepted) throw new Error(observed.reason);
    result = observed.state.record;
  }
  if (receipt && receipt === hash(JSON.stringify(result))) liveReceipts.set(result, receipt);
  return result;
}
