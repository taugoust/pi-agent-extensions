import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { step } from "./watch-machine.mjs";
const initial = () => ({
  status: "running",
  offset: 0,
  pending: "",
  sequence: 0,
  events: [],
  droppedThrough: 0,
  pollMs: 250,
  device: 1,
  inode: 2,
  patterns: [{ name: "hit", match: "hello" }],
});
let w = initial();
const send = (type, fields = {}) => {
  const before = structuredClone(w);
  const r = step(w, { type, now: 1000, ...fields });
  assert.deepEqual(w, before);
  if (r.state) w = r.state;
  return r;
};
assert.equal(send("poll").due, true);
assert.equal(send("poll").due, false);
send("chunk", { bytes: Buffer.from("hel") });
assert.equal(w.offset, 3);
assert.equal(w.events.length, 0);
send("chunk", { bytes: Buffer.from("lo\r\n") });
assert.equal(w.events[0].text, "hello");
assert.equal(w.pending, "");
send("chunk", { bytes: Buffer.alloc(5000, 97) });
assert.equal(Buffer.from(w.pending, "base64").length, 4096);
assert.equal(w.longLine, true);
send("chunk", { bytes: Buffer.from("\n") });
assert.equal(w.longLine, false);
send("identity", { device: 1, inode: 3, size: 1 });
assert.equal(w.events.at(-1).kind, "rotated");
assert.equal(w.offset, 0);
send("chunk", { bytes: Buffer.from("x") });
send("identity", { device: 1, inode: 3, size: 0 });
assert.equal(w.events.at(-1).kind, "truncated");
send("identity", { start: 50 });
assert.equal(w.offset, 50);
assert.equal(w.events.at(-1).bytes, 50);
send("identity", { start: 0 });
assert.equal(w.offset, 50);
send("rotate");
assert.equal(w.device, undefined);
send("truncate");
send("lease-refused");
assert.equal(w.relet, true);
send("lease-refused", { mismatch: true });
assert.equal(w.events.at(-1).kind, "rotated");
for (let i = 0; i < 140; i++) send("emit", { kind: "recovered" });
assert.equal(w.events.length, 128);
assert.equal(w.droppedThrough, w.sequence - 128);
assert.equal(send("events", { acknowledged: 0 }).view.overflow, true);
assert.equal(send("events", { acknowledged: 0 }).view.events.length, 32);
assert.equal(send("events", { acknowledged: w.sequence }).view.events.length, 0);
for (const acknowledged of [-1, 0.5, NaN]) assert.ok(send("events", { acknowledged }).rejected);
assert.ok(send("events", { acknowledged: 0, after: -1 }).rejected);
for (const through of [-1, 0.5, w.sequence + 1]) assert.ok(send("ack", { through }).rejected);
send("ack", { through: 1, previous: 2 });
assert.equal(w.acknowledged, 2);
assert.equal(send("stop-request").status, "stopping");
assert.equal(w.status, "running");
assert.ok(send("unknown").rejected);
send("terminal", { backlog: true, status: "failed" });
assert.equal(w.status, "running");
send("terminal", { backlog: false, status: "failed", exitCode: 2 });
assert.equal(w.status, "completed");
assert.equal(w.events.at(-1).exit_code, 2);
assert.ok(send("chunk", { bytes: [] }).rejected);
for (const [type, fields, status] of [
  ["poll", { stop: true }, "stopped"],
  ["poll", {}, "expired"],
  ["denied", { message: "denial" }, "failed"],
]) {
  w = { ...initial(), deadline: 1000 };
  send(type, fields);
  assert.equal(w.status, status);
}
w = initial();
send("bind-identity", { device: 4, inode: 5 });
assert.equal(w.inode, 5);
send("read-error", { message: "error" });
const sequence = w.sequence;
send("read-error", { message: "error" });
assert.equal(w.sequence, sequence);
send("read-success");
assert.equal(w.events.at(-1).kind, "recovered");
send("read-success");
for (let i = 1; i <= 3; i++) {
  send("read-error", { supervised: true, conflict: true, message: "conflict" });
  assert.equal(w.conflicts, i);
  assert.equal(w.nextPoll, 1000 + 250 * i);
}
send("read-error", { supervised: true, conflict: true, message: "conflict" });
assert.equal(w.failures, 1);
assert.equal(w.nextPoll, 1500);
for (let i = 0; i < 20; i++) send("read-error", { supervised: true, message: "error" });
assert.equal(w.failures, 16);
assert.equal(w.nextPoll, 61000);
send("read-success", { supervised: true });
assert.equal(w.failures, undefined);
assert.equal(w.conflicts, undefined);
w = initial();
send("identity", { device: 1, inode: 2, size: 0 });
assert.equal(w.sequence, 0);
w.deadline = 1000;
send("poll", { stop: true });
assert.equal(w.status, "stopped");
// Chunk decoding preserves byte sequences across reads, and bounds long lines.
w = initial();
w.patterns = [{ name: "unicode", match: "é" }];
send("chunk", { bytes: Buffer.from([0xc3]) });
send("chunk", { bytes: Buffer.from([0xa9, 10]) });
assert.equal(w.events.at(-1).text, "é");
send("chunk", { bytes: Buffer.from("x".repeat(5000) + "\n") });
assert.equal(w.events.at(-1).kind, "line-truncated");
send("chunk", { bytes: Buffer.alloc(5000, 120) });
const longSequence = w.sequence;
send("chunk", { bytes: Buffer.alloc(5000, 120) });
assert.equal(w.sequence, longSequence);
// Lease decisions take observed outcomes, never clocks or supervisor I/O.
w = initial();
assert.equal(send("lease-request", { maxTtl: 86400000 }).lease, undefined);
w.leasing = true;
assert.equal(send("lease-request", { maxTtl: 86400000 }).lease, undefined);
w.relet = true;
assert.deepEqual(send("lease-request", { maxTtl: 86400000 }).lease, { ttl_ms: 86400000 });
w.leaseTtlMs = 2000;
assert.deepEqual(send("lease-request", { maxTtl: 86400000 }).lease, { ttl_ms: 2000 });
w.relet = true;
w.deadline = 1500;
assert.deepEqual(send("lease-request", { maxTtl: 86400000 }).lease, { ttl_ms: 1000 });
w.lease = { token: "secret" };
assert.deepEqual(send("lease-request", { maxTtl: 86400000 }).lease, {
  token: "secret",
  fallback: "approval",
  ttl_ms: 1000,
});
send("lease-result", {
  asked: { ttl_ms: 1000 },
  outcome: {
    status: "granted",
    token: "next",
    lease_id: "id",
    expires_at: "later",
  },
});
assert.equal(w.relet, undefined);
assert.equal(w.lease.token, "next");
assert.deepEqual(send("lease-request", { maxTtl: 86400000 }).lease, {
  token: "next",
  fallback: "fail",
});
send("lease-result", { asked: { token: "next" }, outcome: { status: "used" } });
assert.equal(w.lease.token, "next");
send("lease-result", { outcome: { status: "not_granted" } });
assert.equal(w.lease.token, "next");
assert.equal(
  send("lease-result", {
    asked: {},
    outcome: {
      status: "not_granted",
      reason: "lease_limit",
    },
  }).limited,
  true,
);
assert.equal(w.lease, undefined);
assert.equal(send("lease-request", { maxTtl: 86400000 }).lease, undefined);
send("rotate", { relet: true });
assert.equal(w.relet, true);
// Recovery respects exact owner identity, startup grace, and unknown timestamps.
assert.equal(send("runner-recovery", { owner: "owner" }).action, "start");
const previous = {
  metadata: { sessionId: "owner", createdAt: new Date(0).toISOString() },
  status: "running",
};
assert.equal(send("runner-recovery", { owner: "other", previous }).action, "start");
assert.equal(send("runner-recovery", { owner: "owner", previous }).action, "keep");
previous.status = "starting";
assert.equal(send("runner-recovery", { owner: "owner", previous }).action, "keep");
previous.status = "completed";
assert.equal(send("runner-recovery", { owner: "owner", previous }).action, "start");
previous.result = { finishedAt: new Date(500).toISOString() };
assert.equal(send("runner-recovery", { owner: "owner", previous }).action, "delay");
assert.equal(send("runner-recovery", { owner: "owner", previous, now: 30500 }).action, "start");
previous.result.finishedAt = new Date(1000).toISOString();
assert.equal(send("runner-recovery", { owner: "owner", previous }).action, "start");
for (const status of ["stopping", "stopped", "expired", "failed", "completed"]) {
  w = { ...initial(), status };
  for (const type of [
    "poll",
    "chunk",
    "rotate",
    "truncate",
    "lease-request",
    "lease-result",
    "identity",
    "bind-identity",
    "read-success",
    "read-error",
    "terminal",
    "denied",
    "lease-refused",
    "emit",
    "unknown",
  ])
    assert.ok(send(type).rejected);
  assert.equal(send("events", { acknowledged: 0 }).view.events.length, 0);
  assert.equal(send("ack", { previous: 0, through: 0 }).state.acknowledged, 0);
  assert.equal(send("stop-request").status, "stopping");
}
// Retained byte ownership uses exact supplied paths, not resolved cwd identity.
w = { ...initial(), jobOutput: {}, resultPath: "/linked-worker/jobs/id/result.json" };
assert.equal(send("retention-interest", { resultPath: w.resultPath, stop: false }).needed, true);
assert.equal(
  send("retention-interest", { resultPath: "/linked-harness/jobs/id/result.json" }).needed,
  false,
);
assert.equal(send("retention-interest", { resultPath: w.resultPath, stop: true }).needed, false);
w.status = "completed";
assert.equal(send("retention-interest", { resultPath: w.resultPath }).needed, false);
w = initial();
assert.equal(send("retention-interest", { resultPath: "path" }).needed, false);
for (const handoff of [false, true])
  for (const valid of [false, true])
    for (const alive of [false, true])
      assert.equal(
        send("retention-sweep", { handoff, services: [{ valid, alive }] }).remove,
        !(handoff && valid && alive),
      );
