import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event } from "./verification-machine.ts";
import type { VerificationStatus } from "./acceptance.ts";
import { initialVerification, runVerification, currentVerification } from "./acceptance.ts";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const gate = { command: "true" };
const identity = {
  ownerSessionId: "owner",
  taskId: "task",
  childId: "child",
  attempt: 1,
  workerEpoch: "epoch",
  runtimeId: "runtime",
  cwd: "/worker-linked-worktree",
};
const fingerprint = "a".repeat(64);
const jobId = `job-${"a".repeat(24)}`;
function fixture(status: VerificationStatus = "checking"): State {
  return {
    generation: 4,
    record: {
      version: 1,
      identity,
      contract: "contract",
      status,
      runs: [
        {
          gate,
          status,
          startedAt: "start",
          exitCode: 0,
          stdout: "",
          stderr: "",
          truncated: false,
          workspaceBefore: fingerprint,
          workspaceAfter: fingerprint,
          dispatchId: "dispatch",
          jobId,
          dispatchState: "not-dispatched",
        },
      ],
    },
  };
}
function apply(state: State, event: Event) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error(result.reason);
  return result;
}
function rejected(state: State, event: Event) {
  const result = step(state, event);
  assert.equal(result.accepted, false);
  assert.equal(result.state, state);
  assert.deepEqual(result.effects, []);
}

test("worker evidence stays in its linked worktree when the harness runs in another", async () => {
  const root = mkdtempSync(join(tmpdir(), "verification-linked-"));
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
    const workerIdentity = { ...identity, cwd: worker };
    const record = initialVerification(workerIdentity, [gate]);
    const response = {
      details: {
        job_id: jobId,
        status: "completed",
        exit_code: 0,
        streams: { available: true, stdout: "", stderr: "" },
      },
    };
    await runVerification(
      record,
      [gate],
      {
        start: async () => response,
        execute: async () => response,
        resolve: async () => jobId,
        attest: async () => true,
      },
      () => {},
    );
    assert.equal(currentVerification(record, workerIdentity, [gate]).status, "passed");
    writeFileSync(join(harness, "input"), "only the harness changed");
    assert.equal(currentVerification(record, workerIdentity, [gate]).status, "passed");
    assert.equal(
      currentVerification(record, { ...workerIdentity, cwd: harness }, [gate]).status,
      "interrupted",
    );
    writeFileSync(join(worker, "input"), "worker changed");
    assert.equal(currentVerification(record, workerIdentity, [gate]).status, "stale");
  } finally {
    process.chdir(original);
    rmSync(root, { recursive: true, force: true });
  }
});

test("dispatch records intent, observation, evidence and cleanup in order", () => {
  let state = fixture();
  for (const observation of [
    "intent",
    "observed",
    "cleanup-pending",
    "evidence",
    "cleaned",
  ] as const)
    state = apply(state, { type: "dispatch", index: 0, observation, jobId }).state;
  assert.equal(state.record.runs[0].dispatchState, "cleaned");
  assert.equal(state.record.runs[0].evidenceCaptured, true);
  assert.deepEqual(apply(state, { type: "cleanup-plan", index: 0 }).effects, []);
  assert.equal(
    apply(fixture(), { type: "dispatch", index: 0, observation: "absent" }).state.record.runs[0]
      .dispatchState,
    "not-dispatched",
  );
  state.record.runs[0].dispatchState = "intent";
  assert.deepEqual(apply(state, { type: "cleanup-plan", index: 0 }).effects, ["resolve"]);
  assert.equal(
    apply(state, { type: "dispatch", index: 0, observation: "absent" }).state.record.runs[0]
      .dispatchState,
    "cleaned",
  );
  rejected(fixture(), { type: "dispatch", index: 0, observation: "observed", jobId });
  rejected(fixture(), { type: "dispatch", index: 0, observation: "cleaned" });
  state.record.runs[0].dispatchState = "cleanup-pending";
  state.record.runs[0].evidenceCaptured = false;
  rejected(state, { type: "dispatch", index: 0, observation: "cleaned" });
  state.record.runs[0].dispatchState = "intent";
  rejected(state, { type: "dispatch", index: 0, observation: "intent" });
  rejected(state, { type: "dispatch", index: 0, observation: "observed", jobId: "foreign" });
  rejected(state, { type: "dispatch", index: 0, observation: "cleanup-pending", jobId: "foreign" });
});

