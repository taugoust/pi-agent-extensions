import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONSECUTIVE_DENIAL_LIMIT,
  EGRESS_EVENTS_FILE_ENV,
  EGRESS_SESSION_ID_ENV,
  initialUnattendedDenialState,
  goalDenialStateForDraft,
  localDenialReason,
  pollHostEgressAudit,
  recordLocalDenial,
  TOTAL_DENIAL_LIMIT,
  UNATTENDED_ENV,
  unattendedWorkerEnabled,
} from "./unattended-denials.js";

const root = mkdtempSync(join(tmpdir(), "unattended-denials-"));
const file = join(root, "network-egress.jsonl");
const sessionId = "session-00000000-0000-0000-0000-000000000001";

function event(id: string, commandId: string, decision: "allow" | "deny", overrides = {}) {
  return {
    id,
    type: "net_egress_outcome",
    session_id: sessionId,
    command_id: commandId,
    remote: "example.test:443",
    fields: {
      allowed: decision === "allow",
      success: decision === "allow",
      outcome_class: decision === "deny" ? "policy_denial" : "success",
      stage: decision === "deny" ? "policy" : "request_complete",
    },
    policy: {
      decision,
      effective_decision: decision,
      rule: "network-policy",
      message: decision === "deny" ? "exact policy reason" : "",
    },
    ...overrides,
  };
}

const put = (...records: unknown[]) =>
  appendFileSync(file, records.map((record) => JSON.stringify(record) + "\n").join(""));

assert.equal(unattendedWorkerEnabled({ [UNATTENDED_ENV]: "1" }), true);
assert.equal(unattendedWorkerEnabled({ [UNATTENDED_ENV]: "true" }), false);
assert.equal(unattendedWorkerEnabled({ PI_AUTO: "1" }), false);
assert.equal(EGRESS_EVENTS_FILE_ENV, "PI_AGENTSH_EGRESS_EVENTS_FILE");
assert.equal(EGRESS_SESSION_ID_ENV, "PI_AGENTSH_EGRESS_SESSION_ID");
assert.equal(
  localDenialReason("bash", { backend: "agentsh", failureKind: "child_exit" }),
  undefined,
);
assert.equal(
  localDenialReason("bash", {
    backend: "agentsh",
    failureKind: "policy_or_approval_denial",
    message: "typed AgentSH policy reason",
  }),
  "typed AgentSH policy reason",
);
assert.equal(
  localDenialReason("background_job", {
    backend: "agentsh",
    failureKind: "policy_or_approval_denial",
    message: "typed approval refusal reason",
  }),
  "typed approval refusal reason",
);
assert.equal(
  localDenialReason("bash", {
    backend: "agentsh",
    failureKind: "child_exit",
    message: "test output: policy denied by fixture",
  }),
  undefined,
);
assert.throws(() =>
  initialUnattendedDenialState(sessionId, file, {
    version: 1,
    sessionId,
    auditFile: file,
    offset: 64 * 1024 * 1024 + 1,
    totalDenials: 0,
    consecutiveDenials: 0,
    device: 1,
    inode: 1,
    recentEventIds: [],
  }),
);
assert.throws(() =>
  initialUnattendedDenialState("session-other", file, {
    version: 1,
    sessionId,
    auditFile: file,
    offset: 0,
    totalDenials: 1,
    consecutiveDenials: 1,
    device: 1,
    inode: 1,
    recentEventIds: [],
  }),
);

// Discard removes the old Draft, not the saved Goal's counters.
const oldDraft = initialUnattendedDenialState(sessionId, file);
recordLocalDenial(oldDraft, "old-draft-denial");
Object.assign(oldDraft, { device: 12, inode: 34, offset: 56 });
const nextSid = "session-00000000-0000-0000-0000-000000000002";
const nextAudit = join(root, "next-audit.jsonl");
const carried = goalDenialStateForDraft(
  nextSid,
  nextAudit,
  { total: 1, consecutive: 1, stopped: false },
  oldDraft,
);
assert.equal(carried.totalDenials, 1);
assert.equal(carried.consecutiveDenials, 1);
assert.equal(carried.stopped, false);
assert.deepEqual(
  [carried.device, carried.inode, carried.offset, carried.recentEventIds],
  [0, 0, 0, []],
);
assert.equal(recordLocalDenial(carried, "new-draft-denial"), true);
assert.equal(carried.totalDenials, 2);
assert.equal(carried.consecutiveDenials, 2);
const sameDraft = goalDenialStateForDraft(
  nextSid,
  nextAudit,
  { total: 2, consecutive: 2, stopped: false },
  carried,
);
assert.equal(recordLocalDenial(sameDraft, "new-draft-denial"), false);
const stoppedDraft = goalDenialStateForDraft(
  nextSid,
  nextAudit,
  { total: 3, consecutive: 3, stopped: true },
  oldDraft,
);
assert.equal(stoppedDraft.stopped, true);
assert.equal(recordLocalDenial(stoppedDraft, "after-stop"), false);
assert.equal(stoppedDraft.totalDenials, 3);
console.log("Goal denial carry after Discard/Resume and stopped persistence passed");

