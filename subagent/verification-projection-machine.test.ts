import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { step, type Event, type State } from "./verification-projection-machine.ts";

const gates = [{ command: "true" }];
const manifest = {
  ownerSessionId: "owner",
  groupId: "group",
  taskId: "task",
  childId: "child",
  attempt: 1,
  runtimeId: "runtime",
  workerEpoch: "epoch",
  sessionFile: "/session",
  controlSocket: "/socket",
  controlToken: "token",
};
const run = (status = "passed", workspaceAfter = "fingerprint") => ({ status, workspaceAfter });
const passed = (extra: Partial<State> = {}): State => ({
  configured: true,
  verification: {
    status: "passed",
    contract: "contract",
    identity: {
      ownerSessionId: manifest.ownerSessionId,
      taskId: manifest.taskId,
      childId: manifest.childId,
      attempt: manifest.attempt,
      runtimeId: manifest.runtimeId,
      workerEpoch: manifest.workerEpoch,
    },
    runs: [run()],
  },
  acceptedDelivery: true,
  ...extra,
});
const identityEvent = (overrides: Partial<Extract<Event, { type: "identity" }>> = {}) => ({
  type: "identity" as const,
  manifest,
  owner: "owner",
  group: "group",
  task: "task",
  child: "child",
  attempt: 1,
  contract: "contract",
  gates,
  workerCwd: "/worker",
  expectedCwd: "/worker",
  digest: "digest",
  snapshot: { accepted_delivery: true, active: false, phase: "settled" },
  ...overrides,
});
function accepted(state: State, event: Event) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before, `${event.type} mutated its input`);
  assert.equal(result.accepted, true, result.reason);
  return result;
}
function rejected(state: State, event: Event) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.strictEqual(result.state, state);
  assert.deepEqual(state, before);
  assert.deepEqual(result.effects, []);
  return result;
}
function identified(state = passed(), event = identityEvent()) {
  return accepted(state, event).state;
}

test("manifest serializes precisely the complete ordered identity fields", () => {
  const actual = accepted({ configured: false }, { type: "manifest", manifest }).value;
  assert.deepEqual(JSON.parse(actual), [
    "owner",
    "group",
    "task",
    "child",
    1,
    "runtime",
    "epoch",
    "/session",
    "/socket",
    "token",
  ]);
});

test("unconfigured invalidation is inert and observations default from configuration", () => {
  const state: State = { configured: false, turn: 8 };
  assert.deepEqual(
    accepted(state, { type: "invalidate", status: "stale", reason: "x", digest: "d" }).state,
    state,
  );
  const result = accepted(state, { type: "observe", snapshot: { accepted_delivery: true } });
  assert.deepEqual(result.state.verification, { status: "not-configured" });
  assert.equal(result.state.acceptedDelivery, true);
  assert.deepEqual(result.effects, []);
  assert.deepEqual(accepted(state, { type: "retained" }).value, { status: "not-configured" });
});

test("observation turn guards, passed observations, and non-passed invalidation", () => {
  const state = passed({ turn: 2 });
  rejected(state, { type: "observe", observationTurn: 1, snapshot: {} });
  assert.deepEqual(
    accepted(state, {
      type: "observe",
      observationTurn: 2,
      snapshot: { verification: { status: "passed" }, accepted_delivery: true },
    }).effects,
    ["identity"],
  );
  const other = accepted(state, {
    type: "observe",
    snapshot: { verification: { status: "failed" }, accepted_delivery: true },
  });
  assert.equal(other.state.verification.status, "failed");
  assert.equal(other.state.acceptedDelivery, false);
  const absent = accepted(state, { type: "observe", snapshot: {} });
  assert.equal(absent.state.verification.status, "unavailable");
  assert.equal(absent.state.turn, 3);
  for (const status of ["unavailable", "interrupted", "stale"]) {
    for (const reason of [undefined, "explicit reason"]) {
      const observed = accepted(state, {
        type: "observe",
        snapshot: {
          verification: { status, ...(reason ? { reason } : {}) },
          accepted_delivery: true,
        },
      });
      assert.equal(observed.state.verification.status, status);
      assert.equal(typeof observed.state.verification.reason, "string");
      assert.ok(observed.state.verification.reason);
      assert.equal(observed.state.turn, 3);
      assert.equal(observed.state.acceptedDelivery, false);
    }
  }
  assert.deepEqual(
    accepted(
      { configured: false, turn: 7 },
      {
        type: "observe",
        observationTurn: 6,
        snapshot: { verification: { status: "passed" }, accepted_delivery: true },
      },
    ).state.verification,
    { status: "passed" },
  );
});

