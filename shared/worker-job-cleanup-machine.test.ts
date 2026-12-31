import assert from "node:assert/strict";
import { test } from "node:test";
import type { JobRecord } from "../background-job/types.ts";
import {
  initial,
  step,
  requireCleanup,
  type State,
  type Event,
} from "./worker-job-cleanup-machine.ts";

const session = () => initial("session", "worker");
const environment = () => initial("environment", "worker");
const job = (id = "one", metadata = {}, status = "completed", result: unknown = { status }) =>
  ({ metadata: { id, sessionId: "worker", ...metadata }, status, result }) as JobRecord;
const inventory = (mode: "reap" | "dead" | "discard" | "active", records = [job()]) =>
  requireCleanup(step(session(), { type: "inventory", mode, records }));
function accepts(state: State, event: Event, effect?: string) {
  const before = structuredClone(state);
  const observation = structuredClone(event);
  const decision = requireCleanup(step(state, event));
  assert.deepEqual(state, before);
  assert.deepEqual(event, observation);
  if (effect) assert.equal(decision.effect, effect);
  return decision.state;
}
function rejects(state: State, event: Event, blocked = false) {
  const decision = step(state, event);
  assert.equal(decision.accepted, false);
  assert.equal(decision.effect, "none");
  assert.equal(decision.state.phase, blocked ? "cleanup-blocked" : state.phase);
  assert.throws(() => requireCleanup(decision));
}

test("admission drains routine work, refuses new reads and operations, then seals", () => {
  let state = initial("admission");
  accepts(state, { type: "available" });
  state = accepts(state, { type: "enter", id: "read", routine: false }, "enter");
  state = accepts(state, { type: "enter", id: "poll", routine: true });
  rejects(state, { type: "enter", id: "poll", routine: true });
  const prepared = step(state, { type: "prepare" });
  assert.deepEqual(prepared.ids, ["poll"]);
  state = prepared.state;
  assert.equal(state.phase, "draining");
  rejects(state, { type: "available" });
  rejects(state, { type: "prepare" });
  rejects(state, { type: "enter", id: "new", routine: false });
  rejects(state, { type: "cleanup-complete" });
  accepts(state, { type: "drain" }, "wait-idle");
  rejects(state, { type: "seal" });
  state = accepts(state, { type: "leave", id: "poll" }, "continue");
  state = accepts(state, { type: "leave", id: "read" }, "idle");
  rejects(state, { type: "leave", id: "read" });
  accepts(state, { type: "drain" }, "cleanup");
  state = accepts(state, { type: "cleanup-complete" }, "reserved");
  assert.equal(state.phase, "cleanup-proven");
  state = accepts(state, { type: "seal" }, "sealed");
  rejects(state, { type: "failed" });
  state = accepts(state, { type: "release" }, "release");
  rejects(state, { type: "release" });
  rejects(state, { type: "failed" });
});

test("failed cleanup reopens admission and keeps running operations", () => {
  let state = accepts(initial("admission"), { type: "enter", id: "slow", routine: true });
  state = accepts(state, { type: "prepare" });
  state = accepts(state, { type: "failed" }, "blocked");
  assert.equal(state.phase, "cleanup-blocked");
  state = accepts(state, { type: "release" });
  assert.deepEqual(state.operations, ["slow"]);
  state = accepts(state, { type: "leave", id: "slow" }, "idle");
  state = accepts(state, { type: "prepare" });
  state = accepts(state, { type: "cleanup-complete" });
  accepts(state, { type: "release" });
});

