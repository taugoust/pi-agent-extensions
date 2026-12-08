import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReloadableSubagentPermissionAuthority } from "./subagent-permission.ts";
import {
  initialAuthorityState,
  stepAuthority,
  type AuthorityState,
} from "./subagent-permission-machine.ts";
import type { SubagentPermissionRequest, SubagentPermissionTicket } from "./subagent-permission.ts";

const request: SubagentPermissionRequest = {
  subagentId: "child",
  label: "label",
  task: "task",
  toolCallId: "call",
  command: "echo ok",
  cwd: "/harness/worktrees/worker-a",
};
const result = { allowed: true, reason: "approved" };
const owner = Symbol("owner");
const replacement = Symbol("replacement");
const binding = { owner, sessionId: "session", delegate: true };
const bound = stepAuthority(initialAuthorityState<typeof binding>(), {
  type: "bind",
  owner,
  sessionId: "session",
  binding,
});
assert.equal(bound.accepted, true);
if (!bound.accepted) throw new Error(bound.reason);
assert.equal(bound.state.phase, "active");
const reserveTicket = <B>(
  state: AuthorityState<B>,
  ticket: object,
  exact: SubagentPermissionRequest,
) => {
  const reservation = stepAuthority(state, { type: "commit-check", ticket, request: exact });
  assert.equal(reservation.accepted, true);
  if (!reservation.accepted) throw new Error(reservation.reason);
  return reservation.state;
};
assert.equal(
  stepAuthority(bound.state, { type: "bind", owner, sessionId: "session", binding }).accepted,
  false,
);
assert.equal(
  stepAuthority(bound.state, { type: "begin-reload", owner: replacement, sessionId: "session" })
    .accepted,
  false,
);
assert.equal(
  stepAuthority(bound.state, { type: "begin-reload", owner, sessionId: "foreign" }).accepted,
  false,
);
assert.equal(stepAuthority(bound.state, { type: "lease-start" }).state.activeCalls, 1);
assert.equal(stepAuthority(initialAuthorityState(), { type: "lease-start" }).accepted, false);

const entered = stepAuthority(bound.state, { type: "lease-start" });
const stale = { ticket: {}, request, result, binding, generation: entered.state.generation };
const prepared = stepAuthority(entered.state, { type: "prepare", record: stale });
assert.equal(prepared.accepted, true);
if (!prepared.accepted) throw new Error(prepared.reason);
assert.equal(prepared.state.tickets.length, 1);
assert.equal(stepAuthority(prepared.state, { type: "prepare", record: stale }).accepted, false);
assert.equal(stepAuthority(prepared.state, { type: "finish-drain" }).accepted, false);
assert.equal(
  stepAuthority(prepared.state, { type: "commit", ticket: {}, request, validated: true }).accepted,
  false,
);
const mismatch = stepAuthority(prepared.state, {
  type: "commit-check",
  ticket: stale.ticket,
  request: { ...request, cwd: "/worker-worktrees/worker-a" },
});
assert.equal(mismatch.accepted, false);
assert.equal(mismatch.state.activeCalls, 0);
assert.equal(mismatch.state.tickets.length, 0);
assert.equal(
  stepAuthority(mismatch.state, { type: "commit", ticket: stale.ticket, request, validated: true })
    .accepted,
  false,
);

