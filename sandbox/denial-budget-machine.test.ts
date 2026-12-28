import assert from "node:assert/strict";
import {
  initialState,
  MAX_AUDIT_BYTES,
  MAX_AUDIT_LINE_BYTES,
  step,
  type Event,
  type State,
  type UnattendedDenialState,
} from "./denial-budget-machine.js";

const sessionId = "session-00000000-0000-0000-0000-000000000001";
const auditFile = "/opaque/worker-worktree/audit.jsonl";
function run(state: State, event: Event) {
  const before = structuredClone(state);
  const observed = structuredClone(event);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(structuredClone(event), observed);
  return result;
}
function restored() {
  return run(initialState(), { type: "restore", sessionId, auditFile }).state.budget!;
}
function monitoring(overrides: Partial<UnattendedDenialState> = {}) {
  return initialState({ ...restored(), ...overrides });
}
function record(id: string, outcome = "policy_denial", overrides = {}) {
  return JSON.stringify({
    id,
    type: "net_egress_outcome",
    session_id: sessionId,
    command_id: "command-exact",
    remote: "example.test:443",
    policy: { message: "policy reason", rule: "rule-exact" },
    fields: { outcome_class: outcome },
    ...overrides,
  });
}
const chunk = (state: State, text: string) =>
  run(state, { type: "audit-chunk", bytes: Buffer.from(text) });
const effectTypes = (result: ReturnType<typeof step>) =>
  result.effects.map((effect) => effect.type);

assert.deepEqual(restored(), {
  version: 1,
  sessionId,
  auditFile,
  device: 0,
  inode: 0,
  offset: 0,
  recentEventIds: [],
  totalDenials: 0,
  consecutiveDenials: 0,
  stopped: false,
});
// Unknown versions start fresh. Matching v1 restores exact counters and bounded string IDs.
assert.deepEqual(
  run(initialState(), { type: "restore", sessionId, auditFile, restored: { version: 2 } as any })
    .state.budget,
  restored(),
);
const saved = {
  ...restored(),
  device: 9,
  inode: 10,
  offset: MAX_AUDIT_BYTES,
  totalDenials: 20,
  consecutiveDenials: 3,
  stopped: true,
  recentEventIds: [null, ...Array.from({ length: 300 }, (_, i) => String(i))] as any,
};
let result = run(initialState(), { type: "restore", sessionId, auditFile, restored: saved });
assert.equal(result.state.budget!.stopped, true);
assert.equal(result.state.budget!.recentEventIds.length, 256);
assert.equal(result.state.budget!.recentEventIds[0], "44");
for (const mismatch of [{ sessionId: "other" }, { auditFile: "/other" }])
  assert.ok(
    run(initialState(), {
      type: "restore",
      sessionId,
      auditFile,
      restored: { ...saved, ...mismatch },
    }).rejection,
  );
for (const invalid of [
  { totalDenials: -1 },
  { totalDenials: 21 },
  { totalDenials: 0.1 },
  { consecutiveDenials: -1 },
  { consecutiveDenials: 4 },
  { consecutiveDenials: NaN },
  { offset: -1 },
  { offset: MAX_AUDIT_BYTES + 1 },
  { offset: Infinity },
  { device: -1 },
  { device: 0.1 },
  { inode: -1 },
  { inode: NaN },
  { recentEventIds: undefined },
])
  assert.ok(
    run(initialState(), {
      type: "restore",
      sessionId,
      auditFile,
      restored: { ...saved, ...invalid },
    }).rejection,
  );

assert.deepEqual(
  effectTypes(run(initialState(), { type: "binding", enabled: false, sessionId, auditFile })),
  [],
);
assert.deepEqual(
  effectTypes(run(initialState(), { type: "binding", enabled: true, sessionId, auditFile })),
  ["restore"],
);
for (const binding of [
  { sessionId: "", auditFile: "" },
  { sessionId, auditFile: "relative" },
  { sessionId: "other", auditFile },
]) {
  result = run(initialState(), { type: "binding", enabled: true, ...binding });
  assert.deepEqual(effectTypes(result), ["missing-binding"]);
  assert.equal(result.state.budget!.stopped, true);
  assert.equal(result.state.budget!.sessionId, binding.sessionId || "unbound");
}