test("inventory admits only terminal non-adopted jobs and keeps exact session identity", () => {
  accepts(session(), { type: "metadata", metadata: job().metadata }, "read-record");
  accepts(session(), { type: "metadata" }, "skip");
  accepts(
    session(),
    { type: "metadata", metadata: job("foreign", { sessionId: "other" }).metadata },
    "skip",
  );
  accepts(session(), { type: "record", record: job(), adoptedAllowed: true });
  for (const record of [
    job("foreign", { sessionId: "other" }),
    job("pane", { pane: {} }),
    job("observed", { observed: {} }),
  ]) {
    rejects(session(), { type: "record", record, adoptedAllowed: false }, true);
  }
  for (const record of [
    job("starting", {}, "starting"),
    job("running", {}, "running"),
    job("no-result", {}, "lost", undefined),
    job("pane", { pane: {} }, "running", undefined),
    job("observed", { observed: {} }, "running", undefined),
  ]) {
    // Passing undefined invokes the fixture default, so remove the result explicitly.
    if (record.metadata.id === "no-result") delete record.result;
    rejects(session(), { type: "inventory", mode: "reap", records: [job(), record] }, true);
  }
  rejects(
    session(),
    {
      type: "inventory",
      mode: "reap",
      records: [job("foreign", { sessionId: "worker-next-epoch" })],
    },
    true,
  );
  const decision = inventory("reap", [job("one"), job("two")]);
  assert.deepEqual(decision.ids, ["one", "two"]);
  assert.equal(decision.state.phase, "draining");
  assert.equal(decision.state.evidenceSaved, false);
  assert.deepEqual(inventory("reap", []).ids, []);
  rejects(session(), { type: "evidence-saved" });
  rejects(session(), { type: "final-inventory", ids: [] });
  rejects(decision.state, { type: "final-inventory", ids: [] });
  rejects(decision.state, { type: "evidence-saved" });
  let state = accepts(decision.state, { type: "publish-evidence" }, "preserve");
  rejects(state, { type: "publish-evidence" });
  state = accepts(state, { type: "evidence-saved" }, "reap-records");
  rejects(state, { type: "evidence-saved" });
  rejects(state, { type: "final-inventory", ids: ["late-job"] }, true);
  state = accepts(state, { type: "final-inventory", ids: [] }, "publish-cleanup-proof");
  state = accepts(state, { type: "seal" });
  assert.equal(state.phase, "sealed");
  rejects(state, { type: "inventory", mode: "reap", records: [] });
});

test("blocked inventory messages stay bounded without changing the full inventory decision", () => {
  const records = Array.from({ length: 102 }, (_, i) => job(String(i), { pane: {} }, "running"));
  const result = step(session(), { type: "inventory", mode: "reap", records });
  assert.equal(result.accepted, false);
  assert.ok(result.reason!.length < 1000);
});

test("evidence snapshots keep a bounded UTF-8 tail before publication and removal", () => {
  let state = inventory("reap").state;
  const snapshot = {
    type: "snapshot" as const,
    record: job(),
    output: { text: "€".repeat(10_000), truncated: false },
    retrievedAt: { at: 1 },
  };
  state = accepts(state, snapshot, "snapshot");
  const saved = state.evidence.jobs[0] as any;
  assert.equal(saved.output.includes("�"), false);
  assert.equal(saved.outputTruncated, true);
  assert.ok(Buffer.byteLength(saved.output) <= 16 * 1024);
  assert.equal(saved.metadata.sessionId, "worker");
  assert.deepEqual(saved.retrievedAt, { at: 1 });
  for (let i = 0; i < 20; i++) state = accepts(state, snapshot);
  assert.ok(state.remainingBytes >= 0);
  assert.ok(
    state.evidence.jobs.reduce((n, job: any) => n + Buffer.byteLength(job.output), 0) <= 256 * 1024,
  );
  state = accepts(state, { ...snapshot, output: { text: "", truncated: true } });
  assert.equal((state.evidence.jobs.at(-1) as any).outputTruncated, true);
  rejects(state, { ...snapshot, record: job("foreign", { sessionId: "foreign" }) }, true);
  state = accepts(state, { type: "publish-evidence" });
  rejects(state, snapshot);
  rejects(session(), { type: "publish-evidence" });
});

test("dead-session preflight requires positive death and preserves unknown facts", () => {
  rejects(
    session(),
    {
      type: "inventory",
      mode: "dead",
      records: [job("one"), job("live")],
      owners: { one: "dead", live: "live" },
    },
    true,
  );
  accepts(session(), {
    type: "inventory",
    mode: "dead",
    records: [job()],
    owners: { one: "dead" },
  });
  for (const owner of [undefined, "absent", "unknown", "live"] as const) {
    const owners = owner === undefined ? {} : { one: owner };
    rejects(session(), { type: "inventory", mode: "dead", records: [job()], owners }, true);
  }
  for (const owner of ["dead", "absent", "unknown"] as const)
    accepts(session(), {
      type: "inventory",
      mode: "discard",
      records: [job()],
      owners: { one: owner },
    });
  rejects(
    session(),
    {
      type: "inventory",
      mode: "discard",
      records: [job("one"), job("live")],
      owners: { one: "dead", live: "live" },
    },
    true,
  );
  for (const record of [
    job("pane", { pane: {} }, "running", undefined),
    job("observed", { observed: {} }, "running", undefined),
  ])
    rejects(session(), { type: "inventory", mode: "dead", records: [job(), record] }, true);
  // A finished adopted job blocks neither: reap preserves its evidence and drops its record.
  for (const record of [job("pane", { pane: {} }), job("observed", { observed: {} }, "lost")]) {
    accepts(session(), { type: "inventory", mode: "reap", records: [job(), record] }, "preserve");
    const dead = accepts(
      session(),
      { type: "inventory", mode: "dead", records: [job(), record], owners: { one: "dead" } },
      "cancel-dead",
    );
    accepts(dead, { type: "dead-record", record, owner: "absent" }, "skip");
  }
  const state = requireCleanup(
    step(session(), {
      type: "inventory",
      mode: "dead",
      records: [job()],
      owners: { one: "dead" },
    }),
  ).state;
  accepts(state, { type: "dead-record", owner: "absent" }, "skip");
  accepts(state, { type: "dead-record", record: job(), owner: "dead" }, "cancel");
  for (const owner of ["live", "absent", "unknown"] as const)
    rejects(state, { type: "dead-record", record: job(), owner }, true);
  for (const record of [
    job("pane", { pane: {} }, "running", undefined),
    job("observed", { observed: {} }, "running", undefined),
    job("foreign", { sessionId: "foreign" }),
  ])
    rejects(state, { type: "dead-record", record, owner: "dead" }, true);
  rejects(
    state,
    {
      type: "dead-record",
      record: job("adopted", { observed: {} }, "running", undefined),
      owner: "dead",
    },
    true,
  );
  rejects(state, { type: "evidence-saved" });
});