test("every gate event rejects an unknown index", () => {
  const events: Event[] = [
    { type: "identify", index: 2, dispatchId: "d" },
    { type: "gate-control", index: 2, phase: "next" },
    { type: "gate-workspace", index: 2, fingerprint },
    { type: "cleanup-plan", index: 2 },
    { type: "supervisor", index: 2 },
    { type: "recovered", index: 2, finishedAt: "end" },
    { type: "dispatch", index: 2, observation: "evidence" },
  ];
  for (const event of events) rejected(fixture(), event);
});

test("gate status priority preserves cancellation and timeout through cleanup", () => {
  for (const phase of ["before-start", "poll", "terminal", "error"] as const) {
    assert.equal(
      apply(fixture(), { type: "gate-control", index: 0, phase, aborted: true, timedOut: true })
        .state.record.runs[0].status,
      "cancelled",
    );
    assert.equal(
      apply(fixture(), { type: "gate-control", index: 0, phase, timedOut: true }).state.record
        .runs[0].status,
      "timed-out",
    );
  }
  for (const status of ["cancelled", "timed-out", "passed", "failed"] as const) {
    const result = apply(fixture(status), {
      type: "gate-control",
      index: 0,
      phase: "cleanup-error",
    });
    assert.equal(
      result.state.record.runs[0].status,
      ["cancelled", "timed-out"].includes(status) ? status : "unavailable",
    );
  }
  assert.equal(
    apply(fixture(), { type: "gate-control", index: 0, phase: "error" }).state.record.runs[0]
      .status,
    "unavailable",
  );
  assert.equal(
    apply(fixture(), { type: "gate-control", index: 0, phase: "persistence-error" }).state.record
      .runs[0].status,
    "unavailable",
  );
  assert.deepEqual(
    apply(fixture(), { type: "gate-control", index: 0, phase: "before-start" }).effects,
    ["continue"],
  );
  assert.deepEqual(apply(fixture(), { type: "gate-control", index: 0, phase: "poll" }).effects, []);
  for (const terminalStatus of ["completed", "failed", "cancelled", "lost"]) {
    assert.equal(
      apply(fixture(), { type: "gate-control", index: 0, phase: "terminal", terminalStatus }).state
        .record.runs[0].status,
      terminalStatus === "completed" ? "passed" : "failed",
    );
  }
  assert.deepEqual(
    apply(fixture("passed"), { type: "gate-control", index: 0, phase: "next" }).effects,
    ["continue"],
  );
  assert.deepEqual(
    apply(fixture("failed"), { type: "gate-control", index: 0, phase: "next" }).effects,
    ["stop"],
  );
  assert.equal(
    apply(fixture("passed"), { type: "gate-workspace", index: 0, fingerprint: "b" }).state.record
      .runs[0].status,
    "stale",
  );
});

test("resolution distinguishes absent, unknown and observed jobs", () => {
  const state = fixture();
  const absent = apply(state, { type: "resolved", index: 0, jobId: null });
  assert.equal(absent.state.record.runs[0].dispatchState, "not-dispatched");
  assert.equal(absent.state.record.runs[0].status, "unavailable");
  assert.deepEqual(absent.effects, ["persist"]);
  state.record.runs[0].status = "timed-out";
  state.record.runs[0].evidenceCaptured = true;
  const evidenceAbsent = apply(state, { type: "resolved", index: 0, jobId: null });
  assert.equal(evidenceAbsent.state.record.runs[0].dispatchState, "cleaned");
  assert.equal(evidenceAbsent.state.record.runs[0].status, "timed-out");
  const observed = apply(state, { type: "resolved", index: 0, jobId });
  assert.equal(observed.state.record.runs[0].dispatchState, "cleanup-pending");
  assert.deepEqual(observed.effects, ["continue", "persist"]);
  rejected(state, { type: "resolved", index: 0, jobId: undefined });
  rejected(state, { type: "resolved", index: 0, jobId: "untrusted" });
  rejected(state, { type: "resolved", index: 3, jobId });
  rejected(state, { type: "dispatch", index: 0, observation: "observed", refused: true });
  rejected(state, { type: "dispatch", index: 0, observation: "cleaned", refused: true });
  assert.deepEqual(apply(state, { type: "recovery-plan", index: 0 }).effects, []);
  state.record.runs[0].dispatchState = "intent";
  assert.deepEqual(apply(state, { type: "recovery-plan", index: 0 }).effects, ["resolve"]);
  rejected(state, { type: "recovery-plan", index: 3 });
});

