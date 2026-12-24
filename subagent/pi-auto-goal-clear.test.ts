import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, link, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { generatedResourceReportFixture } from "../tests/pi-auto-goal/resource-report-fixture.mjs";
import {
  bindPiAutoResourceReport,
  CLEAR_PROOF_MISMATCH,
  piAutoResourceRecordInspectArgs,
  readPiAutoClearSnapshot,
  runPiAutoClearProof,
  unverifiedPiAutoResourceRows,
  verifyPiAutoClearProof,
  type PiAutoClearExpected,
} from "./pi-auto-goal-clear.ts";

// Unit protocol fixtures only; these objects are never runtime witnesses.
function fixture() {
  const boot = "12345678-1234-4234-9234-123456789abc";
  const identity = {
    sessionId: "parent",
    runtimeId: "runtime",
    taskId: "task",
    childId: "child",
    jobId: "job",
    attempt: 1,
    workerEpoch: "epoch",
  };
  const repositories = [
    {
      name: "repo",
      repository: "/repos/repo",
      assigned_branch: "main",
      baseline_commit: "a".repeat(40),
    },
  ];
  const manifest = { path: "/state/worker/pi-auto-goal-manifest.json", sha256: "a".repeat(64) };
  const launcher = { path: "/state/worker/manifest.json", sha256: "b".repeat(64) };
  const worker = { path: "/nix/store/pinned-worker/bin/pi-auto-worker", sha256: "c".repeat(64) };
  const roots = {
    pi_auto_state: "/state/auto",
    config: "/state/config.yaml",
    config_sha256: "d".repeat(64),
    agent_sessions: "/state/sessions",
    agent_workspaces: "/state/workspaces",
  };
  const document = {
    schema_version: 1,
    kind: "pi-auto-goal-resource-record",
    owner_uid: 2016,
    owner_boot_id: boot,
    entry_id: "goal",
    identity,
    manifest,
    launcher,
    session_id: `session-${boot}`,
    repos: ["/repos/repo"],
    origin_bindings: repositories,
    repository_bindings: repositories,
    roots,
    header_digest: "e".repeat(64),
    prior_record: null,
    sequence: 2,
    resources: [
      {
        sequence: 1,
        kind: "relay",
        key: "/state/relay.sock",
        resource: { socket_path: "/state/relay.sock", session_id: `session-${boot}` },
      },
      {
        sequence: 2,
        kind: "created",
        key: "relay//state/relay.sock",
        resource: { kind: "relay", key: "/state/relay.sock", exit_status: 0 },
      },
    ],
  };
  const record = {
    path: "/state/worker/pi-auto-goal-resources.json",
    sha256: "f".repeat(64),
    document,
  };
  const launchAbort = { path: "/state/worker/launch-abort", sha256: "1".repeat(64) };
  const expected: PiAutoClearExpected = {
    nonce: "2".repeat(32),
    entryId: "goal",
    identity,
    manifest,
    launcher,
    worker,
    record,
    launchAbort,
    uid: 2016,
    bootId: boot,
    stateDirectory: roots.pi_auto_state,
    repositories,
    origins: repositories,
  };
  const proof: any = {
    schema_version: 1,
    kind: "pi-auto-clear-absence",
    nonce: expected.nonce,
    entry_id: "goal",
    identity,
    manifest,
    launcher,
    worker: {
      retainedPath: worker.path,
      retainedSha256: worker.sha256,
      auditorPath: worker.path,
      auditorSha256: worker.sha256,
    },
    record: {
      path: record.path,
      sha256: record.sha256,
      header_digest: document.header_digest,
      sequence: document.sequence,
    },
    roots,
    repository_bindings: repositories,
    origin_bindings: repositories,
    launch_abort: launchAbort,
    scope: { owner_uid: 2016, checked_boot_id: boot },
    absence: {
      schema_version: 1,
      kind: "pi-auto-goal-resource-absence",
      record_sha256: record.sha256,
      header_digest: document.header_digest,
      entry_id: "goal",
      identity,
      session_id: document.session_id,
      owner_uid: 2016,
      checked_boot_id: boot,
      checks: [
        {
          sequence: 1,
          kind: "relay",
          key: "/state/relay.sock",
          absent: true,
          evidence: { path_absent: true, owner_stopped: true },
        },
        {
          sequence: 2,
          kind: "created",
          key: "relay//state/relay.sock",
          completion_verified: true,
          evidence: {
            reservation_sequence: 1,
            reservation_kind: "relay",
            reservation_key: "/state/relay.sock",
            exit_status: 0,
            metadata_retained: true,
          },
        },
      ],
    },
  };
  return { expected, proof };
}