test("confirmed adoption cleanup discards only records and read leases", () => {
  const records = [job(), job("pane", { pane: {} }), job("observed", { observed: {} })];
  const decision = inventory("discard", records);
  assert.deepEqual(decision.ids, ["pane", "observed"]);
  rejects(decision.state, { type: "discard-record", record: records[1] });
  rejects(decision.state, { type: "confirmed-discard", confirmed: false }, true);
  const state = accepts(
    decision.state,
    { type: "confirmed-discard", confirmed: true },
    "discard-records",
  );
  accepts(state, { type: "discard-record", record: records[1] }, "discard-record");
  accepts(state, { type: "discard-record", record: records[2] }, "end-lease-discard-record");
  accepts(state, { type: "discard-record", record: records[0] }, "skip");
  accepts(state, { type: "discard-record" }, "skip");
  rejects(state, { type: "dead-record", record: records[0], owner: "dead" });
});

test("child cleanup never stops adopted jobs and stays inside the child", () => {
  const child = (id: string, metadata = {}, status = "completed") =>
    job(id, { childId: "child", ...metadata }, status, status === "completed" ? { status } : null);
  const records = [
    child("done"),
    child("running", {}, "running"),
    child("pane", { pane: {} }, "running"),
    child("observed", { observed: {} }, "running"),
  ];
  const event = { type: "inventory", mode: "child", records, childId: "child" } as const;
  rejects(session(), { type: "inventory", mode: "child", records });
  rejects(session(), event, true);
  rejects(session(), { ...event, records: [...records, job("other", { childId: "x" })] }, true);
  const decision = requireCleanup(step(session(), { ...event, keepAdopted: true }));
  assert.equal(decision.effect, "cancel-child");
  assert.deepEqual(decision.ids, ["done", "running"]);
  accepts(decision.state, { type: "child-record", record: records[0] }, "reap");
  accepts(decision.state, { type: "child-record", record: records[1] }, "cancel-reap");
  accepts(decision.state, { type: "child-record" }, "skip");
  rejects(decision.state, { type: "child-record", record: records[2] }, true);
  rejects(decision.state, { type: "child-record", record: job("done") }, true);
  // Confirmed discard of a child's adopted records also stays inside the child.
  const discard = requireCleanup(step(session(), { ...event, mode: "discard" }));
  assert.deepEqual(discard.ids, ["pane", "observed"]);
  const confirmed = accepts(
    discard.state,
    { type: "confirmed-discard", confirmed: true },
    "discard-records",
  );
  accepts(confirmed, { type: "discard-record", record: records[2] }, "discard-record");
  rejects(confirmed, { type: "discard-record", record: job("pane", { pane: {} }) }, true);
});