// Identity rotation resets only the cursor and audit-ID window, not the budget.
const cursor = monitoring({
  device: 1,
  inode: 2,
  offset: 50,
  totalDenials: 2,
  recentEventIds: ["old"],
});
result = run(cursor, { type: "audit-opened", device: 1, inode: 2, size: 50 });
assert.deepEqual(result.effects, []);
result = run(cursor, { type: "audit-opened", device: 1, inode: 2, size: 70 });
assert.deepEqual(result.effects, [{ type: "read", start: 50, length: 20 }]);
assert.ok(run(cursor, { type: "audit-opened", device: 1, inode: 2, size: 49 }).rejection);
for (const identity of [
  { device: 2, inode: 2 },
  { device: 1, inode: 3 },
]) {
  result = run(cursor, { type: "audit-opened", ...identity, size: 12 });
  assert.deepEqual(result.effects, [{ type: "read", start: 0, length: 12 }]);
  assert.deepEqual(result.state.budget!.recentEventIds, []);
  assert.equal(result.state.budget!.totalDenials, 2);
}

result = chunk(monitoring(), record("a") + "\n" + record("a") + "\n");
assert.equal(result.events.length, 1);
assert.equal(result.events[0].commandId, "command-exact");
assert.equal(result.state.budget!.totalDenials, 1);
assert.equal(result.state.budget!.consecutiveDenials, 1);
assert.equal(result.state.budget!.offset, Buffer.byteLength(record("a") + "\n") * 2);
result = chunk(result.state, record("success", "success") + "\n");
assert.equal(result.state.budget!.totalDenials, 1);
assert.equal(result.state.budget!.consecutiveDenials, 0);
const malformed =
  [
    "",
    "not json",
    "[]",
    "null",
    record("other", "failure"),
    record("wrong", "success", { session_id: "other" }),
    record("wrong-type", "success", { type: "net_connect" }),
    record("", "success"),
    record("missing", "success", { policy: null }),
    record("missing", "success", { fields: [] }),
  ].join("\n") + "\n";
assert.deepEqual(chunk(monitoring(), malformed).events, []);
const fallback = chunk(
  monitoring(),
  record("fallback", "policy_denial", {
    command_id: " ",
    remote: " ",
    domain: "domain.test",
    policy: {},
    fields: { outcome_class: "policy_denial", proxy_error: "proxy reason" },
  }) + "\n",
);
assert.equal(fallback.events[0].commandId, undefined);
assert.equal(fallback.events[0].target, "domain.test");
assert.equal(fallback.events[0].reason, "proxy reason");
const window =
  Array.from({ length: 257 }, (_, i) => record(`allow-${i}`, "success")).join("\n") + "\n";
result = chunk(monitoring(), window);
assert.equal(result.state.budget!.recentEventIds.length, 256);
assert.equal(result.state.budget!.recentEventIds[0], "allow-1");
assert.equal(chunk(result.state, record("allow-0", "success") + "\n").events.length, 1);

// Partial tails are reread, not buffered or counted. Oversized records reject without advancing.
assert.equal(chunk(monitoring(), record("tail")).state.budget!.offset, 0);
result = chunk(monitoring(), record("first") + "\n" + record("tail"));
assert.equal(result.events.length, 1);
assert.equal(result.state.budget!.offset, Buffer.byteLength(record("first") + "\n"));
assert.equal(chunk(monitoring(), "x".repeat(MAX_AUDIT_LINE_BYTES)).rejection, undefined);
assert.ok(chunk(monitoring(), "x".repeat(MAX_AUDIT_LINE_BYTES + 1)).rejection);
assert.ok(chunk(monitoring(), "x".repeat(MAX_AUDIT_LINE_BYTES + 1) + "\n").rejection);
result = chunk(
  monitoring(),
  record("count-before-error") + "\n" + "x".repeat(MAX_AUDIT_LINE_BYTES + 1) + "\n",
);
assert.ok(result.rejection);
assert.equal(result.state.budget!.totalDenials, 1);
assert.equal(result.state.budget!.offset, 0);

let state = monitoring();
for (let i = 0; i < 3; i++) {
  result = run(state, { type: "local-denial", id: String(i) });
  assert.equal(result.counted, true);
  state = result.state;
}
assert.equal(state.budget!.stopped, true);
assert.equal(run(state, { type: "local-denial", id: "later" }).counted, false);
assert.equal(
  run(monitoring({ recentEventIds: ["duplicate"] }), { type: "local-denial", id: "duplicate" })
    .counted,
  false,
);
result = chunk(monitoring({ totalDenials: 19 }), record("total") + "\n");
assert.equal(result.state.budget!.stopped, true);
// A complete audit batch still counts after the threshold and an allow never re-enables it.
result = chunk(
  monitoring(),
  [record("1"), record("2"), record("3"), record("4"), record("ok", "success")].join("\n") + "\n",
);
assert.equal(result.state.budget!.totalDenials, 4);
assert.equal(result.state.budget!.consecutiveDenials, 0);
assert.equal(result.state.budget!.stopped, true);

