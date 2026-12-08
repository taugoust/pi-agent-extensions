import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type Effect } from "./worker-evidence-machine.ts";
import {
  initialWorkerState,
  initialWorkerTurnControl,
  type WorkerTurnState,
} from "./worker-turn-machine.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";
import type { TaskOutcome } from "./outcome.ts";

const state = (): WorkerTurnState => ({
  durable: initialWorkerState(),
  control: initialWorkerTurnControl(),
});
function apply(s: WorkerTurnState, e: Event, accepted = true) {
  const before = structuredClone(s),
    observed = structuredClone(e);
  const r = step(s, e);
  assert.deepEqual(s, before);
  assert.deepEqual(e, observed);
  assert.equal(r.accepted, accepted, r.reason);
  return r;
}
function effect<T extends Effect["type"]>(s: WorkerTurnState, e: Event, type: T) {
  const value = apply(s, e).effects.find((value) => value.type === type);
  assert.ok(value);
  return value as Extract<Effect, { type: T }>;
}
const id = (n: number) => `job-${n.toString(16).padStart(24, "0")}`;
const assistant = (content: any, stopReason = "stop") => ({ content, stopReason });
const report = (content: any, stopReason = "stop") => ({
  assistant: assistant(content, stopReason),
});
const bool = (s: WorkerTurnState, e: Event) => effect(s, e, "boolean").value;

for (const readable of [true, false]) {
  for (const content of [
    "",
    "  ",
    "answer",
    [{ type: "text", text: "answer" }],
    [{ type: "image" }],
    [{ type: "text", text: 42 }],
    undefined,
  ]) {
    for (const stopReason of ["stop", "toolUse", "error", "aborted"]) {
      test(`substantive report ${readable} ${JSON.stringify(content)} ${stopReason}`, () => {
        const s = state();
        s.durable.lastReport = "/retained/report";
        const e: Event = {
          type: "substantive-report",
          prior: report(content, stopReason),
          readable,
        };
        const expected =
          readable &&
          stopReason === "stop" &&
          ((typeof content === "string" && !!content.trim()) ||
            (Array.isArray(content) && content[0]?.type === "text"));
        assert.equal(bool(s, e), expected);
        s.durable.reportOutcome = "/retained/outcome";
        assert.equal(bool(s, e), readable);
        s.durable.lastReport = undefined;
        assert.equal(bool(s, e), false);
      });
    }
  }
}
test("unreadable and null prior reports do not become substantive without an outcome", () => {
  const s = state();
  s.durable.lastReport = "/report";
  assert.equal(bool(s, { type: "substantive-report", prior: null, readable: true }), false);
  assert.equal(
    bool(s, {
      type: "substantive-report",
      prior: report([{ type: "text", text: { toString: null } }]),
      readable: true,
    }),
    false,
  );
  s.durable.reportOutcome = "/outcome";
  assert.equal(bool(s, { type: "substantive-report", prior: null, readable: true }), true);
});
for (const configured of [false, true])
  for (const delivered of [false, true]) {
    for (const input of [report("answer"), ["array"], "plain", null]) {
      test(`verification shaping ${configured} ${delivered} ${JSON.stringify(input)}`, () => {
        const s = state();
        const r = effect(s, { type: "settlement", report: input, configured, delivered }, "report");
        assert.deepEqual(
          r.report,
          configured && delivered
            ? {
                ...(input && typeof input === "object" && !Array.isArray(input)
                  ? input
                  : { report: input }),
                runtimeVerification: undefined,
              }
            : input,
        );
        assert.equal(r.waiting, false);
      });
    }
  }
for (const activeJobs of [0, 1])
  for (const waiting of [false, true]) {
    test(`settlement wait projection ${activeJobs} ${waiting}`, () => {
      const s = state();
      s.durable.waitingJobIds = waiting ? [id(1)] : undefined;
      assert.equal(
        effect(
          s,
          { type: "settlement", report: { activeJobs }, configured: false, delivered: false },
          "report",
        ).waiting,
        activeJobs > 0 || waiting,
      );
    });
  }
