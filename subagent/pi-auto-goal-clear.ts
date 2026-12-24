import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GoalWorkerIdentity } from "./goal-rpc.ts";
import type { PiAutoRepositoryBinding } from "./pi-auto-goal-receipt.ts";
import type { GoalOriginBinding } from "../workflows/delegated-goals.ts";

export type PiAutoClearExpected = {
  nonce: string;
  entryId: string;
  identity: GoalWorkerIdentity;
  manifest: { path: string; sha256: string };
  launcher: { path: string; sha256: string };
  worker: { path: string; sha256: string };
  record: { path: string; sha256: string; document: unknown };
  launchAbort: { path: string; sha256: string };
  uid: number;
  bootId: string;
  stateDirectory: string;
  priorRecordPath?: string;
  priorManifestPath?: string;
  repositories: PiAutoRepositoryBinding[];
  origins: GoalOriginBinding[];
};
const exec = promisify(execFile);

/** Bind the pinned Go report to the exact retained snapshot and launch scope. */
export function bindPiAutoResourceReport(
  value: any,
  expected: {
    record: { path: string; bytes: Buffer; sha256: string };
    worker: { path: string; sha256: string };
    bootId: string;
    inspected: unknown;
    sessionId: string;
    manifest: { path: string; bytes: Buffer; sha256: string; document: unknown };
    launcher: { path: string; bytes: Buffer; sha256: string; document: unknown };
    entryId: string;
    identity: GoalWorkerIdentity;
    uid: number;
  },
): any[] {
  const failReport = (): never => {
    throw new Error("Pinned Pi Auto resource report does not match the retained snapshot");
  };
  let record: any;
  try {
    record = JSON.parse(expected.record.bytes.toString("utf8"));
    if (!isDeepStrictEqual(record, expected.inspected)) failReport();
    if (
      !isDeepStrictEqual(
        JSON.parse(expected.manifest.bytes.toString("utf8")),
        expected.manifest.document,
      ) ||
      !isDeepStrictEqual(
        JSON.parse(expected.launcher.bytes.toString("utf8")),
        expected.launcher.document,
      )
    )
      failReport();
  } catch {
    return failReport();
  }
  if (
    !object(record) ||
    record.schema_version !== 1 ||
    record.kind !== "pi-auto-goal-resource-record" ||
    record.entry_id !== expected.entryId ||
    record.owner_uid !== expected.uid ||
    !isDeepStrictEqual(record.identity, expected.identity) ||
    !sha(record.header_digest) ||
    !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.session_id ?? "") ||
    record.session_id !== expected.sessionId ||
    !closed(record.manifest, ["path", "sha256"]) ||
    record.manifest.path !== expected.manifest.path ||
    record.manifest.sha256 !== expected.manifest.sha256 ||
    !closed(record.launcher, ["path", "sha256"]) ||
    record.launcher.path !== expected.launcher.path ||
    record.launcher.sha256 !== expected.launcher.sha256 ||
    !Number.isSafeInteger(record.sequence) ||
    record.sequence < 0 ||
    !Array.isArray(record.resources) ||
    record.resources.length !== record.sequence ||
    !object(record.roots) ||
    !Array.isArray(record.origin_bindings) ||
    !Array.isArray(record.repository_bindings) ||
    !canonicalPath(expected.record.path) ||
    !canonicalPath(expected.worker.path) ||
    !expected.worker.path.startsWith("/nix/store/") ||
    !sha(expected.worker.sha256) ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(expected.bootId) ||
    !closed(value, [
      "schema_version",
      "kind",
      "entry_id",
      "identity",
      "manifest",
      "launcher",
      "worker",
      "record",
      "roots",
      "repository_bindings",
      "origin_bindings",
      "scope",
      "entries",
    ]) ||
    value.schema_version !== 1 ||
    value.kind !== "pi-auto-goal-resource-report" ||
    value.entry_id !== expected.entryId ||
    !isDeepStrictEqual(value.identity, expected.identity) ||
    !isDeepStrictEqual(value.manifest, record.manifest) ||
    !isDeepStrictEqual(value.launcher, record.launcher) ||
    !closed(value.record, ["path", "sha256", "header_digest", "sequence"]) ||
    value.record.path !== expected.record.path ||
    value.record.sha256 !== expected.record.sha256 ||
    value.record.header_digest !== record.header_digest ||
    value.record.sequence !== record.sequence ||
    !closed(value.worker, ["retainedPath", "retainedSha256", "auditorPath", "auditorSha256"]) ||
    value.worker.retainedPath !== expected.worker.path ||
    value.worker.auditorPath !== expected.worker.path ||
    value.worker.retainedSha256 !== expected.worker.sha256 ||
    value.worker.auditorSha256 !== expected.worker.sha256 ||
    !isDeepStrictEqual(value.roots, record.roots) ||
    !isDeepStrictEqual(value.repository_bindings, record.repository_bindings) ||
    !isDeepStrictEqual(value.origin_bindings, record.origin_bindings) ||
    !closed(value.scope, ["owner_uid", "checked_boot_id"]) ||
    value.scope.owner_uid !== expected.uid ||
    value.scope.checked_boot_id !== expected.bootId ||
    !Array.isArray(value.entries) ||
    value.entries.length !== record.resources.length
  )
    return failReport();
  for (let index = 0; index < value.entries.length; index++) {
    const report = value.entries[index];
    const journal = record.resources[index];
    if (
      !closed(report, ["sequence", "kind", "key", "resource", "status", "detail", "evidence"]) ||
      typeof report.detail !== "string" ||
      !report.detail ||
      (report.evidence !== null && !object(report.evidence)) ||
      report.sequence !== index + 1 ||
      report.sequence !== journal?.sequence ||
      report.kind !== journal?.kind ||
      report.key !== journal?.key ||
      !isDeepStrictEqual(report.resource, journal?.resource)
    )
      return failReport();
  }
  return value.entries;
}