function reportFixture() {
  return generatedResourceReportFixture();
}

test("Go inspect failure preserves every extractable snapshot row as unverified", () => {
  const rows = [
    { sequence: 1, kind: "helper", key: "lease-A", resource: { lease_id: "lease-B" } },
    { malformed: true, status: "gone" },
  ];
  assert.deepEqual(
    unverifiedPiAutoResourceRows(Buffer.from(JSON.stringify({ resources: rows }))),
    rows,
  );
  assert.deepEqual(unverifiedPiAutoResourceRows(Buffer.from("invalid JSON")), []);
});

test("diagnostic Go inspect uses the exact SID from its retained record header", () => {
  const sid = "session-12345678-1234-4234-9234-123456789abc";
  assert.deepEqual(piAutoResourceRecordInspectArgs("/state/manifest.json", sid), [
    "--goal-resource-record-inspect",
    "/state/manifest.json",
    sid,
  ]);
  assert.throws(() => piAutoResourceRecordInspectArgs("/state/manifest.json", ""));
});

test("pinned report binds every full inventory row to its private snapshot", () => {
  const { expected, value } = reportFixture();
  assert.deepEqual(bindPiAutoResourceReport(value, expected), value.entries);
  for (const change of [
    (report: any) => (report.entries[0].resource.lease_id = "lease-B"),
    (report: any) => (report.entries[0].key = "lease-B"),
    (report: any) => report.entries.pop(),
    (report: any) => report.entries.push({ ...report.entries[0], sequence: 2 }),
    (report: any) => (report.session_id = "session-87654321-1234-4234-9234-123456789abc"),
    ...["sessionId", "runtimeId", "taskId", "childId", "jobId", "attempt", "workerEpoch"].map(
      (field) => (report: any) => (report.identity[field] = field === "attempt" ? 99 : "other"),
    ),
  ]) {
    const altered = structuredClone(value);
    change(altered);
    assert.throws(() => bindPiAutoResourceReport(altered, expected));
  }
  const changedSnapshot = {
    ...expected,
    record: { ...expected.record, bytes: Buffer.from("{}") },
  };
  assert.throws(() => bindPiAutoResourceReport(value, changedSnapshot));
  assert.throws(() =>
    bindPiAutoResourceReport(value, {
      ...expected,
      sessionId: "session-87654321-1234-4234-9234-123456789abc",
    }),
  );
  assert.throws(() =>
    bindPiAutoResourceReport(value, {
      ...expected,
      inspected: { ...expected.inspected, sequence: 0 },
    }),
  );
  assert.throws(() =>
    bindPiAutoResourceReport(value, {
      ...expected,
      inspected: {
        ...expected.inspected,
        header_digest: expected.inspected.header_digest.replace(/^./, (c: string) =>
          c === "a" ? "b" : "a",
        ),
      },
    }),
  );
  for (const change of [
    (record: any) => (record.owner_uid = 99),
    ...["sessionId", "runtimeId", "taskId", "childId", "jobId", "attempt", "workerEpoch"].map(
      (field) => (record: any) => (record.identity[field] = field === "attempt" ? 99 : "other"),
    ),
    (record: any) => (record.session_id = "session-87654321-1234-4234-9234-123456789abc"),
    (record: any) => (record.manifest.path = "/wrong/manifest.json"),
    (record: any) => (record.launcher.path = "/wrong/launcher.json"),
  ]) {
    const alteredRecord = structuredClone(expected.inspected);
    change(alteredRecord);
    const bytes = Buffer.from(JSON.stringify(alteredRecord));
    assert.throws(() =>
      bindPiAutoResourceReport(value, {
        ...expected,
        inspected: alteredRecord,
        record: { bytes, sha256: createHash("sha256").update(bytes).digest("hex") },
      }),
    );
  }
});