for (const stopReason of ["stop", "error", "aborted"]) {
  test(`report wake preserves primary answer and bounded followups ${stopReason}`, () => {
    const s = state();
    s.durable.lastReport = "/report";
    s.durable.reportWake = true;
    const original = assistant("original");
    const prior = {
      assistant: original,
      followups: Array.from({ length: 10 }, (_, n) => assistant(String(n))),
      old: true,
    };
    const r = effect(
      s,
      {
        type: "settlement",
        prior,
        report: { ...report("💡".repeat(2000), stopReason), activeJobs: 1 },
        configured: false,
        delivered: false,
      },
      "report",
    ).report as any;
    assert.deepEqual(r.assistant, original);
    assert.equal(r.followups.length, 8);
    assert.deepEqual(r.followups[0], assistant("3"));
    assert.ok(Buffer.byteLength(r.followups.at(-1).content[0].text) <= 4096);
    assert.equal(r.followups.at(-1).content[0].text.includes("�"), false);
    assert.equal(r.wakeStopReason, stopReason === "stop" ? undefined : stopReason);
    assert.equal(r.activeJobs, 1);
    assert.equal(r.old, true);
  });
}
test("empty wake, fallback assistant and nonobject reports", () => {
  const s = state();
  s.durable.reportWake = true;
  s.durable.lastReport = "/report";
  const e = { type: "settlement", configured: false, delivered: false } as const;
  assert.deepEqual(
    effect(s, { ...e, prior: { followups: "bad" }, report: report(" ") }, "report").report,
    { ...report(" "), followups: [] },
  );
  assert.deepEqual(effect(s, { ...e, prior: report("old"), report: "plain" }, "report").report, {
    ...report("old"),
    report: "plain",
    followups: [],
  });
  apply(s, { ...e, prior: null, report: "plain" }, false);
  s.durable.lastReport = undefined;
  assert.equal(effect(s, { ...e, report: "plain" }, "report").report, "plain");
});
for (const ids of [undefined, "bad", [], ["bad", null, 2]]) {
  test(`invalid wait input is a no-op ${JSON.stringify(ids)}`, () => {
    assert.deepEqual(apply(state(), { type: "await-jobs", ids }).effects, []);
  });
}
test("wait admission deduplicates, validates and retains the newest thousand identities", () => {
  const s = state();
  s.durable.waitingJobIds = [id(1)];
  const r = apply(s, { type: "await-jobs", ids: [id(1), id(2), "bad", null] });
  assert.deepEqual(r.state.durable.waitingJobIds, [id(1), id(2)]);
  assert.deepEqual(r.effects, [{ type: "persist" }]);
  const bounded = apply(s, {
    type: "await-jobs",
    ids: Array.from({ length: 1100 }, (_, n) => id(n)),
  });
  assert.equal(bounded.state.durable.waitingJobIds?.length, 1000);
  assert.equal(bounded.state.durable.waitingJobIds?.[0], id(100));
});
test("wake resolves only matching valid job identities", () => {
  const s = state();
  s.durable.waitingJobIds = [id(1), id(2)];
  for (const updates of [
    undefined,
    [],
    [null, { kind: "watch", id: id(1) }, { kind: "job", id: "bad" }],
  ])
    assert.deepEqual(apply(s, { type: "job-wake", updates }).state, s);
  const r = apply(s, { type: "job-wake", updates: [{ kind: "job", id: id(1) }] });
  assert.deepEqual(r.state.durable.waitingJobIds, [id(2)]);
  const all = apply(r.state, { type: "job-wake", updates: [{ kind: "job", id: id(2) }] });
  assert.equal(all.state.durable.waitingJobIds, undefined);
  assert.deepEqual(
    apply(all.state, { type: "job-wake", updates: [{ kind: "job", id: id(1) }] }).effects,
    [],
  );
});
test("yield waits only for live jobs and other results resolve only terminal jobs", () => {
  const s = state();
  const jobs = ["starting", "running", "completed", "unavailable"].map((status, n) => ({
    status,
    job_id: id(n),
  }));
  const waiting = apply(s, { type: "job-result", action: "yield", details: { jobs } });
  assert.deepEqual(waiting.state.durable.waitingJobIds, [id(0), id(1)]);
  assert.equal(
    waiting.effects.some((e) => e.type === "query-active-jobs"),
    false,
  );
  assert.deepEqual(
    apply(waiting.state, { type: "job-result", action: "status", details: { jobs } }).state,
    waiting.state,
  );
  const one = apply(waiting.state, {
    type: "job-result",
    action: "output",
    details: { job_id: id(0), status: "lost" },
  });
  assert.deepEqual(one.state.durable.waitingJobIds, [id(1)]);
  const all = apply(one.state, {
    type: "job-result",
    action: "output",
    details: { jobs: [null, { job_id: id(1) }] },
  });
  assert.equal(all.state.durable.waitingJobIds, undefined);
  assert.deepEqual(all.effects, [{ type: "persist" }, { type: "query-active-jobs" }]);
  for (const action of ["yield", "output"])
    assert.deepEqual(apply(state(), { type: "job-result", action, details: undefined }).effects, [
      { type: "query-active-jobs" },
    ]);
});
for (const activeJobs of [undefined, 0, 1])
  for (const waiting of [false, true]) {
    test(`job observation preserves unknown versus empty ${activeJobs} ${waiting}`, () => {
      const s = state();
      s.durable.waitingReport = true;
      s.durable.waitingJobIds = waiting ? [id(1)] : undefined;
      const r = apply(s, { type: "jobs-observed", activeJobs });
      assert.equal(r.state.durable.waitingReport, activeJobs === 0 && !waiting ? undefined : true);
      assert.equal(r.effects.length, activeJobs === 0 && !waiting ? 1 : 0);
    });
  }