assert.equal(send("retention-sweep", { handoff: true, services: [] }).remove, true);
// Drain the final match before accepting a terminal observation.
w = initial();
send("chunk", { bytes: Buffer.from("hel") });
send("terminal", { backlog: true, status: "completed" });
assert.equal(w.status, "running");
send("chunk", { bytes: Buffer.from("lo\n") });
send("terminal", { backlog: false, status: "completed" });
assert.deepEqual(
  w.events.map((e) => e.kind),
  ["match", "terminal"],
);
// State remains usable when the harness and worker are separate linked worktrees.
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "watch-worktrees-"));
const cwd = process.cwd();
try {
  const repository = path.join(fixture, "repository");
  const harness = path.join(fixture, "harness");
  const worker = path.join(fixture, "worker");
  const git = (...args) => execFileSync("git", args, { stdio: "pipe" });
  git("init", repository);
  git(
    "-C",
    repository,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("-C", repository, "worktree", "add", "-b", "harness", harness);
  git("-C", repository, "worktree", "add", "-b", "worker", worker);
  process.chdir(harness);
  w = { ...initial(), jobOutput: {}, resultPath: path.join(worker, "result.json") };
  const observed = { resultPath: w.resultPath };
  assert.equal(send("retention-interest", observed).needed, true);
  fs.rmSync(worker, { recursive: true, force: true });
  assert.equal(send("retention-interest", observed).needed, true);
} finally {
  process.chdir(cwd);
  fs.rmSync(fixture, { recursive: true, force: true });
}
// Stage two admission, byte paging, lease and service protocols.
const transition = (type, fields = {}, state = initial()) => {
  const before = structuredClone(state);
  const result = step(state, { type, now: 1000, ...fields });
  assert.deepEqual(state, before);
  return result;
};
const ownerSettlement = transition(
  "owner-stopped",
  { owner: "owner", reason: "dead-owner-reap" },
  { ...initial(), owner: "owner" },
);
assert.equal(ownerSettlement.state.status, "stopped");
assert.equal(ownerSettlement.state.events.at(-1).kind, "stopped");
assert.equal(ownerSettlement.state.events.at(-1).reason, "dead-owner-reap");
assert.equal(ownerSettlement.settled, true);
const retainedSettlement = transition(
  "owner-stopped",
  { owner: "owner", reason: "dead-owner-reap" },
  { ...initial(), owner: "owner", jobOutput: {}, resultPath: "/jobs/id/result.json" },
);
assert.equal(retainedSettlement.state.retainOutput, true);
const durableInterest = transition(
  "retention-interest",
  {
    resultPath: "/jobs/id/result.json",
  },
  retainedSettlement.state,
);
assert.equal(durableInterest.needed, true);
assert.equal(durableInterest.durable, true);
assert.equal(
  transition("retention-sweep", { handoff: true, preserve: durableInterest.durable, services: [] })
    .remove,
  false,
);
assert.ok(
  transition("owner-stopped", { owner: "other" }, { ...initial(), owner: "owner" }).rejected,
);
assert.ok(
  transition(
    "owner-stopped",
    { owner: "owner", reason: "operator-request" },
    { ...initial(), owner: "owner" },
  ).rejected,
);
assert.equal(
  transition(
    "owner-stopped",
    { owner: "owner", reason: "dead-owner-reap" },
    { ...initial(), owner: "owner", status: "failed" },
  ).settled,
  false,
);
const request = { patterns: [{ name: "a", match: "b" }] };
assert.equal(transition("create-validation", { request }).pollMs, 2000);
for (const patterns of [
  undefined,
  [],
  Array(17).fill(request.patterns[0]),
  [null],
  [{ ...request.patterns[0], extra: true }],
  [{ name: 1, match: "b" }],
  [{ name: " ", match: "b" }],
  [{ name: "a".repeat(65), match: "b" }],
  [{ name: "a", match: 1 }],
  [{ name: "a", match: " " }],
  [{ name: "a", match: "b".repeat(257) }],
  Array(2).fill(request.patterns[0]),
])
  assert.ok(transition("create-validation", { request: { patterns } }).rejected);
for (const poll_ms of [0, 249, 60001, 250.5, NaN])
  assert.ok(transition("create-validation", { request: { ...request, poll_ms } }).rejected);
for (const poll_ms of [250, 60000])
  assert.equal(
    transition("create-validation", { request: { ...request, poll_ms } }).pollMs,
    poll_ms,
  );
for (const watch_timeout_ms of [0, 999, 604800001, 1000.5])
  assert.ok(
    transition("create-validation", { request: { ...request, watch_timeout_ms } }).rejected,
  );
for (const watch_timeout_ms of [1000, 604800000])
  assert.ok(transition("create-validation", { request: { ...request, watch_timeout_ms } }).state);
assert.ok(transition("create-validation", { request: { ...request, from: "bad" } }).rejected);
for (const from of ["start", "end"])
  assert.ok(transition("create-validation", { request: { ...request, from } }).state);
const owned = { version: 1, owner: "owner", childId: "child" };
assert.ok(transition("owner", { owner: "owner", childId: "child" }, owned).state);
assert.ok(transition("owner", { owner: "owner" }, owned).state);
for (const state of [
  { ...owned, version: 2 },
  { ...owned, owner: "other" },
  { ...owned, childId: "other" },
])
  assert.ok(transition("owner", { owner: "owner", childId: "child" }, state).rejected);
const metadata = { sessionId: "owner", childId: "child" };
assert.equal(transition("job-admission", { metadata, owner: "owner" }).childId, "child");
assert.equal(transition("job-admission", { metadata, owner: "owner" }).jobOutput, true);
assert.equal(
  transition("job-admission", { metadata, owner: "owner", logPath: "log" }).jobOutput,
  false,
);
assert.equal(
  transition("job-admission", { metadata: { ...metadata, observed: {} }, owner: "owner" })
    .jobOutput,
  false,
);
for (const fields of [
  { owner: "other" },
  { owner: "owner", childId: "other" },
  { owner: "owner", metadata: { ...metadata, pane: {} } },
])
  assert.ok(transition("job-admission", { metadata, ...fields }).rejected);
assert.ok(
  transition("job-admission", {
    metadata: { ...metadata, pane: {} },
    owner: "owner",
    logPath: "log",
  }).state,
);
for (const fields of [{ outside: true, ownedLog: false }, { regular: false }, { sameUser: false }])
  assert.ok(transition("native-admission", { regular: true, sameUser: true, ...fields }).rejected);
assert.ok(
  transition("native-admission", { regular: true, sameUser: true, outside: true, ownedLog: true })
    .state,
);
assert.ok(transition("create-admission", { records: [] }).state);
assert.ok(
  transition("create-admission", { records: Array(256).fill({ status: "stopped" }) }).rejected,
);
assert.ok(
  transition("create-admission", { records: Array(64).fill({ status: "running" }) }).rejected,
);
assert.ok(transition("create-admission", { records: Array(63).fill({ status: "running" }) }).state);
const created = transition("create-record", {
  record: owned,
  info: { dev: 1, ino: 2, size: 12 },
  timeout: 5000,
}).state;
assert.equal(created.offset, 12);
assert.equal(created.deadline, 6000);
assert.equal(created.status, "running");
assert.equal(
  transition("create-record", { record: owned, info: { size: 12 }, from: "start" }).state.offset,
  0,
);
assert.equal(
  transition("create-record", { record: owned, info: { size: 12 } }).state.deadline,
  undefined,
);
assert.equal(transition("startup-failed").state.status, "failed");
assert.equal(transition("recover-needed", { records: [] }).needed, false);
assert.equal(transition("recover-needed", { records: [created] }).needed, true);
assert.equal(transition("service-admission", { inflight: true }).scan, false);
assert.equal(
  transition("service-admission", { inflight: false }, { supervised: {} }).supervised,
  true,
);
assert.equal(transition("service-admission", { inflight: false }).scan, true);
assert.equal(transition("grant-view").identity, "1:2");
assert.equal(transition("grant-view", { stop: true }).running, false);
assert.equal(transition("grant-view", {}, { ...initial(), status: "stopped" }).identity, undefined);
assert.equal(transition("grant-view", {}, { ...initial(), device: undefined }).identity, undefined);
assert.equal(transition("grant-view", {}, { leasing: true }).granting, false);
assert.equal(transition("grant-view", {}, { leasing: true, leaseLimited: true }).granting, true);
const maxTtl = 86400000;
assert.equal(transition("lease-initial-request", { maxTtl }).ttl, 14400000);
assert.equal(transition("lease-initial-request", { maxTtl }).lease, undefined);
assert.deepEqual(
  transition("lease-initial-request", { maxTtl, supported: true, timeout: 5000 }).lease,
  { ttl_ms: 5000 },
);
assert.equal(
  transition("lease-initial-request", { maxTtl, timeout: maxTtl * 2 }).grantExpiresAt,
  1000 + maxTtl,
);
assert.equal(transition("lease-initial-request", { maxTtl, serverMax: 2000 }).ttl, 2000);
for (const supported of [false, true]) {
  for (const outcome of [
    undefined,
    { status: "used" },
    { status: "granted", token: "token", lease_id: "id", expires_at: "expiry" },
    { status: "not_granted", reason: "target_changed" },
    { status: "not_granted", reason: "lease_limit" },
  ]) {
    const r = transition("lease-initial-result", { supported, outcome, ttl: 5000 }, {});
    assert.equal(r.state.leasing, supported || undefined);
    assert.equal(r.resetIdentity, supported && outcome?.reason === "target_changed");
    assert.equal(r.limited, supported && outcome?.reason === "lease_limit");
    assert.equal(r.state.lease?.token, supported ? outcome?.token : undefined);
  }
}
assert.equal(
  transition("lease-end", {}, { lease: { token: "token" }, relet: true }).token,
  "token",
);
assert.equal(
  transition("lease-end", {}, { lease: { token: "token" }, relet: true }).state.relet,
  undefined,
);
assert.equal(transition("lease-end").token, undefined);
for (const supervised of [false, true]) {
  assert.equal(
    transition(
      "scan-admission",
      { supervised },
      { ...created, supervised: supervised ? {} : undefined },
    ).scan,
    true,
  );
  assert.equal(
    transition("scan-admission", { supervised }, { ...created, version: 2 }).scan,
    false,
  );
  assert.equal(
    transition("scan-admission", { supervised }, { ...created, status: "stopped" }).scan,
    false,
  );
}
assert.equal(transition("log-open-error", { code: "ENOENT" }, { jobOutput: {} }).absent, true);
assert.equal(transition("log-open-error", { code: "ENOENT" }).absent, false);
assert.equal(transition("log-open-error", { code: "EACCES" }, { jobOutput: {} }).absent, false);
assert.ok(transition("log-stat", { regular: true, sameUser: true }).state);
assert.ok(transition("log-stat", { regular: false, sameUser: true }).rejected);
assert.ok(transition("log-stat", { regular: true, sameUser: false }).rejected);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 32, end: 100 }).bytes, 32);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 100 }).bytes, 64);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 100, end: 3 }).bytes, 3);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 0, end: 3 }).backlog, true);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 100, end: 0 }).backlog, false);
assert.equal(transition("read-plan", { maxBytes: 64, budget: 100 }, {}).known, false);
const chunk = { device: 1, inode: 2, size: 10, byteOffset: 0 };
for (const [action, fields, state] of [
  ["consume", {}, initial()],
  ["bind", {}, {}],
  ["rotate", { chunk: { ...chunk, inode: 3 } }, initial()],
  ["truncate", { chunk: { ...chunk, size: -1 } }, initial()],
  ["reject", { chunk: { ...chunk, byteOffset: 1 } }, initial()],
  [
    "relet",
    {
      asked: { ttl_ms: 1 },
      chunk: { ...chunk, lease: { status: "not_granted", reason: "target_changed" } },
    },
    initial(),
  ],
])
  assert.equal(transition("read-reply", { chunk, ...fields }, state).action, action);