/** Retained exact helper only; this output has no normal stop/lifecycle authority. */
export async function runPiAutoClearProof(
  executable: string,
  manifestPath: string,
  stateDirectory: string,
  nonce: string,
): Promise<unknown> {
  if (
    !canonicalPath(executable) ||
    !executable.startsWith("/nix/store/") ||
    !canonicalPath(manifestPath) ||
    !canonicalPath(stateDirectory) ||
    !/^[a-f0-9]{32}$/.test(nonce)
  )
    fail();
  let stdout: string;
  try {
    ({ stdout } = await exec(executable, ["--goal-clear-proof", manifestPath, nonce], {
      env: { ...process.env, PI_AUTO_STATE_DIR: stateDirectory },
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    }));
  } catch (error) {
    // Name the helper's own reason, not the command line Node puts in the error.
    const stderr = String((error as { stderr?: unknown }).stderr ?? "");
    const reason = stderr
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .at(-1);
    throw new Error(`Pi couldn't prove the Goal's VM resources are gone: ${reason || "no reason"}`);
  }
  return JSON.parse(stdout);
}
export function unverifiedPiAutoResourceRows(bytes: Buffer): unknown[] {
  try {
    const raw: unknown = JSON.parse(bytes.toString("utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const resources = (raw as Record<string, unknown>).resources;
      if (Array.isArray(resources)) return resources;
    }
  } catch {
    // Invalid snapshots have no safely extractable resource rows.
  }
  return [];
}

export function piAutoResourceRecordInspectArgs(manifestPath: string, sessionId: string): string[] {
  if (
    !canonicalPath(manifestPath) ||
    !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionId)
  )
    fail();
  return ["--goal-resource-record-inspect", manifestPath, sessionId];
}