for (const timeline of [false, true])
  for (const data of [undefined, { value: 1 }]) {
    test(`event sequence, timeline and retention ${timeline} ${JSON.stringify(data)}`, () => {
      const s = state();
      s.durable.sequence = 300;
      s.durable.events = Array.from({ length: 256 }, (_, n) => ({
        protocol: 1 as const,
        sequence: n + 45,
        workerEpoch: "old",
        kind: "running" as const,
        timestamp: "before",
      }));
      const r = apply(s, {
        type: "event",
        kind: "settled",
        epoch: "exact-worker",
        now: "observed-time",
        timeline,
        data,
      });
      assert.equal(r.state.durable.sequence, 301);
      assert.deepEqual(r.state.durable.events, s.durable.events);
      assert.deepEqual(
        r.effects.map((e) => e.type),
        timeline ? ["append-timeline", "retain-event"] : ["retain-event"],
      );
      const next = r.effects.at(-1)!;
      assert.equal(next.type, "retain-event");
      if (next.type !== "retain-event") return;
      assert.deepEqual(next.event, {
        protocol: 1,
        sequence: 301,
        workerEpoch: "exact-worker",
        timestamp: "observed-time",
        kind: "settled",
        ...(data === undefined ? {} : { data }),
      });
      const retained = apply(r.state, { type: "retain-event", event: next.event });
      assert.equal(retained.state.durable.events.length, 256);
      assert.equal(retained.state.durable.events[0].sequence, 46);
      assert.deepEqual(retained.state.durable.events.at(-1), next.event);
      assert.deepEqual(retained.effects, [{ type: "persist" }]);
    });
  }