for (const [action, fields, state] of [
  ["lease-refused", { code: "read_lease_expired" }, { ...initial(), leasing: true }],
  ["rotate", { code: "file_identity_changed" }, initial()],
  ["error", { code: "file_identity_changed" }, {}],
  ["error", { code: "read_lease_expired" }, initial()],
  ["denied", { denied: true }, initial()],
  ["error", {}, initial()],
])
  assert.equal(transition("read-failure", fields, state).action, action);
for (const [eof, length, budget, done, backlog] of [
  [true, 1, 0, true, false],
  [false, 0, 0, true, false],
  [false, 1, 0, true, true],
  [false, 1, 1, false, false],
]) {
  const r = transition("page-end", { eof, length, budget });
  assert.equal(r.done, done);
  assert.equal(r.backlog, backlog);
}
const source = { path: "original", jobOutput: { position: "position" } };
assert.equal(transition("source", {}, source).logPath, "original");
assert.equal(transition("source", {}, source).positionPath, "position");
assert.equal(
  transition("source", { handoff: true, retainedLog: "retained", retainedPosition: "rp" }, source)
    .logPath,
  "retained",
);
assert.equal(
  transition("source", { handoff: true, retainedPosition: "rp" }, source).positionPath,
  "rp",
);
for (const [currentExists, retainedExists, expected] of [
  [true, true, "c"],
  [false, true, "r"],
  [false, false, "c"],
])
  assert.equal(
    transition("position-source", { current: "c", retained: "r", currentExists, retainedExists })
      .path,
    expected,
  );