const lease = stepAuthority(bound.state, { type: "lease-start" });
const ticket = { ticket: {}, request, result, binding, generation: lease.state.generation };
const withTicket = stepAuthority(lease.state, { type: "prepare", record: ticket });
assert.equal(withTicket.accepted, true);
if (!withTicket.accepted) throw new Error(withTicket.reason);
const reload = stepAuthority(withTicket.state, {
  type: "begin-reload",
  owner,
  sessionId: "session",
});
assert.equal(reload.accepted, true);
if (!reload.accepted) throw new Error(reload.reason);
assert.equal(reload.state.phase, "draining");
assert.equal(reload.state.activeCalls, 1);
assert.equal(stepAuthority(reload.state, { type: "finish-drain" }).accepted, false);
const commitDuringDrain = stepAuthority(reserveTicket(reload.state, ticket.ticket, request), {
  type: "commit",
  ticket: ticket.ticket,
  request,
  validated: true,
});
assert.equal(commitDuringDrain.accepted, true);
if (!commitDuringDrain.accepted) throw new Error(commitDuringDrain.reason);
assert.deepEqual(commitDuringDrain.result, result);
assert.equal(commitDuringDrain.state.activeCalls, 0);
const drained = stepAuthority(commitDuringDrain.state, { type: "finish-drain" });
assert.equal(drained.accepted, true);
if (!drained.accepted) throw new Error(drained.reason);
assert.equal(drained.state.phase, "reloading");
assert.equal(stepAuthority(drained.state, { type: "finish-drain" }).accepted, false);
assert.equal(
  stepAuthority(drained.state, { type: "commit", ticket: ticket.ticket, request, validated: true })
    .accepted,
  false,
);
assert.equal(stepAuthority(drained.state, { type: "prepare", record: ticket }).accepted, false);

const wrongSession = stepAuthority(drained.state, {
  type: "bind",
  owner: replacement,
  sessionId: "other-session",
  binding: { ...binding, owner: replacement },
});
assert.equal(wrongSession.accepted, false);
const staleOwner = stepAuthority(drained.state, {
  type: "bind",
  owner,
  sessionId: "session",
  binding,
});
assert.equal(staleOwner.accepted, false);
const reboundBinding = { owner: replacement, sessionId: "session", delegate: true };
const rebound = stepAuthority(drained.state, {
  type: "bind",
  owner: replacement,
  sessionId: "session",
  binding: reboundBinding,
});
assert.equal(rebound.accepted, true);
if (!rebound.accepted) throw new Error(rebound.reason);
assert.equal(rebound.state.generation, drained.state.generation + 1);
assert.equal(
  stepAuthority(rebound.state, {
    type: "commit",
    ticket: ticket.ticket,
    request,
    validated: true,
  }).accepted,
  false,
);

const abandonLease = stepAuthority(bound.state, { type: "lease-start" });
const abandonRecord = {
  ticket: {},
  request,
  result,
  binding,
  generation: abandonLease.state.generation,
};
const abandonPrepared = stepAuthority(abandonLease.state, {
  type: "prepare",
  record: abandonRecord,
});
assert.equal(abandonPrepared.accepted, true);
if (!abandonPrepared.accepted) throw new Error(abandonPrepared.reason);
const abandoned = stepAuthority(abandonPrepared.state, {
  type: "abandon",
  ticket: abandonRecord.ticket,
});
assert.equal(abandoned.state.activeCalls, 0);
assert.equal(abandoned.state.tickets.length, 0);
assert.equal(
  stepAuthority(abandoned.state, { type: "abandon", ticket: abandonRecord.ticket }).state,
  abandoned.state,
);

for (const phase of ["inactive", "failed"] as const) {
  const terminated = stepAuthority(bound.state, { type: "terminate", phase });
  assert.equal(terminated.state.phase, phase);
  assert.equal(terminated.state.binding, undefined);
  assert.equal(
    stepAuthority(terminated.state, { type: "terminate", phase }).state,
    terminated.state,
  );
  assert.equal(stepAuthority(terminated.state, { type: "lease-start" }).accepted, false);
}
const invalidPrepared: AuthorityState<typeof binding> = { ...bound.state, phase: "reloading" };
assert.equal(
  stepAuthority(invalidPrepared, {
    type: "prepare",
    record: { ticket: {}, request, result, binding, generation: 1 },
  }).accepted,
  false,
);
assert.equal(stepAuthority(bound.state, { type: "prepare-failed" }).accepted, false);
const failedLease = stepAuthority(bound.state, { type: "lease-start" });
assert.equal(stepAuthority(failedLease.state, { type: "prepare-failed" }).state.activeCalls, 0);
const validationFailure = stepAuthority(reserveTicket(prepared.state, stale.ticket, request), {
  type: "commit",
  ticket: stale.ticket,
  request,
  validated: false,
});
assert.equal(validationFailure.accepted, false);
assert.equal(validationFailure.state.phase, "failed");
assert.equal(validationFailure.state.activeCalls, 0);