/** Read-only Go record inspection. This is diagnostic only and never authorizes Resume. */
export async function runPiAutoResourceRecordInspect(
  executable: string,
  manifestPath: string,
  sessionId: string,
  stateDirectory: string,
): Promise<unknown> {
  if (
    !canonicalPath(executable) ||
    !executable.startsWith("/nix/store/") ||
    !canonicalPath(stateDirectory)
  )
    fail();
  const { stdout } = await exec(
    executable,
    piAutoResourceRecordInspectArgs(manifestPath, sessionId),
    {
      env: { ...process.env, PI_AUTO_STATE_DIR: stateDirectory },
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    },
  );
  return JSON.parse(stdout);
}

/** Diagnostics only: live/unknown entries here are never accepted as an absence proof. */
export async function runPiAutoResourceReport(
  executable: string,
  manifestPath: string,
  stateDirectory: string,
): Promise<unknown> {
  if (
    !canonicalPath(executable) ||
    !executable.startsWith("/nix/store/") ||
    !canonicalPath(manifestPath) ||
    !canonicalPath(stateDirectory)
  )
    fail();
  const { stdout } = await exec(executable, ["--goal-resource-report", manifestPath], {
    env: { ...process.env, PI_AUTO_STATE_DIR: stateDirectory },
    timeout: 30_000,
    maxBuffer: 8 * 1024 * 1024,
    encoding: "utf8",
  });
  return JSON.parse(stdout);
}
const object = (v: unknown): v is Record<string, any> =>
  !!v && typeof v === "object" && !Array.isArray(v);
function closed(v: unknown, keys: string[]): v is Record<string, any> {
  return (
    object(v) && Object.keys(v).length === keys.length && keys.every((key) => Object.hasOwn(v, key))
  );
}
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown) =>
  typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const kinds = new Set([
  "helper",
  "relay",
  "session",
  "volume",
  "cid",
  "vm_launch",
  "vm_identity",
  "vm_boot",
  "worktree",
  "egress_socket",
  "created",
]);
const allocatorKinds = new Set(
  [...kinds].filter((kind) => !["created", "vm_identity", "vm_boot"].includes(kind)),
);
export const CLEAR_PROOF_MISMATCH = "pi_auto_clear_proof_mismatch";
function fail(): never {
  throw Object.assign(
    new Error("The Pi Auto cleanup report does not match this Goal's resource record"),
    { code: CLEAR_PROOF_MISMATCH },
  );
}
const canonicalPath = (value: unknown): value is string =>
  typeof value === "string" &&
  isAbsolute(value) &&
  resolve(value) === value &&
  !/[\0\r\n]/.test(value);

/** Read existing private bytes once, binding the path and descriptor without migration. */
export function readPiAutoClearSnapshot(path: string): { bytes: Buffer; sha256: string } {
  if (
    !canonicalPath(path) ||
    typeof process.getuid !== "function" ||
    realpathSync(dirname(path)) !== dirname(path)
  )
    fail();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.uid !== BigInt(process.getuid()) ||
      (before.mode & 0o777n) !== 0o600n ||
      before.nlink !== 1n
    )
      fail();
    const bytes = readFileSync(fd);
    const after = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeNs !== after.mtimeNs ||
      before.ctimeNs !== after.ctimeNs ||
      after.uid !== before.uid ||
      after.mode !== before.mode ||
      after.nlink !== before.nlink ||
      named.isSymbolicLink() ||
      !named.isFile() ||
      named.uid !== before.uid ||
      named.mode !== before.mode ||
      named.nlink !== before.nlink ||
      named.dev !== before.dev ||
      named.ino !== before.ino
    )
      fail();
    return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  } finally {
    closeSync(fd);
  }
}
/** Only called with fresh stdout from the exact pinned host helper, never model input.
 * This does not establish stop, no-effect, Resume, publication or completion authority.
 */