assert.deepEqual(transition("position", { absent: true }).position, { start: 0 });
for (const position of [
  null,
  {},
  { schemaVersion: 1, start: -1 },
  { schemaVersion: 1, start: 1.5 },
])
  assert.ok(transition("position", { position }).rejected);
const position = { schemaVersion: 1, start: 4, inode: 2, sourceInode: 3, size: 10 };
for (const inode of [2, 3])
  assert.deepEqual(transition("position", { position, inode, size: 10 }).position, position);
assert.equal(transition("position", { position, inode: 4, size: 10 }).position, undefined);
assert.equal(transition("position", { position, inode: 2, size: 11 }).position, undefined);
for (const status of ["completed", "failed", "cancelled", "lost"])
  assert.equal(transition("finish-observation", { result: { status } }).state.status, "completed");
assert.equal(
  transition("finish-observation", { result: { status: "running" } }).state.status,
  "running",
);
assert.equal(
  transition("finish-observation", { result: { status: "completed" }, backlog: true }).state.status,
  "running",
);
assert.equal(
  transition(
    "finish-observation",
    { result: { status: "completed" } },
    { ...initial(), status: "stopped" },
  ).state.status,
  "stopped",
);
const retainedState = { ...initial(), jobOutput: {}, resultPath: "worker/result" };
for (const reaped of [false, true]) {
  const r = transition("finish-observation", { reaped }, retainedState);
  assert.equal(r.state.events[0].status, reaped ? "reaped" : "lost");
}
for (const fields of [{ resultExists: true }, { metadataExists: true }])
  assert.equal(transition("finish-observation", fields, retainedState).state.status, "running");