test("active cancellation excludes foreign, adopted and infrastructure jobs", () => {
  const running = job("active", {}, "running", null);
  const records = [
    running,
    job("starting", {}, "starting", null),
    job(),
    ...[
      { sessionId: "foreign" },
      { observed: {} },
      { pane: {} },
      { infrastructure: true },
      { verification: true },
    ].map((metadata, i) => job(String(i), metadata, "running", null)),
  ];
  const decision = inventory("active", records);
  assert.deepEqual(decision.ids, ["active", "starting"]);
  const state = decision.state;
  accepts(state, { type: "active-record", record: running, expected: running }, "cancel");
  for (const status of ["cancelled", "completed", "failed"]) {
    const record = job("active", {}, status);
    accepts(state, { type: "active-record", record, expected: running }, "skip");
    accepts(
      state,
      { type: "cancelled-record", record },
      status === "cancelled" ? "count-cancelled" : "continue",
    );
  }
  for (const record of records.slice(3))
    rejects(state, { type: "active-record", record, expected: running });
  rejects(state, {
    type: "active-record",
    record: job("active", { ownerToken: "new" }),
    expected: running,
  });
  rejects(state, { type: "active-record", record: job("active", {}, "lost"), expected: running });
  rejects(state, { type: "cancelled-record", record: running });
  rejects(state, {
    type: "cancelled-record",
    record: job("active", {}, "completed", { status: "failed" }),
  });
});

test("watch cleanup keeps controller and supervisor identity exact", () => {
  const state = environment();
  accepts(state, { type: "watches", watches: [] }, "stop-watch-runners");
  accepts(state, { type: "watches", watches: [{ watch_id: "done", status: "completed" }] });
  rejects(state, { type: "watches", watches: [{ watch_id: "live", status: "running" }] }, true);
  const metadata = job("runner", {
    infrastructure: true,
    name: "Persistent log watch service",
    ownerPid: 12,
    ownerToken: "token",
    supervised: { sessionId: "supervisor-one" },
  }).metadata;
  const event = {
    type: "watch-candidate" as const,
    metadata,
    controllerPid: 12,
    controllerToken: "token",
    owner: "live" as const,
  };
  accepts(state, event, "inspect-runner");
  for (const owner of ["live", "unknown", "absent", "dead", "unchecked"] as const)
    accepts(
      state,
      { ...event, controllerToken: "next", owner },
      owner === "dead" ? "inspect-runner" : owner === "unchecked" ? "probe-owner" : "skip",
    );
  for (const changed of [
    undefined,
    { ...metadata, sessionId: "foreign" },
    { ...metadata, infrastructure: false },
    { ...metadata, name: "other" },
  ])
    accepts(state, { ...event, metadata: changed }, "skip");
  accepts(state, { type: "watch-record", metadata, expected: metadata }, "cleanup-runner");
  accepts(state, { type: "watch-record", metadata, expected: metadata, launch: false }, "skip");
  accepts(state, { type: "watch-record", expected: metadata }, "skip");
  for (const changed of [
    { ...metadata, ownerToken: "next" },
    { ...metadata, supervised: { sessionId: "supervisor-two" } },
  ])
    rejects(state, { type: "watch-record", metadata: changed, expected: metadata }, true);
});

test("legacy stopped-job projections go through the same reducer predicate", () => {
  for (const status of ["completed", "cancelled", "failed"])
    accepts(
      environment(),
      { type: "stopped", record: { status, result: { status } } },
      "confirmed",
    );
  for (const record of [
    { status: "running" },
    { status: "lost", result: { status: "lost" } },
    { status: "completed", result: { status: "failed" } },
  ])
    accepts(environment(), { type: "stopped", record }, "skip");
});

test("cleanup admission observes deadline and exact current controller context", () => {
  const event = {
    type: "service" as const,
    expired: false,
    sameContext: true,
    currentSession: "worker",
  };
  accepts(environment(), event);
  for (const patch of [{ expired: true }, { sameContext: false }, { currentSession: "other" }])
    rejects(environment(), { ...event, ...patch });
});

test("leftover signals use exact inherited worker identity, never cwd", () => {
  const childId = "subagent-child-0123456789abcdef01234567";
  const environ = `X=1\0PI_SUBAGENT_ID=${childId}\0Y=2\0`;
  const event = {
    type: "leftovers" as const,
    childId,
    stop: true,
    currentPid: 10,
    processes: [
      { pid: "11", owned: true, environ },
      { pid: "12", owned: true, environ: `PI_SUBAGENT_ID=${childId}\0` },
      { pid: "10", owned: true, environ },
      { pid: "13", owned: false, environ },
      { pid: "14", owned: true },
      { pid: "dir", owned: true, environ },
      { pid: "15", owned: true, environ: `PI_SUBAGENT_ID=${childId}-other\0` },
      { pid: "16", owned: true, environ: `NOT_PI_SUBAGENT_ID=${childId}\0` },
    ],
  };
  assert.deepEqual(step(environment(), event).pids, [11, 12]);
  assert.deepEqual(step(environment(), { ...event, stop: false }).pids, [11, 12]);
  accepts(environment(), { ...event, childId: "bad" }, "skip");
  assert.deepEqual(step(environment(), { ...event, childId: "bad" }).pids, []);
});