export function verifyPiAutoClearProof(value: unknown, expected: PiAutoClearExpected): void {
  if (
    !Number.isSafeInteger(expected.uid) ||
    expected.uid < 0 ||
    !uuid(expected.bootId) ||
    !canonicalPath(expected.stateDirectory) ||
    ![
      expected.manifest,
      expected.launcher,
      expected.worker,
      expected.record,
      expected.launchAbort,
    ].every((item) => canonicalPath(item.path) && sha(item.sha256))
  )
    fail();
  const r = expected.record.document;
  if (
    !closed(r, [
      "schema_version",
      "kind",
      "owner_uid",
      "owner_boot_id",
      "entry_id",
      "identity",
      "manifest",
      "launcher",
      "session_id",
      "repos",
      "origin_bindings",
      "repository_bindings",
      "roots",
      "header_digest",
      "prior_record",
      "sequence",
      "resources",
    ]) ||
    r.schema_version !== 1 ||
    r.kind !== "pi-auto-goal-resource-record" ||
    r.owner_uid !== expected.uid ||
    !uuid(r.owner_boot_id) ||
    r.owner_boot_id !== expected.bootId ||
    r.entry_id !== expected.entryId ||
    !isDeepStrictEqual(r.identity, expected.identity) ||
    !sha(r.header_digest) ||
    !/^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.session_id) ||
    !isDeepStrictEqual(r.manifest, expected.manifest) ||
    !isDeepStrictEqual(r.launcher, expected.launcher) ||
    !isDeepStrictEqual(r.repository_bindings, expected.repositories) ||
    !isDeepStrictEqual(r.origin_bindings, expected.origins) ||
    !isDeepStrictEqual(
      r.repos,
      expected.repositories.map((repo) => repo.repository),
    ) ||
    !Number.isSafeInteger(r.sequence) ||
    r.sequence < 0 ||
    !Array.isArray(r.resources) ||
    r.resources.length !== r.sequence ||
    !closed(r.roots, [
      "pi_auto_state",
      "config",
      "config_sha256",
      "agent_sessions",
      "agent_workspaces",
    ]) ||
    !sha(r.roots.config_sha256) ||
    r.roots.pi_auto_state !== expected.stateDirectory ||
    ![
      r.roots.pi_auto_state,
      r.roots.config,
      r.roots.agent_sessions,
      r.roots.agent_workspaces,
    ].every(canonicalPath)
  )
    fail();
  if (r.prior_record === null) {
    if (expected.priorRecordPath || expected.priorManifestPath) fail();
  } else {
    const prior = r.prior_record;
    if (
      !closed(prior, ["path", "sha256", "header_digest", "identity", "manifest"]) ||
      prior.path !== expected.priorRecordPath ||
      !canonicalPath(prior.path) ||
      !sha(prior.sha256) ||
      !sha(prior.header_digest) ||
      !closed(prior.manifest, ["path", "sha256"]) ||
      prior.manifest.path !== expected.priorManifestPath ||
      !sha(prior.manifest.sha256) ||
      !object(prior.identity) ||
      prior.identity.sessionId !== expected.identity.sessionId ||
      prior.identity.taskId !== expected.identity.taskId ||
      !Number.isSafeInteger(prior.identity.attempt) ||
      prior.identity.attempt >= expected.identity.attempt
    )
      fail();
  }
  if (
    !closed(value, [
      "schema_version",
      "kind",
      "nonce",
      "entry_id",
      "identity",
      "manifest",
      "launcher",
      "worker",
      "record",
      "roots",
      "repository_bindings",
      "origin_bindings",
      "launch_abort",
      "scope",
      "absence",
    ]) ||
    value.schema_version !== 1 ||
    value.kind !== "pi-auto-clear-absence" ||
    !/^[a-f0-9]{32}$/.test(expected.nonce) ||
    value.nonce !== expected.nonce ||
    value.entry_id !== expected.entryId ||
    !isDeepStrictEqual(value.identity, expected.identity) ||
    !isDeepStrictEqual(value.manifest, expected.manifest) ||
    !isDeepStrictEqual(value.launcher, expected.launcher) ||
    !isDeepStrictEqual(value.worker, {
      retainedPath: expected.worker.path,
      retainedSha256: expected.worker.sha256,
      auditorPath: expected.worker.path,
      auditorSha256: expected.worker.sha256,
    }) ||
    !isDeepStrictEqual(value.record, {
      path: expected.record.path,
      sha256: expected.record.sha256,
      header_digest: r.header_digest,
      sequence: r.sequence,
    }) ||
    !isDeepStrictEqual(value.roots, r.roots) ||
    !isDeepStrictEqual(value.repository_bindings, expected.repositories) ||
    !isDeepStrictEqual(value.origin_bindings, expected.origins) ||
    !isDeepStrictEqual(value.launch_abort, expected.launchAbort) ||
    !isDeepStrictEqual(value.scope, { owner_uid: expected.uid, checked_boot_id: expected.bootId })
  )
    fail();
  const a = value.absence;
  if (
    !closed(a, [
      "schema_version",
      "kind",
      "record_sha256",
      "header_digest",
      "entry_id",
      "identity",
      "session_id",
      "owner_uid",
      "checked_boot_id",
      "checks",
    ]) ||
    a.schema_version !== 1 ||
    a.kind !== "pi-auto-goal-resource-absence" ||
    a.record_sha256 !== expected.record.sha256 ||
    a.header_digest !== r.header_digest ||
    a.entry_id !== expected.entryId ||
    !isDeepStrictEqual(a.identity, expected.identity) ||
    a.session_id !== r.session_id ||
    a.owner_uid !== expected.uid ||
    a.checked_boot_id !== expected.bootId ||
    !Array.isArray(a.checks) ||
    a.checks.length !== r.resources.length
  )
    fail();
  const seen = new Set<string>();
  const reservations = new Map<string, { sequence: number; kind: string; key: string }>();
  const completed = new Set<string>();
  for (const [index, resource] of r.resources.entries()) {
    const check = a.checks[index];
    if (
      !closed(resource, ["sequence", "kind", "key", "resource"]) ||
      resource.sequence !== index + 1 ||
      !kinds.has(resource.kind) ||
      typeof resource.key !== "string" ||
      !resource.key ||
      /[\0\r\n]/.test(resource.key) ||
      !object(resource.resource) ||
      !Object.keys(resource.resource).length ||
      seen.has(`${resource.kind}\0${resource.key}`) ||
      !object(check) ||
      check.sequence !== resource.sequence ||
      check.kind !== resource.kind ||
      check.key !== resource.key
    )
      fail();
    seen.add(`${resource.kind}\0${resource.key}`);
    if (resource.kind === "created") {
      const completion = resource.resource;
      if (
        !closed(completion, ["kind", "key", "exit_status"]) ||
        !allocatorKinds.has(completion.kind) ||
        typeof completion.key !== "string" ||
        !completion.key ||
        !Number.isSafeInteger(completion.exit_status) ||
        completion.exit_status < 0 ||
        completion.exit_status > 255 ||
        resource.key !== `${completion.kind}/${completion.key}`
      )
        fail();
      const key = `${completion.kind}\0${completion.key}`;
      const reservation = reservations.get(key);
      if (
        !reservation ||
        completed.has(key) ||
        !closed(check, ["sequence", "kind", "key", "completion_verified", "evidence"]) ||
        check.completion_verified !== true ||
        !isDeepStrictEqual(check.evidence, {
          reservation_sequence: reservation.sequence,
          reservation_kind: reservation.kind,
          reservation_key: reservation.key,
          exit_status: completion.exit_status,
          metadata_retained: true,
        })
      )
        fail();
      completed.add(key);
    } else {
      if (
        !closed(check, ["sequence", "kind", "key", "absent", "evidence"]) ||
        check.absent !== true ||
        !object(check.evidence) ||
        !Object.keys(check.evidence).length
      )
        fail();
      reservations.set(`${resource.kind}\0${resource.key}`, {
        sequence: resource.sequence,
        kind: resource.kind,
        key: resource.key,
      });
    }
  }
  for (const [key, reservation] of reservations) {
    if (allocatorKinds.has(reservation.kind) && !completed.has(key)) fail();
  }
}