assert.equal(transition("service-tick", { stop: true }, {}).stop, true);
assert.equal(
  transition("service-tick", { active: 1 }, { emptySince: 0 }).state.emptySince,
  undefined,
);
assert.equal(transition("service-tick", { active: 0 }, {}).state.emptySince, 1000);
assert.equal(
  transition("service-tick", { active: 0, now: 16000 }, { emptySince: 1000 }).stop,
  false,
);
assert.equal(
  transition("service-tick", { active: 0, now: 16001 }, { emptySince: 1000 }).stop,
  true,
);
assert.equal(transition("output-end-observation", { absent: true }, {}).end, 0);
assert.equal(
  transition("output-end-observation", { position: { start: 5 }, size: 12 }, {}).end,
  17,
);
let cursor = {};
for (let attempt = 1; attempt < 20; attempt++) {
  const r = transition("output-end-observation", {}, cursor);
  assert.equal(r.retry, true);
  assert.equal(r.state.endAttempts, attempt);
  cursor = r.state;
}
assert.ok(transition("output-end-observation", {}, cursor).rejected);
assert.equal(
  transition("output-end-observation", { position: { start: 0 }, size: 5 }, cursor).end,
  5,
);
assert.equal(
  transition(
    "lease-initial-result",
    { supported: true, outcome: { status: "granted" }, ttl: 5000 },
    {},
  ).state.lease,
  undefined,
);
for (const code of [
  "read_lease_invalid",
  "read_lease_expired",
  "read_lease_mismatch",
  "read_lease_policy_changed",
])
  assert.equal(
    transition("read-failure", { code }, { ...initial(), leasing: true }).action,
    "lease-refused",
  );
assert.equal(
  transition("read-error", { supervised: true, status: 409, message: "conflict" }).state.conflicts,
  1,
);
assert.equal(
  transition("initial-source", { jobOutput: true, supervisor: true }).source,
  "job-output",
);
assert.equal(transition("initial-source", { jobOutput: true }).locateEnd, true);
assert.equal(transition("initial-source", { jobOutput: true, from: "start" }).locateEnd, false);
assert.equal(transition("initial-source", { supervisor: true }).source, "supervised");
assert.equal(transition("initial-source", {}).source, "native");
assert.equal(transition("read-failure", { code: "read_lease_mismatch" }).mismatch, true);
assert.equal(transition("read-failure", { code: "read_lease_expired" }).mismatch, false);
assert.equal(transition("read-failure", {}, { leasing: true }).relet, true);
assert.equal(transition("read-failure").relet, false);
assert.equal(transition("lease-cleanup", {}, { supervised: {}, status: "stopped" }).cleanup, true);
assert.equal(transition("lease-cleanup", {}, { supervised: {}, status: "running" }).cleanup, false);
assert.equal(transition("lease-cleanup", {}, { status: "stopped" }).cleanup, false);
console.log("watch machine tests passed");