// Harness and worker cwd values remain distinct exact request identity fields.
const otherWorktreeRequest = { ...request, cwd: "/worker/worktrees/worker-a" };
const exactLease = stepAuthority(bound.state, { type: "lease-start" });
const exactRecord = {
  ticket: {},
  request,
  result,
  binding,
  generation: exactLease.state.generation,
};
const exactPrepared = stepAuthority(exactLease.state, { type: "prepare", record: exactRecord });
assert.equal(exactPrepared.accepted, true);
if (!exactPrepared.accepted) throw new Error(exactPrepared.reason);
assert.equal(
  stepAuthority(exactPrepared.state, {
    type: "commit-check",
    ticket: exactRecord.ticket,
    request: otherWorktreeRequest,
  }).accepted,
  false,
);

// Matrix coverage for every request identity field and reducer rejection branch.
const changedRequests: SubagentPermissionRequest[] = [
  { ...request, subagentId: "different-child" },
  { ...request, label: "different-label" },
  { ...request, task: "different-task" },
  { ...request, toolCallId: "different-call" },
  { ...request, command: "different command" },
  { ...request, cwd: "/different/linked/worktree" },
];
for (const changedRequest of changedRequests) {
  const leaseState = stepAuthority(bound.state, { type: "lease-start" }).state;
  const record = {
    ticket: {},
    request,
    result,
    binding,
    generation: leaseState.generation,
  };
  const preparedState = stepAuthority(leaseState, { type: "prepare", record });
  assert.equal(preparedState.accepted, true);
  if (!preparedState.accepted) throw new Error(preparedState.reason);
  const rejected = stepAuthority(preparedState.state, {
    type: "commit-check",
    ticket: record.ticket,
    request: changedRequest,
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.state.activeCalls, 0);
  assert.equal(rejected.state.tickets.length, 0);
}

const checkLease = stepAuthority(bound.state, { type: "lease-start" });
const checkRecord = {
  ticket: {},
  request,
  result,
  binding,
  generation: checkLease.state.generation,
};
const checkPrepared = stepAuthority(checkLease.state, { type: "prepare", record: checkRecord });
assert.equal(checkPrepared.accepted, true);
if (!checkPrepared.accepted) throw new Error(checkPrepared.reason);
const checked = stepAuthority(checkPrepared.state, {
  type: "commit-check",
  ticket: checkRecord.ticket,
  request,
});
assert.equal(checked.accepted, true);
if (!checked.accepted) throw new Error(checked.reason);
assert.equal(checked.record?.ticket, checkRecord.ticket);
assert.equal(checked.record?.status, "committing");
assert.equal(
  stepAuthority(checked.state, {
    type: "commit-check",
    ticket: checkRecord.ticket,
    request,
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checked.state, {
    type: "abandon",
    ticket: checkRecord.ticket,
  }).accepted,
  false,
);
assert.equal(checked.state.activeCalls, checkPrepared.state.activeCalls);
assert.equal(
  stepAuthority(checkPrepared.state, {
    type: "commit-check",
    ticket: {},
    request,
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checkPrepared.state, {
    type: "commit",
    ticket: {},
    request,
    validated: true,
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checkPrepared.state, {
    type: "commit-check",
    ticket: checkRecord.ticket,
    request,
  }).state.activeCalls,
  checkPrepared.state.activeCalls,
);
for (const staleState of [
  { ...checkPrepared.state, phase: "reloading" as const },
  { ...checkPrepared.state, binding: { ...binding } },
  { ...checkPrepared.state, generation: checkPrepared.state.generation + 1 },
]) {
  const staleCheck = stepAuthority(staleState, {
    type: "commit-check",
    ticket: checkRecord.ticket,
    request,
  });
  assert.equal(staleCheck.accepted, false);
  assert.equal(staleCheck.state.activeCalls, 0);
  const reservedStale = stepAuthority(checkPrepared.state, {
    type: "commit-check",
    ticket: checkRecord.ticket,
    request,
  });
  assert.equal(reservedStale.accepted, true);
  if (!reservedStale.accepted) throw new Error(reservedStale.reason);
  const staleCommit = stepAuthority(
    {
      ...reservedStale.state,
      phase: staleState.phase,
      binding: staleState.binding,
      generation: staleState.generation,
    },
    {
      type: "commit",
      ticket: checkRecord.ticket,
      request,
      validated: true,
    },
  );
  assert.equal(staleCommit.accepted, false);
  assert.equal(staleCommit.state.activeCalls, 0);
}

const wrongBinding = { ...binding };
assert.equal(
  stepAuthority(checkLease.state, {
    type: "prepare",
    record: { ...checkRecord, ticket: {}, binding: wrongBinding },
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checkLease.state, {
    type: "prepare",
    record: { ...checkRecord, ticket: {}, generation: checkRecord.generation + 1 },
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(bound.state, {
    type: "prepare",
    record: checkRecord,
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checkPrepared.state, {
    type: "prepare-failed",
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(checkPrepared.state, {
    type: "abandon",
    ticket: {},
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(bound.state, {
    type: "deactivate-check",
    owner: replacement,
  }).accepted,
  false,
);
assert.equal(
  stepAuthority(bound.state, {
    type: "deactivate-check",
    owner,
  }).accepted,
  true,
);
const invalidPhaseRebind = stepAuthority(bound.state, {
  type: "bind",
  owner: replacement,
  sessionId: "session",
  binding: { ...binding, owner: replacement },
});
assert.equal(invalidPhaseRebind.accepted, false);
assert.equal(invalidPhaseRebind.state.phase, "active");
const invalidReloadRebind = stepAuthority(drained.state, {
  type: "bind",
  owner,
  sessionId: "foreign",
  binding,
});
assert.equal(invalidReloadRebind.accepted, false);
assert.equal(invalidReloadRebind.state.phase, "failed");

// Exercise the real authority shell with the harness checkout and worker cwd in linked worktrees.
const worktreeRoot = mkdtempSync(join(tmpdir(), "subagent-permission-worktrees-"));
const originalCwd = process.cwd();
try {
  const harnessCwd = join(worktreeRoot, "harness");
  const workerCwd = join(worktreeRoot, "worker");
  execFileSync("git", ["init", "-q", harnessCwd]);
  execFileSync("git", ["-C", harnessCwd, "config", "user.name", "Permission Test"]);
  execFileSync("git", ["-C", harnessCwd, "config", "user.email", "permission@example.invalid"]);
  writeFileSync(join(harnessCwd, "tracked"), "linked worktree fixture\n");
  execFileSync("git", ["-C", harnessCwd, "add", "tracked"]);
  execFileSync("git", [
    "-C",
    harnessCwd,
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "-q",
    "-m",
    "fixture",
  ]);
  execFileSync("git", [
    "-C",
    harnessCwd,
    "worktree",
    "add",
    "-q",
    "-b",
    "worker",
    workerCwd,
    "HEAD",
  ]);
  const worktrees = execFileSync("git", ["-C", harnessCwd, "worktree", "list", "--porcelain"], {
    encoding: "utf8",
  });
  assert.ok(worktrees.includes(`worktree ${harnessCwd}`));
  assert.ok(worktrees.includes(`worktree ${workerCwd}`));
  process.chdir(harnessCwd);
  const liveRequest = {
    ...request,
    command: "printf 'hello world' ; echo \"$(not-executed)\"",
    cwd: workerCwd,
  };
  const delegatedRequests = [] as SubagentPermissionRequest[];
  const authority = createReloadableSubagentPermissionAuthority();
  authority.bind(owner, "worktree-session", async (received) => {
    delegatedRequests.push(received);
    return result;
  });
  const validTicket = await authority.authority.prepare(liveRequest);
  assert.deepEqual(delegatedRequests[0], liveRequest);
  assert.deepEqual(authority.authority.commit(validTicket.ticket, liveRequest), result);

  const mismatchedTicket = await authority.authority.prepare(liveRequest);
  assert.deepEqual(delegatedRequests[1], liveRequest);
  assert.throws(() =>
    authority.authority.commit(mismatchedTicket.ticket, {
      ...liveRequest,
      cwd: harnessCwd,
    }),
  );
  assert.equal(authority.phase(), "active");
  authority.fail(new Error("test complete"));
} finally {
  process.chdir(originalCwd);
  rmSync(worktreeRoot, { recursive: true, force: true });
}

// A reentrant validator cannot abandon or reuse the committing ticket to bypass its lease.
let reentrantAuthority: ReturnType<typeof createReloadableSubagentPermissionAuthority>;
let reentrantTicket!: SubagentPermissionTicket;
let pendingReload: Promise<boolean> | undefined;
let nestedCommitRejected = false;
let observedPhase: string | undefined;
reentrantAuthority = createReloadableSubagentPermissionAuthority();
reentrantAuthority.bind(
  owner,
  "reentrant-session",
  async () => result,
  () => {
    reentrantAuthority.authority.abandon(reentrantTicket);
    try {
      reentrantAuthority.authority.commit(reentrantTicket, request);
    } catch {
      nestedCommitRejected = true;
    }
    pendingReload = reentrantAuthority.beginReload(owner, "reentrant-session");
    observedPhase = reentrantAuthority.phase();
  },
);
const reentrantPrepared = await reentrantAuthority.authority.prepare(request);
reentrantTicket = reentrantPrepared.ticket;
assert.deepEqual(reentrantAuthority.authority.commit(reentrantTicket, request), result);
assert.equal(nestedCommitRejected, true);
assert.equal(observedPhase, "draining");
assert.equal(await pendingReload, true);
assert.equal(reentrantAuthority.phase(), "reloading");
reentrantAuthority.fail(new Error("test complete"));

// Terminal errors retain identity for authority-loss rejections but not exact-request mismatch.
const terminalFailure = new Error("terminal authority failure");
const terminalAuthority = createReloadableSubagentPermissionAuthority();
terminalAuthority.bind(owner, "terminal-session", async () => result);
const terminalTicket = await terminalAuthority.authority.prepare(request);
terminalAuthority.fail(terminalFailure);
assert.throws(
  () => terminalAuthority.authority.commit(terminalTicket.ticket, request),
  (error) => error === terminalFailure,
);

const mismatchAuthority = createReloadableSubagentPermissionAuthority();
mismatchAuthority.bind(owner, "mismatch-session", async () => result);
const mismatchTicket = await mismatchAuthority.authority.prepare(request);
mismatchAuthority.fail(terminalFailure);
assert.throws(
  () => mismatchAuthority.authority.commit(mismatchTicket.ticket, { ...request, task: "changed" }),
  (error) => error instanceof Error && error !== terminalFailure,
);

let resolvePending!: (authorization: SubagentPermissionResult) => void;
const pendingAuthority = createReloadableSubagentPermissionAuthority();
pendingAuthority.bind(
  owner,
  "pending-session",
  () =>
    new Promise((resolve) => {
      resolvePending = resolve;
    }),
);
const pendingPrepare = pendingAuthority.authority.prepare(request);
pendingAuthority.fail(terminalFailure);
resolvePending(result);
await assert.rejects(pendingPrepare, (error) => error === terminalFailure);
