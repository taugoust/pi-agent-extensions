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
console.log("watch machine tests passed");