test("event pages bound whole response bytes and never skip an oversized next event", () => {
  const s = state();
  const base = {
    protocol: 1 as const,
    workerEpoch: "worker",
    timestamp: "now",
    kind: "notification" as const,
  };
  s.durable.sequence = 5;
  s.durable.events = [
    { ...base, sequence: 2, data: "small" },
    { ...base, sequence: 4, data: "x".repeat(96 * 1024) },
    { ...base, sequence: 5 },
  ];
  assert.deepEqual(effect(s, { type: "events-page", after: 0 }, "page").data, {
    events: [s.durable.events[0]],
    oldestSequence: 2,
    nextSequence: 2,
  });
  assert.deepEqual(effect(s, { type: "events-page", after: 2 }, "page").data, {
    events: [],
    oldestSequence: 2,
    nextSequence: 2,
  });
  assert.deepEqual(effect(state(), { type: "events-page", after: 10 }, "page").data, {
    events: [],
    oldestSequence: 0,
    nextSequence: 10,
  });
});
const identity = { key: "prompt-delivery:one", revision: "a".repeat(64) };
test("notification planning, duplicate replay and observed commit are separate transitions", () => {
  const s = state();
  const e: Event = {
    type: "notification-check",
    data: { requires_guidance: true },
    dedupe: [identity],
  };
  const r = apply(s, e);
  assert.deepEqual(r.effects, [
    { type: "persist" },
    { type: "notification", data: { requires_guidance: true, dedupe_state: [identity] } },
  ]);
  assert.equal(r.state.durable.autoContinuation?.inhibited, true);
  assert.equal(bool(r.state, { type: "notification-known", identity }), false);
  const committed = apply(r.state, { type: "notification-recorded", dedupe: [identity] });
  assert.equal(bool(committed.state, { type: "notification-known", identity }), true);
  assert.deepEqual(apply(committed.state, e).effects, []);
  assert.equal(
    apply(committed.state, { ...e, dedupe: [{ ...identity, revision: "b".repeat(64) }] }).effects
      .length,
    2,
  );
  // Duplicate checks intentionally precede validation, including a repeated retained key.
  assert.deepEqual(apply(committed.state, { ...e, dedupe: [identity, identity] }).effects, []);
  assert.deepEqual(apply(state(), { type: "notification-recorded" }).effects, []);
});
for (const dedupe of [
  [],
  Array(17).fill(identity),
  [identity, identity],
  [{ ...identity, key: "" }],
  [{ ...identity, key: "x".repeat(257) }],
  [{ ...identity, revision: "bad" }],
  [null],
  [{ ...identity, key: 42 }],
]) {
  test(`invalid notification identity ${JSON.stringify(dedupe)?.slice(0, 70)}`, () => {
    apply(state(), { type: "notification-check", data: {}, dedupe: dedupe as any }, false);
  });
}
test("plain notification retains raw data and continuation budget", () => {
  const s = state();
  assert.deepEqual(
    effect(s, { type: "notification-check", data: "raw" }, "notification").data,
    "raw",
  );
  const r = apply(s, {
    type: "notification-check",
    data: { requires_guidance: false },
    dedupe: Array.from({ length: 16 }, (_, n) => ({ key: String(n), revision: identity.revision })),
  });
  assert.equal(r.state.durable.autoContinuation, undefined);
  assert.equal(r.effects.length, 1);
});
const placement = {
  socketPath: "/server/socket",
  serverEpoch: "server",
  paneId: "%1",
  ownershipNonce: "nonce",
} as NonNullable<TuiWorkerManifest["placement"]>;
test("promotion admits only exact physical server and pane identity", () => {
  const e = { type: "promotion", execution: undefined, old: placement, next: placement } as const;
  apply(state(), e);
  apply(state(), { ...e, execution: "rpc-headless" }, false);
  apply(state(), { ...e, old: undefined }, false);
  for (const key of ["socketPath", "serverEpoch", "paneId", "ownershipNonce"])
    apply(state(), { ...e, next: { ...placement, [key]: "different" } }, false);
});
const partial = { state: "partial", continuation: "routine", next_action: "finish" } as TaskOutcome;
test("continuation projects authority and file reads before durable single-use claim", () => {
  const s = state();
  s.durable.phase = "running";
  s.durable.lastOutcome = "/worker-worktree/outcome";
  s.durable.lastReport = "/harness-worktree/report";
  s.durable.reportOutcome = "/worker-worktree/earlier-outcome";
  assert.deepEqual(apply(s, { type: "continuation-check" }).effects, [{ type: "check-authority" }]);
  assert.deepEqual(apply(s, { type: "continuation-authority", canRun: true }).effects, [
    { type: "read-outcome", artifact: "/worker-worktree/outcome" },
  ]);
  const claimed = apply(s, { type: "continuation-claim", outcome: partial });
  assert.deepEqual(claimed.state.durable.autoContinuation, { used: true, inhibited: false });
  for (const key of ["lastOutcome", "lastReport", "reportOutcome"])
    assert.equal(claimed.state.durable[key], undefined);
  assert.deepEqual(
    claimed.effects.map((e) => e.type),
    ["persist", "continuation"],
  );
  apply(claimed.state, { type: "continuation-claim", outcome: partial }, false);
});
for (const blocker of ["sealed", "closing", "failed", "preparingReap", "phase"]) {
  test(`continuation eligibility rejects ${blocker}`, () => {
    const s = state();
    s.durable.phase = "running";
    if (blocker === "phase") s.durable.phase = "settled";
    else if (blocker === "sealed") s.durable.sealed = true;
    else s.control[blocker] = true;
    assert.deepEqual(apply(s, { type: "continuation-check" }).effects, []);
    apply(s, { type: "continuation-claim", outcome: partial }, false);
  });
}
for (const blocker of ["authority", "used", "inhibited", "missing"]) {
  test(`continuation does not read an outcome after ${blocker}`, () => {
    const s = state();
    s.durable.phase = "running";
    s.durable.lastOutcome = blocker === "missing" ? undefined : "/outcome";
    s.durable.autoContinuation = { used: blocker === "used", inhibited: blocker === "inhibited" };
    assert.deepEqual(
      apply(s, { type: "continuation-authority", canRun: blocker !== "authority" }).effects,
      [],
    );
    if (["used", "inhibited"].includes(blocker))
      apply(s, { type: "continuation-claim", outcome: partial }, false);
  });
}
for (const outcome of [
  undefined,
  { state: "delivered" },
  { state: "partial", continuation: "needs_input" },
]) {
  test(`continuation refuses nonroutine evidence ${JSON.stringify(outcome)}`, () => {
    const s = state();
    s.durable.phase = "running";
    apply(s, { type: "continuation-claim", outcome: outcome as TaskOutcome }, false);
  });
}
for (const field of [
  "error",
  "wakeStopReason",
  "waitingReport",
  "waitingJobIds",
  "lastReport",
  "readable",
  "report",
  "stopReason",
  "aborted",
  "none",
]) {
  test(`successful settlement projection ${field}`, () => {
    const s = state();
    s.durable.lastReport = "/report";
    const e: Extract<Event, { type: "successful-settlement" }> = {
      type: "successful-settlement",
      readable: true,
      report: report("answer"),
    };
    if (field === "lastReport") s.durable.lastReport = undefined;
    if (field === "waitingReport") s.durable.waitingReport = true;
    if (field === "waitingJobIds") s.durable.waitingJobIds = [id(1)];
    if (field === "error" || field === "wakeStopReason") e.report[field] = true;
    if (field === "readable") e.readable = false;
    if (field === "report") e.report = null;
    if (field === "stopReason" || field === "aborted")
      e.report.assistant.stopReason = field === "aborted" ? "aborted" : "error";
    assert.equal(bool(s, e), field === "none");
  });
}