assert.deepEqual(effectTypes(run(monitoring(), { type: "poll" })), ["poll"]);
assert.deepEqual(effectTypes(run(monitoring({ stopped: true }), { type: "poll" })), []);
const denial = { id: "host", decision: "deny" as const, reason: "host reason" };
for (const initial of [true, false]) {
  const before = restored();
  result = run(monitoring(), { type: "audit-result", before, budget: before, events: [], initial });
  assert.deepEqual(result.effects, []);
  result = run(monitoring(), {
    type: "audit-result",
    before,
    budget: { ...before, offset: 1, stopped: true },
    events: [denial, { id: "ok", decision: "allow" }],
    initial,
  });
  assert.deepEqual(effectTypes(result), ["persist", "stop"]);
  assert.deepEqual(result.state.pendingDenials, [denial]);
  result = run(monitoring(), {
    type: "audit-result",
    before,
    budget: { ...before, inode: 4 },
    events: [],
    initial,
  });
  assert.deepEqual(effectTypes(result), initial ? [] : ["persist"]);
}
result = run(monitoring(), { type: "unavailable" });
assert.equal(result.state.budget!.stopped, true);
assert.deepEqual(effectTypes(result), ["persist", "stop"]);
let stopped = { ...result.state, pendingDenials: [denial] };
assert.deepEqual(run(stopped, { type: "report", enabled: false, reasons: [] }).effects, []);
assert.deepEqual(run(monitoring(), { type: "report", enabled: true, reasons: [] }).effects, []);
result = run(stopped, { type: "report", enabled: true, reasons: ["host reason", "local reason"] });
assert.deepEqual(result.effects, [
  {
    type: "report",
    reasons: ["host reason", "local reason"],
    budget: result.state.budget,
  },
]);
assert.deepEqual(run(result.state, { type: "report", enabled: true, reasons: [] }).effects, []);

result = run(monitoring(), { type: "tool-result", toolCallId: "call", localReason: "denied" });
assert.deepEqual(effectTypes(result), ["persist"]);
assert.equal(result.state.budget!.totalDenials, 1);
assert.deepEqual(
  run(result.state, { type: "tool-result", toolCallId: "call", localReason: "denied" }).effects,
  [],
);
assert.deepEqual(
  run(result.state, { type: "tool-end", toolCallId: "call", isError: true, localReason: "denied" })
    .effects,
  [],
);
assert.deepEqual(run(monitoring(), { type: "tool-result", toolCallId: "ok" }).effects, []);
result = run(
  { ...monitoring(), pendingDenials: [denial] },
  { type: "tool-result", toolCallId: "call", localReason: "denied" },
);
assert.deepEqual(effectTypes(result), ["host-denials"]);
assert.equal(result.state.budget!.totalDenials, 0);
assert.deepEqual(result.state.pendingDenials, []);
result = run(monitoring({ consecutiveDenials: 2 }), {
  type: "tool-result",
  toolCallId: "last",
  localReason: "denied",
});
assert.deepEqual(effectTypes(result), ["persist", "escalation"]);
assert.deepEqual(
  effectTypes(
    run(result.state, { type: "tool-result", toolCallId: "later", localReason: "denied" }),
  ),
  ["escalation"],
);
for (const ignored of [
  { durationMs: 1, isError: true, localReason: "denied" },
  { isError: false, localReason: "denied" },
  { isError: true },
])
  assert.deepEqual(
    run(monitoring(), { type: "tool-end", toolCallId: "call", ...ignored }).effects,
    [],
  );
result = run(monitoring(), {
  type: "tool-end",
  toolCallId: "call",
  isError: true,
  localReason: "denied",
});
assert.deepEqual(effectTypes(result), ["persist"]);
assert.deepEqual(
  run(result.state, { type: "tool-end", toolCallId: "call", isError: true, localReason: "denied" })
    .effects,
  [],
);
result = run(monitoring({ consecutiveDenials: 2 }), {
  type: "tool-end",
  toolCallId: "last",
  isError: true,
  localReason: "denied",
});
assert.deepEqual(effectTypes(result), ["persist", "stop"]);
assert.deepEqual(
  run(result.state, { type: "tool-end", toolCallId: "later", isError: true, localReason: "denied" })
    .effects,
  [],
);

// All observation events without an attached budget are inert.
for (const event of [
  { type: "audit-opened", device: 1, inode: 2, size: 5 },
  { type: "audit-chunk", bytes: Buffer.from("{}\n") },
  { type: "local-denial", id: "local" },
  { type: "poll" },
  { type: "unavailable" },
  { type: "report", enabled: true, reasons: [] },
  { type: "tool-result", toolCallId: "call", localReason: "denied" },
  { type: "tool-end", toolCallId: "call", isError: true, localReason: "denied" },
] as Event[]) {
  result = run(initialState(), event);
  assert.deepEqual(result.effects, []);
  assert.equal(result.state.budget, undefined);
}
console.log("denial budget machine checks passed");