test("identity binds every explicit and verification identity field and physical cwd", () => {
  const fields: Array<[keyof typeof manifest, string, string]> = [
    ["ownerSessionId", "owner", "other-owner"],
    ["groupId", "group", "other-group"],
    ["taskId", "task", "other-task"],
    ["childId", "child", "other-child"],
  ];
  for (const [field, eventField, value] of fields) {
    const event: any = { ...identityEvent(), [eventField]: value };
    const result = accepted(passed(), event);
    assert.equal(result.state.verification.status, "unavailable", field);
  }
  for (const [field, value] of Object.entries({
    attempt: 2,
    runtimeId: "other-runtime",
    workerEpoch: "other-epoch",
    taskId: "other-task",
    childId: "other-child",
    ownerSessionId: "other-owner",
  })) {
    const state = passed();
    state.verification.identity[field] = value;
    assert.equal(accepted(state, identityEvent()).state.verification.status, "unavailable", field);
  }
  for (const event of [
    identityEvent({ attempt: 2 }),
    identityEvent({ contract: "different" }),
    identityEvent({ workerCwd: undefined }),
    identityEvent({ expectedCwd: undefined }),
    identityEvent({ workerCwd: "/harness" }),
  ])
    assert.equal(accepted(passed(), event).state.verification.status, "unavailable");
  rejected({ configured: false }, identityEvent());
  rejected(passed({ verification: { status: "failed" } }), identityEvent());
  const noIdentity = passed();
  delete noIdentity.verification.identity;
  assert.equal(accepted(noIdentity, identityEvent()).state.verification.status, "unavailable");
  const defaultAttempt = identityEvent();
  delete defaultAttempt.attempt;
  assert.ok(identified(passed(), defaultAttempt).observation);
  const successful = identified();
  assert.deepEqual(successful.observation, {
    digest: "digest",
    manifest: JSON.stringify([
      "owner",
      "group",
      "task",
      "child",
      1,
      "runtime",
      "epoch",
      "/session",
      "/socket",
      "token",
    ]),
    contract: JSON.stringify(gates),
    accepted: true,
  });
  for (const snapshot of [
    { accepted_delivery: true, active: true, phase: "settled" },
    { accepted_delivery: true, active: false, phase: "running" },
    { accepted_delivery: false, active: false, phase: "settled" },
  ])
    assert.equal(identified(passed(), identityEvent({ snapshot })).observation.accepted, false);
});

test("current requires exact manifest, gate contract and digest, then requests workspace", () => {
  const state = identified();
  assert.deepEqual(
    accepted(state, { type: "current", manifest, gates, digest: "digest" }).effects,
    ["workspace"],
  );
  const broken: Event[] = [
    { type: "current", gates, digest: "digest" },
    {
      type: "current",
      manifest: { ...manifest, controlToken: "changed" },
      gates,
      digest: "digest",
    },
    { type: "current", manifest, gates: [{ command: "other" }], digest: "digest" },
    { type: "current", manifest, gates, digest: "other" },
  ];
  for (const event of broken) {
    const result = accepted(state, event);
    assert.equal(result.state.verification.status, "interrupted");
    assert.equal(result.state.acceptedDelivery, false);
  }
  for (const key of Object.keys(manifest) as Array<keyof typeof manifest>) {
    const changed = { ...manifest, [key]: key === "attempt" ? 2 : `different-${key}` };
    assert.equal(
      accepted(state, { type: "current", manifest: changed, gates, digest: "digest" }).state
        .verification.status,
      "interrupted",
      key,
    );
  }
  assert.equal(
    accepted({ configured: false }, { type: "current", gates, digest: "d" }).effects.length,
    0,
  );
  assert.equal(
    accepted(passed({ verification: { status: "failed" } }), {
      type: "current",
      gates,
      digest: "d",
    }).state.acceptedDelivery,
    false,
  );
  const noObservation = accepted(passed(), { type: "current", manifest, gates, digest: "digest" });
  assert.equal(noObservation.state.verification.status, "interrupted");
});

