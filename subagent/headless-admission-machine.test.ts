import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { physicalPath } from "./physical-path.ts";
import { step as childStep } from "./headless-child-machine.ts";
import { initial, step, type Event } from "./headless-admission-machine.ts";
const identity = { ownerSessionId: "owner", taskId: "task", childId: "child", attempt: 1 };
const state = initial();
const accepted = (event: Event) => {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  return result;
};
const decision = (event: Event) => step(state, event).decision;
const candidateEvent = (
  overrides: Partial<Extract<Event, { type: "worktree-candidate" }>> = {},
) => ({
  type: "worktree-candidate" as const,
  candidate: identity,
  supervisors: [],
  status: "running",
  workerAlive: true,
  reaped: false,
  active: true,
  legacyFlatDead: false,
  runtime: "not-checked" as const,
  pending: false,
  targetWithinPending: false,
  hasActivityIdentity: true,
  activityIdentityChanged: false,
  targetWithinActivity: true,
  physicalIdentityValid: true,
  observationUnavailable: false,
  ...overrides,
});
test("launch and provisioning admission accept only current ready authority", () => {
  for (const type of ["authorize-launch", "authorize-provisioning"] as const) {
    const event = { type, ownerMatches: true, closed: false, reapReserved: false, ready: true };
    assert.equal(accepted(event).decision, "authorized");
    assert.equal(decision({ ...event, ownerMatches: false }), "reject-owner");
    assert.equal(decision({ ...event, ownerMatches: false, closed: true }), "reject-owner");
    assert.equal(decision({ ...event, closed: true }), "reject-closed");
    assert.equal(decision({ ...event, reapReserved: true }), "reject-reap-reserved");
    assert.equal(decision({ ...event, ready: false }), "reject-not-ready");
  }
});
test("guidance yields only during an active observation with pending guidance", () => {
  const base = {
    type: "guidance-yield" as const,
    observing: true,
    activeChild: true,
    pendingGuidance: true,
  };
  assert.equal(accepted(base).decision, "yield-guidance");
  for (const patch of [{ observing: false }, { activeChild: false }, { pendingGuidance: false }])
    assert.equal(decision({ ...base, ...patch }), "continue");
});
test("worktree candidates preserve supervisor, reaped and legacy runtime guards", () => {
  assert.equal(decision(candidateEvent({ supervisors: [{ ...identity }] })), "skip-supervisor");
  assert.equal(
    decision(candidateEvent({ supervisors: [{ ...identity, attempt: 2 }] })),
    "block-activity",
  );
  assert.equal(
    decision(candidateEvent({ status: "reaped", workerAlive: false, active: false, reaped: true })),
    "skip-reaped",
  );
  const legacy = { legacyFlatDead: true, active: false, workerAlive: false } as const;
  assert.equal(decision(candidateEvent({ ...legacy, runtime: "dead" })), "skip-legacy-dead");
  assert.equal(decision(candidateEvent({ ...legacy, runtime: "alive" })), "block-activity");
  assert.equal(decision(candidateEvent({ ...legacy, runtime: "unknown" })), "block-activity");
  assert.equal(
    decision(
      candidateEvent({
        ...legacy,
        runtime: "unknown",
        hasActivityIdentity: false,
      }),
    ),
    "reject-activity-identity",
  );
  assert.equal(
    decision(
      candidateEvent({
        ...legacy,
        runtime: "unknown",
        targetWithinActivity: false,
      }),
    ),
    "continue",
  );
});
test("pending, physical identity, observation and settled activity branches are explicit", () => {
  assert.equal(
    decision(candidateEvent({ pending: true, targetWithinPending: true })),
    "block-activity",
  );
  assert.equal(decision(candidateEvent({ pending: true, targetWithinPending: false })), "continue");
  assert.equal(
    decision(candidateEvent({ hasActivityIdentity: false })),
    "reject-activity-identity",
  );
  assert.equal(
    decision(candidateEvent({ activityIdentityChanged: true })),
    "reject-activity-identity",
  );
  assert.equal(decision(candidateEvent({ targetWithinActivity: false })), "continue");
  assert.equal(
    decision(candidateEvent({ physicalIdentityValid: false })),
    "reject-activity-identity",
  );
  assert.equal(decision(candidateEvent({ observationUnavailable: true })), "reject-observation");
  assert.equal(
    decision(candidateEvent({ active: false, status: "completed", workerAlive: false })),
    "block-activity",
  );
  assert.equal(
    decision(
      candidateEvent({
        active: false,
        status: "reaped",
        workerAlive: false,
        reaped: true,
      }),
    ),
    "skip-reaped",
  );
});
test("retained targets keep only verified owners and newest attempt", () => {
  const base = {
    type: "retained-target" as const,
    ownerVerified: true,
    candidate: identity,
    candidateReaped: true,
    candidateActive: false,
  };
  assert.equal(accepted(base).decision, "retain-reaped");
  assert.equal(decision({ ...base, candidateReaped: false }), "retain-active");
  assert.equal(decision({ ...base, ownerVerified: false }), "ignore-candidate");
  assert.equal(decision({ ...base, priorAttempt: 1 }), "ignore-candidate");
  assert.equal(decision({ ...base, priorAttempt: 2 }), "ignore-candidate");
  assert.equal(decision({ ...base, priorAttempt: 0 }), "retain-reaped");
  assert.equal(decision({ ...base, candidateActive: true }), "retain-active");
});
test("predecessor wait preserves shutdown and late-abort ordering", () => {
  const wait = { type: "predecessor-wait" as const, observing: false, closed: false };
  assert.equal(accepted(wait).decision, "allow-predecessor-wait");
  assert.equal(decision({ ...wait, closed: true }), "reject-owner-shutdown");
  assert.equal(
    accepted({ type: "predecessor-wait", observing: true, closed: true }).decision,
    "allow-predecessor-wait",
  );
  const settled = { type: "predecessor-wait-settled" as const, observing: false, aborted: false };
  assert.equal(accepted(settled).decision, "allow-predecessor-wait");
  assert.equal(decision({ ...settled, aborted: true }), "reject-cancelled");
  assert.equal(
    accepted({ ...settled, observing: true, aborted: true }).decision,
    "allow-predecessor-wait",
  );
});
test("worktree reap authorization distinguishes owner reservations and reap identity", () => {
  const base = {
    type: "worktree-reap-authorization" as const,
    absolutePath: true,
    ownerMatches: true,
    reapReserved: true,
    justReaped: false,
  };
  assert.equal(accepted(base).decision, "allow-worktree-reap");
  assert.equal(decision({ ...base, absolutePath: false }), "reject-worktree-reap");
  assert.equal(decision({ ...base, ownerMatches: false }), "reject-worktree-reap");
  assert.equal(decision({ ...base, reapReserved: false }), "reject-worktree-reap");
  assert.equal(
    accepted({ ...base, ownerMatches: false, reapReserved: false, justReaped: true }).decision,
    "allow-worktree-reap",
  );
});
test("launch recovery and child mutations preserve terminal results", () => {
  const recovery = {
    type: "launch-recovery" as const,
    signalAborted: false,
    ownerClosed: false,
    childHasTerminalReport: false,
  };
  assert.equal(accepted(recovery).decision, "startup-error");
  assert.equal(decision({ ...recovery, signalAborted: true }), "rethrow-launch-error");
  assert.equal(decision({ ...recovery, ownerClosed: true }), "rethrow-launch-error");
  assert.equal(decision({ ...recovery, childHasTerminalReport: true }), "continue");
  const initialChild = {
    status: "running" as const,
    started: true,
    launching: true,
    reaped: false,
    workerAlive: true,
  };
  assert.equal(childStep(initialChild, { type: "successor-cancelled" }).state.status, "cancelled");
  assert.equal(childStep(initialChild, { type: "launch-settled" }).state.launching, false);
  assert.equal(
    childStep(initialChild, {
      type: "startup-failure",
      error: "startup failed",
      hasCommittedTerminalReport: true,
    }).decision,
    "preserve-settlement",
  );
  const failed = childStep(initialChild, {
    type: "startup-failure",
    error: "startup failed",
    hasCommittedTerminalReport: false,
  });
  assert.equal(failed.state.status, "failed");
  assert.equal(failed.state.error, "startup failed");
});
test("handover wait is admitted only for a predecessor that is closing", () => {
  assert.equal(
    accepted({ type: "owner-handover", previousOwnerClosing: true }).decision,
    "wait-predecessor",
  );
  assert.equal(
    decision({ type: "owner-handover", previousOwnerClosing: false }),
    "no-predecessor-wait",
  );
});
test("activity admission uses canonical identities from distinct linked worktrees", () => {
  const root = mkdtempSync(join(tmpdir(), "headless-admission-worktrees-"));
  const harness = join(root, "harness");
  const worker = join(root, "worker");
  try {
    mkdirSync(harness);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: harness });
    execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: harness });
    execFileSync("git", ["config", "user.name", "Admission Test"], { cwd: harness });
    writeFileSync(join(harness, "tracked.txt"), "worktree fixture\n");
    execFileSync("git", ["add", "tracked.txt"], { cwd: harness });
    execFileSync("git", ["commit", "-qm", "fixture"], { cwd: harness });
    execFileSync("git", ["worktree", "add", "-qb", "worker", worker], { cwd: harness });
    assert.equal(readFileSync(join(worker, "tracked.txt"), "utf8"), "worktree fixture\n");
    mkdirSync(join(worker, "nested"));
    const harnessCwd = physicalPath(resolve(harness)).path;
    const workerCwd = physicalPath(resolve(worker)).path;
    const targetPath = physicalPath(join(workerCwd, "nested")).path;
    assert.notEqual(harnessCwd, workerCwd);
    assert.equal(isAbsolute(harnessCwd), true);
    assert.equal(isAbsolute(workerCwd), true);
    const within = (root: string, path: string) => {
      const part = relative(root, path);
      return !part || (!isAbsolute(part) && part !== ".." && !part.startsWith(`..${sep}`));
    };
    assert.equal(within(workerCwd, targetPath), true);
    assert.equal(within(workerCwd, harnessCwd), false);
    const result = step(
      state,
      candidateEvent({
        hasActivityIdentity: true,
        targetWithinActivity: within(workerCwd, targetPath),
        physicalIdentityValid: physicalPath(workerCwd).exists,
      }),
    );
    assert.equal(result.decision, "block-activity");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