test("clear-only proof binds nonce, helper, journal and full probes", () => {
  const { expected, proof } = fixture();
  verifyPiAutoClearProof(proof, expected);
  for (const hint of [null, true, {}, { host_dead: true }, { receipt_missing: true }])
    assert.throws(() => verifyPiAutoClearProof(hint, expected), { code: CLEAR_PROOF_MISMATCH });
});

test("clear-only consumer rejects stale or altered authority and resource scope", () => {
  const changes = [
    (p: any) => {
      p.nonce = "3".repeat(32);
    },
    (p: any) => {
      p.identity = { ...p.identity, attempt: 2 };
    },
    (p: any) => {
      p.manifest = { ...p.manifest, path: "/other/manifest.json" };
    },
    (p: any) => {
      p.launcher = { ...p.launcher, sha256: "3".repeat(64) };
    },
    (p: any) => {
      p.worker.auditorPath = "/nix/store/replacement/bin/pi-auto-worker";
    },
    (p: any) => {
      p.record.sha256 = "3".repeat(64);
    },
    (p: any) => {
      p.record.header_digest = "3".repeat(64);
    },
    (p: any) => {
      p.roots = { ...p.roots, pi_auto_state: "/other/state" };
    },
    (p: any) => {
      p.repository_bindings = [];
    },
    (p: any) => {
      p.launch_abort = { ...p.launch_abort, path: "/other/abort" };
    },
    (p: any) => {
      p.scope.checked_boot_id = "other-boot";
    },
    (p: any) => {
      p.absence.owner_uid = 0;
    },
    (p: any) => {
      p.absence.checks = [];
    },
    (p: any) => {
      p.absence.checks[0].absent = false;
    },
    (p: any) => {
      p.absence.checks[0].key = "/other/relay.sock";
    },
    (p: any) => {
      p.absence.checks[0].evidence = {};
    },
    (p: any) => {
      p.sealed = true;
    },
  ];
  for (const change of changes) {
    const { expected, proof } = fixture();
    const changed = structuredClone(proof);
    change(changed);
    assert.throws(() => verifyPiAutoClearProof(changed, expected), { code: CLEAR_PROOF_MISMATCH });
  }
});

test("clear-only consumer rejects absent or incomplete resource journals", () => {
  for (const document of [null, {}, { schema_version: 1, resources: [] }]) {
    const { expected, proof } = fixture();
    expected.record.document = document;
    assert.throws(() => verifyPiAutoClearProof(proof, expected), { code: CLEAR_PROOF_MISMATCH });
  }
  const { expected, proof } = fixture();
  (expected.record.document as any).resources[0].kind = "unknown";
  assert.throws(() => verifyPiAutoClearProof(proof, expected), { code: CLEAR_PROOF_MISMATCH });
});