test("workspace checks current evidence and all run/workspace predicates", () => {
  const state = identified();
  const good = accepted(state, {
    type: "workspace",
    fingerprint: "fingerprint",
    gateCount: 1,
    childState: "completed",
    digest: "digest",
  });
  assert.equal(good.state.acceptedDelivery, true);
  for (const altered of [
    { fingerprint: undefined, gateCount: 1 },
    { fingerprint: "other", gateCount: 1 },
    { fingerprint: "fingerprint", gateCount: 2 },
  ])
    assert.ok(
      ["unavailable", "stale"].includes(
        accepted(state, {
          type: "workspace",
          ...altered,
          childState: "completed",
          digest: "digest",
        }).state.verification.status,
      ),
    );
  const failedRun = passed();
  failedRun.verification.runs[0].status = "failed";
  assert.equal(
    accepted(identified(failedRun), {
      type: "workspace",
      fingerprint: "fingerprint",
      gateCount: 1,
      childState: "completed",
      digest: "digest",
    }).state.verification.status,
    "stale",
  );
  rejected(
    { configured: false },
    { type: "workspace", gateCount: 0, childState: "completed", digest: "d" },
  );
  rejected(passed(), {
    type: "workspace",
    fingerprint: "fingerprint",
    gateCount: 1,
    childState: "completed",
    digest: "digest",
  });
  const noRuns = passed();
  noRuns.verification.runs = undefined;
  assert.equal(
    accepted(identified(noRuns), {
      type: "workspace",
      fingerprint: "fingerprint",
      gateCount: 0,
      childState: "completed",
      digest: "digest",
    }).state.verification.status,
    "stale",
  );
  const unaccepted = identified(
    passed(),
    identityEvent({
      snapshot: {
        accepted_delivery: false,
        active: false,
        phase: "settled",
      },
    }),
  );
  assert.equal(
    accepted(unaccepted, {
      type: "workspace",
      fingerprint: "fingerprint",
      gateCount: 1,
      childState: "completed",
      digest: "digest",
    }).state.acceptedDelivery,
    false,
  );
  rejected(
    passed({
      verification: { status: "failed" },
      observation: {
        digest: "d",
        manifest: "m",
        contract: "c",
        accepted: true,
      },
    }),
    {
      type: "workspace",
      fingerprint: "fingerprint",
      gateCount: 1,
      childState: "completed",
      digest: "digest",
    },
  );
  assert.equal(
    accepted(state, {
      type: "workspace",
      fingerprint: "fingerprint",
      gateCount: 1,
      childState: "running",
      digest: "digest",
    }).state.acceptedDelivery,
    false,
  );
});