test("initialization and waiter policies are explicit transitions", () => {
  for (const gates of [[], [gate]]) {
    const result = apply(fixture("passed"), {
      type: "initialize",
      identity,
      contract: "contract",
      gates,
    });
    assert.equal(result.state.record.status, gates.length ? "interrupted" : "not-configured");
    assert.deepEqual(result.state.record.runs, []);
  }
  for (const owned of [false, true])
    for (const signal of [false, true]) {
      assert.deepEqual(
        apply(fixture(), { type: "flight", action: "waiter", owned, signal }).effects,
        [owned ? "abort" : "cancel-wait", owned || !signal ? "wait-flight" : "race-flight"],
      );
    }
  assert.deepEqual(apply(fixture(), { type: "flight", action: "settle", active: true }).effects, [
    "join-flight",
  ]);
  assert.deepEqual(
    apply(fixture(), { type: "flight", action: "settle", active: false }).effects,
    [],
  );
  assert.deepEqual(apply(fixture("passed"), { type: "flight", action: "reap-current" }).effects, [
    "passed",
  ]);
  assert.deepEqual(apply(fixture("stale"), { type: "flight", action: "reap-current" }).effects, []);
});

test("projection rejects malformed gate evidence and requires the complete contract", () => {
  const projection = {
    type: "project" as const,
    identity,
    gates: [gate],
    contract: "contract",
    receipt: true,
  };
  const corruptions = [
    (s: State) => {
      s.record.version = 2 as any;
    },
    (s: State) => {
      s.record.runs.push({ ...s.record.runs[0] });
    },
    (s: State) => {
      s.record.runs[0].gate = { command: "other" };
    },
    (s: State) => {
      s.record.runs[0].stderr = 2 as any;
    },
    (s: State) => {
      s.record.runs[0].stderr = "x".repeat(50 * 1024 + 1);
    },
    (s: State) => {
      s.record.runs[0].truncated = 2 as any;
    },
    (s: State) => {
      s.record.runs[0].exitCode = 0.5;
    },
  ];
  for (const corrupt of corruptions) {
    const state = fixture("passed");
    corrupt(state);
    assert.deepEqual(apply(state, projection).state.record.runs, []);
  }
  assert.equal(apply(fixture("checking"), projection).state.record.status, "interrupted");
  const truncated = fixture("passed");
  truncated.record.runs[0].truncated = true;
  assert.equal(apply(truncated, projection).state.record.status, "failed");
  const wrongWorkspace = fixture("passed");
  wrongWorkspace.record.runs[0].workspaceAfter = "invalid";
  assert.equal(apply(wrongWorkspace, projection).state.record.status, "failed");
  assert.equal(
    apply(fixture("passed"), { type: "workspace", fingerprint, gateCount: 2 }).state.record.status,
    "stale",
  );
  const typed = fixture();
  typed.record.runs[0].gate = { ...gate, output: "json", verdict: { path: ["ok"], equals: true } };
  typed.record.runs[0].stdout = '{"ok":false}';
  assert.equal(
    apply(typed, { type: "gate-control", index: 0, phase: "terminal", terminalStatus: "completed" })
      .state.record.runs[0].status,
    "failed",
  );
});

test("supervisor observations keep unknown distinct from running and terminal", () => {
  for (const status of ["completed", "failed", "cancelled", "lost"])
    assert.deepEqual(apply(fixture(), { type: "supervisor", index: 0, status, jobId }).effects, [
      "terminal",
    ]);
  for (const status of ["running", "starting"]) {
    assert.deepEqual(apply(fixture(), { type: "supervisor", index: 0, status, jobId }).effects, []);
    assert.deepEqual(
      apply(fixture(), { type: "supervisor", index: 0, status, jobId, cleanup: true }).effects,
      ["cancel-job"],
    );
  }
  rejected(fixture(), { type: "supervisor", index: 0, status: "unknown", jobId });
  rejected(fixture(), { type: "supervisor", index: 0, status: "running", jobId, isError: true });
  rejected(fixture(), { type: "supervisor", index: 0, status: "completed", cleanup: true });
});