test("completion metadata requires exact linkage and never replaces physical checks", () => {
  const changes = [
    (e: any, p: any) => {
      p.absence.checks[1].absent = true;
    },
    (e: any, p: any) => {
      delete p.absence.checks[1].completion_verified;
    },
    (e: any, p: any) => {
      p.absence.checks[1].completion_verified = false;
    },
    (e: any, p: any) => {
      p.absence.checks[1].evidence.metadata_retained = false;
    },
    (e: any, p: any) => {
      p.absence.checks[1].evidence.reservation_sequence = 2;
    },
    (e: any, p: any) => {
      p.absence.checks[1].evidence.reservation_key = "/other";
    },
    (e: any, p: any) => {
      p.absence.checks[1].evidence.exit_status = 7;
    },
    (e: any, p: any) => {
      e.record.document.resources[1].resource.exit_status = -1;
    },
    (e: any, p: any) => {
      e.record.document.resources[1].resource.exit_status = 256;
    },
    (e: any, p: any) => {
      e.record.document.resources[1].resource.exit_status = 1.5;
    },
    (e: any, p: any) => {
      e.record.document.resources[1].resource.kind = "created";
    },
    (e: any, p: any) => {
      e.record.document.resources[1].key = "other";
    },
    (e: any, p: any) => {
      e.record.document.resources.pop();
      e.record.document.sequence = p.record.sequence = 1;
      p.absence.checks.pop();
    },
    (e: any, p: any) => {
      e.record.document.resources[1].sequence = p.absence.checks[1].sequence = 3;
    },
    (e: any, p: any) => {
      e.record.document.resources.reverse();
      p.absence.checks.reverse();
      e.record.document.resources.forEach((row: any, index: number) => (row.sequence = index + 1));
      p.absence.checks.forEach((row: any, index: number) => (row.sequence = index + 1));
      p.absence.checks[0].evidence.reservation_sequence = 2;
    },
    (e: any, p: any) => {
      e.record.document.resources.push({ ...e.record.document.resources[1], sequence: 3 });
      p.absence.checks.push({ ...p.absence.checks[1], sequence: 3 });
      e.record.document.sequence = p.record.sequence = 3;
    },
    (e: any, p: any) => {
      e.record.document.resources.shift();
      p.absence.checks.shift();
      e.record.document.resources[0].sequence = p.absence.checks[0].sequence = 1;
      e.record.document.sequence = p.record.sequence = 1;
    },
    (e: any, p: any) => {
      delete p.absence.checks[0].absent;
      p.absence.checks[0].completion_verified = true;
    },
    (e: any, p: any) => {
      e.record.document.resources[1].resource.exit_status = 7;
      p.absence.checks[1].evidence.exit_status = 7;
      p.absence.checks[0].absent = false;
    },
  ];
  for (const change of changes) {
    const { expected, proof } = fixture();
    verifyPiAutoClearProof(proof, expected);
    change(expected, proof);
    assert.throws(() => verifyPiAutoClearProof(proof, expected));
  }
});

test("clear snapshot is read-only and rejects unsafe aliases or mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-clear-snapshot-"));
  const file = join(root, "record.json");
  try {
    await writeFile(file, "original bytes\n", { mode: 0o600 });
    assert.equal(readPiAutoClearSnapshot(file).bytes.toString(), "original bytes\n");
    await chmod(file, 0o644);
    assert.throws(() => readPiAutoClearSnapshot(file));
    await chmod(file, 0o600);
    await symlink(file, join(root, "symlink"));
    assert.throws(() => readPiAutoClearSnapshot(join(root, "symlink")));
    await link(file, join(root, "hardlink"));
    assert.throws(() => readPiAutoClearSnapshot(file));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed clear proof reports the helper's reason, not its command line", async () => {
  const dir = await mkdtemp(join(tmpdir(), "clear-proof-"));
  try {
    const helper = process.execPath; // A store binary that rejects the proof flag on stderr.
    if (!helper.startsWith("/nix/store/")) return;
    const manifest = join(dir, "manifest.json");
    const nonce = "a".repeat(32);
    await assert.rejects(
      runPiAutoClearProof(helper, manifest, dir, nonce),
      (error: Error) =>
        error.message.includes("--goal-clear-proof") &&
        !error.message.includes(manifest) &&
        !error.message.includes(nonce) &&
        !error.message.includes("\n"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