test("invalidation records live or retained provenance and preserves historical runs", () => {
  for (const status of ["unavailable", "interrupted", "stale"] as const) {
    for (const live of [true, false]) {
      const state = identified(
        passed({
          verification: {
            ...passed().verification,
            runs: [{ status: "passed" }, { status: "checking", historical_status: "older" }],
          },
        }),
      );
      const result = accepted(state, {
        type: "invalidate",
        status,
        reason: "because",
        digest: live ? "digest" : "elsewhere",
      }).state;
      assert.deepEqual(result.historicalVerification, {
        historical: true,
        provenance: live ? "live-worker-observation" : "retained-unverified",
        recorded_status: "passed",
        ...(live ? { last_observed_status: "passed" } : {}),
        evidence: state.verification,
      });
      assert.equal(result.turn, 1);
      assert.equal(result.observation, undefined);
      assert.equal(result.acceptedDelivery, false);
      assert.equal(result.verification.status, status);
      assert.equal(result.verification.reason, "because");
      assert.deepEqual(
        result.verification.runs.map((r: any) => [r.status, r.historical_status]),
        [
          [status, "passed"],
          [status, "older"],
        ],
      );
    }
  }
  const nonPassed = passed({
    verification: { status: "failed", runs: [{ status: "failed" }] },
    turn: 4,
  });
  const invalidated = accepted(nonPassed, {
    type: "invalidate",
    status: "stale",
    reason: "r",
    digest: "d",
  }).state;
  assert.equal(invalidated.historicalVerification, undefined);
  assert.equal(invalidated.turn, 5);
  for (const previous of [undefined, { status: "failed" }, { status: "checking", runs: [] }]) {
    const result = accepted(
      { configured: true, verification: previous },
      {
        type: "invalidate",
        status: "interrupted",
        reason: "r",
        digest: "d",
      },
    ).state;
    assert.equal(result.historicalVerification, undefined);
    assert.equal(result.verification.status, "interrupted");
    assert.deepEqual(result.verification.runs, previous?.runs);
  }
  const snapshot = identified();
  const originalEvidence = structuredClone(snapshot.verification);
  const invalidatedSnapshot = accepted(snapshot, {
    type: "invalidate",
    status: "stale",
    reason: "r",
    digest: "elsewhere",
  }).state;
  invalidatedSnapshot.verification.runs[0].status = "mutated";
  invalidatedSnapshot.historicalVerification.evidence.runs[0].status = "also-mutated";
  assert.deepEqual(snapshot.verification, originalEvidence);
  const unconfigured = accepted(
    { configured: false, turn: 2 },
    { type: "invalidate", status: "stale", reason: "r", digest: "d" },
  ).state;
  assert.equal(unconfigured.turn, 2);
});

test("retained lookups and terminal results cover availability and status combinations", () => {
  const state = passed();
  assert.deepEqual(accepted(state, { type: "retained" }).effects, ["read-retained"]);
  assert.equal(
    accepted({ configured: false }, { type: "retained" }).value.status,
    "not-configured",
  );
  assert.equal(
    accepted(state, { type: "retained-result", available: true, verification: "saved" }).value,
    "saved",
  );
  assert.deepEqual(
    accepted(state, { type: "retained-result", available: false, verification: "saved" }).value,
    { status: "unavailable" },
  );
  for (const configured of [false, true])
    for (const outcome of [undefined, "delivered", "failed"]) {
      for (const status of [
        undefined,
        "not-configured",
        "interrupted",
        "checking",
        "passed",
        "failed",
        "unavailable",
        "cancelled",
        "timed-out",
        "stale",
      ]) {
        const current = { configured, verification: status ? { status } : undefined };
        const result = accepted(current, {
          type: "terminal",
          outcome,
          childState: "completed",
          run: "run",
        }).value;
        const delivered = outcome === "delivered";
        const failed = configured && delivered && !["passed", "checking"].includes(status ?? "");
        assert.deepEqual(result, {
          delivered,
          failed,
          unfinished: configured && !delivered,
          notificationState: failed ? "failed" : "completed",
          token: configured ? `run:verification:${status ?? "unavailable"}` : "run",
        });
      }
    }
});

test("separate linked harness and worker worktrees use resolved physical worker cwd facts", () => {
  const root = mkdtempSync(join(tmpdir(), "verification-projection-linked-"));
  const original = process.cwd();
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
  try {
    git("init", "-q");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-qm",
      "initial",
    );
    const harness = join(root, "harness"),
      worker = join(root, "worker");
    git("worktree", "add", "-qb", "harness", harness);
    git("worktree", "add", "-qb", "worker", worker);
    process.chdir(harness);
    writeFileSync(join(harness, "harness-only"), "not worker evidence");
    const workerCwd = realpathSync(worker);
    const event = identityEvent({ workerCwd, expectedCwd: realpathSync(worker) });
    const state = identified(passed(), event);
    assert.deepEqual(
      accepted(state, { type: "current", manifest, gates, digest: "digest" }).effects,
      ["workspace"],
    );
    assert.equal(
      accepted(state, {
        type: "workspace",
        fingerprint: "fingerprint",
        gateCount: 1,
        childState: "completed",
        digest: "digest",
      }).state.acceptedDelivery,
      true,
    );
    assert.notEqual(realpathSync(process.cwd()), workerCwd);
  } finally {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  }
});