test("receipt is offered only after all gate cleanup and never after an abort", () => {
  const state = fixture("passed");
  assert.deepEqual(apply(state, { type: "complete", gates: [gate], aborted: false }).effects, [
    "persist",
  ]);
  state.record.runs[0].evidenceCaptured = true;
  state.record.runs[0].dispatchState = "cleanup-pending";
  assert.deepEqual(apply(state, { type: "complete", gates: [gate], aborted: false }).effects, [
    "persist",
  ]);
  state.record.runs[0].dispatchState = "cleaned";
  assert.deepEqual(apply(state, { type: "complete", gates: [gate], aborted: false }).effects, [
    "persist",
    "mint-receipt",
  ]);
  assert.equal(
    apply(state, { type: "complete", gates: [gate], aborted: true }).state.record.status,
    "cancelled",
  );
  state.record.runs.push({ ...state.record.runs[0], workspaceAfter: "b" });
  assert.equal(
    apply(state, { type: "complete", gates: [gate, gate], aborted: false }).state.record.status,
    "stale",
  );
  assert.equal(
    apply(fixture("failed"), { type: "complete", gates: [gate], aborted: false }).state.record
      .status,
    "failed",
  );
  assert.equal(
    apply(fixture(), { type: "complete", gates: [], aborted: false }).state.record.status,
    "not-configured",
  );
});

test("recovery interrupts checking gates even without a dispatched job and never mints", () => {
  const state = fixture();
  const recovered = apply(state, { type: "recover", finishedAt: "end" });
  assert.equal(recovered.state.record.status, "interrupted");
  assert.equal(recovered.state.record.runs[0].status, "interrupted");
  assert.equal(recovered.state.record.runs[0].finishedAt, "end");
  assert.deepEqual(recovered.effects, ["persist"]);
  state.record.status = "passed";
  state.record.runs[0].dispatchState = "intent";
  assert.deepEqual(apply(state, { type: "recover", finishedAt: "end" }).effects, [
    "persist",
    "persist",
    "cleanup",
  ]);
  assert.equal(
    apply(state, { type: "recovered", index: 0, finishedAt: "end" }).state.record.runs[0].status,
    "interrupted",
  );
});

const project = {
  type: "project",
  identity,
  gates: [gate],
  contract: "contract",
  receipt: true,
} as const;
test("projection binds process receipt, exact identities, contracts and workspace facts", () => {
  const state = fixture("passed");
  assert.deepEqual(apply(state, { ...project, gates: [gate] }).effects, ["workspace"]);
  assert.equal(
    apply(state, { ...project, gates: [gate], receipt: false }).state.record.status,
    "interrupted",
  );
  assert.equal(
    apply(state, { type: "workspace", fingerprint, gateCount: 1 }).state.record.status,
    "passed",
  );
  for (const observation of [undefined, "changed"]) {
    assert.equal(
      apply(state, { type: "workspace", fingerprint: observation, gateCount: 1 }).state.record
        .status,
      observation === undefined ? "unavailable" : "stale",
    );
  }
  rejected(fixture(), { type: "workspace", fingerprint, gateCount: 1 });
  for (const key of Object.keys(identity)) {
    const changed = { ...identity, [key]: key === "attempt" ? 2 : `different-${key}` };
    assert.deepEqual(
      apply(state, { ...project, gates: [gate], identity: changed }).state.record.runs,
      [],
    );
  }
  // Harness cwd is deliberately absent. A linked worker checkout is an exact supplied identity.
  assert.deepEqual(
    apply(state, { ...project, gates: [gate], contract: "other" }).state.record.runs,
    [],
  );
  assert.equal(apply(state, { ...project, gates: [] }).state.record.status, "not-configured");
  state.record.runs[0].exitCode = 1;
  assert.equal(apply(state, { ...project, gates: [gate] }).state.record.status, "failed");
  state.record.runs[0].stdout = "x".repeat(50 * 1024 + 1);
  assert.deepEqual(apply(state, { ...project, gates: [gate] }).state.record.runs, []);
});

test("begin, gate creation and identification are pure", () => {
  const begun = apply(fixture("passed"), { type: "begin" }).state;
  assert.deepEqual(begun.record.runs, []);
  assert.equal(begun.record.status, "checking");
  const added = apply(begun, { type: "add-gate", gate, startedAt: "start" }).state;
  const identified = apply(added, { type: "identify", index: 0, dispatchId: "d" }).state;
  assert.equal(identified.record.runs[0].dispatchState, "not-dispatched");
});

