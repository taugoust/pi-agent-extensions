import assert from "node:assert/strict";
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
console.log("watch machine tests passed");