writeFileSync(file, "", { mode: 0o600 });
chmodSync(file, 0o600);
let state = initialUnattendedDenialState(sessionId, file);
put(
  event("deny-1", "", "deny"),
  event("connect-duplicate", "cmd-1", "deny", { type: "net_connect" }),
  event("dns-failure", "cmd-1", "deny", {
    fields: {
      allowed: false,
      success: false,
      outcome_class: "failure",
      stage: "dns",
    },
  }),
  event("dns-policy-denial", "", "deny", {
    fields: { allowed: false, success: false, outcome_class: "policy_denial", stage: "dns" },
    policy: {
      decision: "deny",
      effective_decision: "deny",
      rule: "dns-policy",
      message: "DNS policy denial",
    },
  }),
  event("dial-failure", "cmd-1", "allow", {
    fields: {
      allowed: true,
      success: false,
      outcome_class: "failure",
      stage: "dial",
    },
  }),
  event("other-session", "cmd-2", "deny", {
    session_id: "session-00000000-0000-0000-0000-000000000002",
  }),
  event("allow-1", "cmd-2", "allow"),
  event("deny-2", "cmd-3", "deny"),
);
let polled = pollHostEgressAudit(state);
state = polled.state;
assert.deepEqual(
  polled.events.map((record) => [record.id, record.decision]),
  [
    ["deny-1", "deny"],
    ["dns-policy-denial", "deny"],
    ["allow-1", "allow"],
    ["deny-2", "deny"],
  ],
);
assert.equal(polled.events[0].reason, "exact policy reason");
assert.equal(polled.events[0].commandId, undefined);
assert.equal(state.totalDenials, 3);
assert.equal(state.consecutiveDenials, 1);
assert.equal(state.stopped, false);

// A duplicate event is idempotent and a subsequent allowed connection resets only the streak.
put(event("deny-2", "cmd-3", "deny"), event("allow-2", "cmd-4", "allow"));
polled = pollHostEgressAudit(state);
state = polled.state;
assert.deepEqual(
  polled.events.map((record) => record.id),
  ["allow-2"],
);
assert.equal(state.totalDenials, 3);
assert.equal(state.consecutiveDenials, 0);

// Persisted offsets and counts survive extension reload/resume without recounting old events.
const restored = initialUnattendedDenialState(sessionId, file, structuredClone(state));
assert.deepEqual(pollHostEgressAudit(restored).events, []);
assert.equal(restored.totalDenials, 3);

// Incomplete JSONL tail is retained for the next poll.
appendFileSync(file, JSON.stringify(event("deny-3", "cmd-5", "deny")));
polled = pollHostEgressAudit(restored);
assert.deepEqual(polled.events, []);
appendFileSync(file, "\n");
polled = pollHostEgressAudit(restored);
assert.equal(polled.events[0]?.id, "deny-3");

let threshold = initialUnattendedDenialState(sessionId, file);
for (let index = 0; index < CONSECUTIVE_DENIAL_LIMIT; index++)
  assert.equal(recordLocalDenial(threshold, `local-${index}`), true);
assert.equal(threshold.stopped, true);
assert.equal(threshold.totalDenials, CONSECUTIVE_DENIAL_LIMIT);

const totalFile = join(root, "total-audit.jsonl");
writeFileSync(totalFile, "", { mode: 0o600 });
chmodSync(totalFile, 0o600);
let totalThreshold = initialUnattendedDenialState(sessionId, totalFile);
const separatedDecisions = [];
for (let index = 0; index < TOTAL_DENIAL_LIMIT - 1; index++) {
  separatedDecisions.push(event(`total-deny-${index}`, "", "deny"));
  separatedDecisions.push(event(`total-allow-${index}`, "", "allow"));
}
appendFileSync(
  totalFile,
  separatedDecisions.map((record) => JSON.stringify(record) + "\n").join(""),
);
let totalPoll = pollHostEgressAudit(totalThreshold);
totalThreshold = totalPoll.state;
assert.equal(totalThreshold.totalDenials, TOTAL_DENIAL_LIMIT - 1);
assert.equal(totalThreshold.consecutiveDenials, 0);
assert.equal(totalThreshold.stopped, false);
appendFileSync(totalFile, JSON.stringify(event("total-deny-final", "", "deny")) + "\n");
totalPoll = pollHostEgressAudit(totalThreshold);
assert.equal(totalPoll.state.totalDenials, TOTAL_DENIAL_LIMIT);
assert.equal(totalPoll.state.consecutiveDenials, 1);
assert.equal(totalPoll.state.stopped, true);

// The harness reads the worker's absolute audit binding, not a path under its own worktree.
const repo = join(root, "repo");
const harness = join(root, "harness-worktree");
const worker = join(root, "worker-worktree");
mkdirSync(repo);
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
git("init");
git(
  "-c",
  "user.name=Fixture",
  "-c",
  "user.email=fixture@example.test",
  "-c",
  "core.hooksPath=/dev/null",
  "commit",
  "--allow-empty",
  "-m",
  "fixture",
);
git("worktree", "add", "-b", "harness", harness);
git("worktree", "add", "-b", "worker", worker);
const workerAudit = join(worker, "audit.jsonl");
writeFileSync(workerAudit, JSON.stringify(event("linked-worktree", "cmd", "deny")) + "\n", {
  mode: 0o600,
});
const cwd = process.cwd();
try {
  process.chdir(harness);
  const linked = initialUnattendedDenialState(sessionId, workerAudit);
  assert.equal(pollHostEgressAudit(linked).events[0]?.id, "linked-worktree");
  assert.equal(linked.auditFile, workerAudit);
  const resumed = initialUnattendedDenialState(sessionId, workerAudit, structuredClone(linked));
  assert.deepEqual(pollHostEgressAudit(resumed).events, []);
  assert.equal(resumed.totalDenials, 1);
} finally {
  process.chdir(cwd);
  rmSync(root, { recursive: true, force: true });
}

console.log("unattended denial policy checks passed");