test("flight admission, generation guards and new turns keep authority local", () => {
  const state = fixture("passed");
  const flight = (
    action: Extract<Event, { type: "flight" }>["action"],
    facts: Partial<Extract<Event, { type: "flight" }>> = {},
  ) => apply(state, { type: "flight", action, ...facts });
  rejected(state, { type: "flight", action: "ensure", configured: false });
  assert.deepEqual(flight("ensure", { configured: true }).effects, ["start-flight"]);
  assert.deepEqual(flight("ensure", { configured: true, active: true }).effects, ["join-flight"]);
  assert.deepEqual(flight("start", { configured: false }).effects, []);
  assert.deepEqual(flight("start", { configured: true, active: true }).effects, ["join-flight"]);
  rejected(state, { type: "flight", action: "start", configured: true });
  const started = flight("start", { configured: true, identity, contract: "contract" });
  assert.equal(started.state.generation, 5);
  assert.equal(started.state.record.status, "checking");
  assert.deepEqual(
    flight("cancel", { expectedGeneration: 3, active: true, controller: true }).effects,
    [],
  );
  assert.deepEqual(
    flight("cancel", { expectedGeneration: 4, active: true, controller: true }).effects,
    ["abort"],
  );
  assert.deepEqual(flight("guard", { expectedGeneration: 4 }).effects, ["run"]);
  assert.deepEqual(flight("guard", { expectedGeneration: 3 }).effects, []);
  assert.deepEqual(flight("publish", { expectedGeneration: 4 }).effects, ["publish"]);
  assert.deepEqual(flight("publish", { expectedGeneration: 3 }).effects, []);
  assert.deepEqual(flight("clear", { sameFlight: true }).effects, ["clear-flight"]);
  assert.deepEqual(flight("clear", { sameFlight: false }).effects, []);
  assert.deepEqual(flight("snapshot", { active: true }).effects, ["use-live"]);
  assert.deepEqual(flight("snapshot", { active: false }).effects, []);
  assert.deepEqual(flight("owned", { priorGeneration: 3 }).effects, ["owned"]);
  assert.deepEqual(flight("owned", { priorGeneration: 4 }).effects, []);
  assert.deepEqual(flight("passed").effects, ["passed"]);
  assert.deepEqual(flight("loaded").effects, ["inactive"]);
  assert.deepEqual(flight("settled-generation", { expectedGeneration: 4 }).effects, ["continue"]);
  assert.deepEqual(flight("settled-generation", { expectedGeneration: 3 }).effects, []);
  assert.equal(flight("failure", { aborted: true }).state.record.status, "cancelled");
  assert.equal(flight("failure").state.record.status, "unavailable");
  const turn = flight("new-turn", { configured: true, identity, contract: "contract" });
  assert.equal(turn.state.generation, 5);
  assert.deepEqual(turn.state.record.runs, []);
  rejected(state, { type: "flight", action: "new-turn", configured: true });
  state.record.runs[0].dispatchState = "intent";
  assert.deepEqual(flight("open").effects, ["open-dispatch"]);
  assert.equal(flight("new-turn", { configured: true }).state.record.status, "interrupted");
  rejected(state, { type: "flight", action: "ensure", configured: true });
});

test("flight guard only downgrades its own checking record", () => {
  for (const aborted of [false, true])
    for (const closing of [false, true]) {
      const state = fixture();
      const result = apply(state, {
        type: "flight",
        action: "guard",
        expectedGeneration: 3,
        sameRecord: true,
        aborted,
        closing,
      });
      assert.equal(result.state.record.status, aborted || closing ? "cancelled" : "unavailable");
      assert.deepEqual(result.effects, ["persist"]);
    }
});

test("acceptance requires every settled and live verification predicate", () => {
  const event: Extract<Event, { type: "flight" }> = {
    type: "flight",
    action: "accept",
    configured: true,
    settled: true,
    busy: false,
    queued: false,
    idleDecisions: 0,
    activeJobs: 0,
    waitingReport: false,
    waitingJobs: false,
    successfulSettlement: true,
    delivered: true,
  };
  assert.deepEqual(apply(fixture("passed"), event).effects, ["accept"]);
  for (const [key, value] of Object.entries({
    settled: false,
    busy: true,
    queued: true,
    idleDecisions: 1,
    activeJobs: 1,
    waitingReport: true,
    waitingJobs: true,
    successfulSettlement: false,
    delivered: false,
  }))
    assert.deepEqual(apply(fixture("passed"), { ...event, [key]: value }).effects, []);
  for (const status of [
    "interrupted",
    "checking",
    "stale",
    "failed",
    "unavailable",
    "cancelled",
    "timed-out",
    "not-configured",
  ] as const)
    assert.deepEqual(apply(fixture(status), event).effects, []);
  assert.deepEqual(apply(fixture("not-configured"), { ...event, configured: false }).effects, [
    "accept",
  ]);
});
