import assert from "node:assert/strict";
import { test } from "node:test";
import {
  active,
  initial,
  step,
  type Child,
  type Event,
  type State,
  type Status,
} from "./headless-group-machine.ts";
const children = (n: number): Child[] =>
  Array.from({ length: n }, (_, i) => ({ childId: `child-${i}`, status: "pending" }));
const context = { ownerMatches: true, closed: false, reapReserved: false, aborted: false };
function accepted(state: State, event: Event) {
  const before = structuredClone(state);
  const input = structuredClone(event);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(event, input);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error(result.reason);
  return result;
}
function rejected(state: State, event: Event, reason: string) {
  assert.deepEqual(step(state, event), { ok: false, reason });
}
test("admission and post-provisioning guards reject each changing authority fact", () => {
  const state = initial("single");
  for (const type of ["admit", "worktrees-observed"] as const) {
    const event = { type, context, activeGroups: 0, groupLimit: 2 };
    assert.equal(
      accepted(state, event).effect.type,
      type === "admit" ? "admitted" : "worktrees-accepted",
    );
    for (const change of [{ ownerMatches: false }, { closed: true }, { reapReserved: true }])
      rejected(state, { ...event, context: { ...context, ...change } }, "authority");
    rejected(state, { ...event, context: { ...context, aborted: true } }, "aborted");
  }
  for (const activeGroups of [2, 3])
    rejected(state, { type: "admit", context, activeGroups, groupLimit: 2 }, "limit");
});
test("parallel scheduling keeps fixed batches of four rather than refilling slots", () => {
  const all = children(8);
  all[1]!.stopRequested = true;
  let result = accepted(initial("parallel"), {
    type: "next",
    children: all,
    cancelled: false,
    aborted: false,
  });
  assert.deepEqual(result.effect, { type: "launch", children: ["child-0", "child-2", "child-3"] });
  assert.equal(result.state.cursor, 4);
  all[0]!.status = "completed";
  result = accepted(result.state, {
    type: "observed",
    children: all,
    closed: false,
    aborted: false,
  });
  assert.deepEqual(result.effect, { type: "observe", children: ["child-0", "child-2", "child-3"] });
  all[2]!.status = "failed";
  all[3]!.status = "completed";
  result = accepted(result.state, { type: "observed", children: all, closed: true, aborted: true });
  assert.equal(result.state.phase, "ready");
  result = accepted(result.state, {
    type: "next",
    children: all,
    cancelled: false,
    aborted: false,
  });
  assert.deepEqual(result.effect, {
    type: "launch",
    children: ["child-4", "child-5", "child-6", "child-7"],
  });
});
test("all child statuses control batch settlement", () => {
  const statuses: Status[] = [
    "pending",
    "running",
    "waiting-input",
    "waiting-permission",
    "completed",
    "failed",
    "cancelled",
    "lost",
    "reaped",
  ];
  const state: State = { mode: "single", phase: "observing", cursor: 1, batch: ["child-0"] };
  for (const status of statuses) {
    const child = { childId: "child-0", status };
    assert.equal(active(child), statuses.indexOf(status) < 4);
    const result = accepted(state, {
      type: "observed",
      children: [child],
      closed: false,
      aborted: false,
    });
    assert.equal(result.state.phase, active(child) ? "observing" : "ready");
  }
});
test("chain waits, rejects failed predecessors and passes completed predecessor identity", () => {
  const all = children(3);
  const state: State = { ...initial("chain"), cursor: 1 };
  const next = { type: "next", children: all, cancelled: false, aborted: false } as const;
  const waiting = accepted(state, next);
  assert.deepEqual(waiting.effect, { type: "observe", children: ["child-0"] });
  assert.deepEqual(waiting.state, state);
  for (const status of ["failed", "cancelled", "lost", "reaped"] as const) {
    all[0]!.status = status;
    const result = accepted(state, next);
    assert.deepEqual(result.effect, { type: "cancel-successor", child: "child-1" });
    assert.equal(result.state.cursor, 2);
  }
  all[0]!.status = "completed";
  assert.deepEqual(accepted(state, next).effect, {
    type: "launch",
    children: ["child-1"],
    previous: "child-0",
  });
  all[1]!.stopRequested = true;
  assert.deepEqual(accepted(state, next).effect, { type: "launch", children: [] });
});
test("single launch, empty batches, cancellation and end of group", () => {
  for (const mode of ["single", "parallel", "chain"] as const) {
    const all = children(1);
    let result = accepted(initial(mode), {
      type: "next",
      children: all,
      cancelled: false,
      aborted: false,
    });
    assert.deepEqual(result.effect, { type: "launch", children: ["child-0"] });
    all[0]!.status = "completed";
    result = accepted(result.state, {
      type: "observed",
      children: all,
      closed: false,
      aborted: false,
    });
    assert.equal(
      accepted(result.state, { type: "next", children: all, cancelled: false, aborted: false })
        .state.phase,
      "done",
    );
    assert.equal(
      accepted(initial(mode), { type: "next", children: all, cancelled: true, aborted: false })
        .state.phase,
      "done",
    );
    assert.equal(
      accepted(initial(mode), { type: "next", children: [], cancelled: false, aborted: false })
        .state.phase,
      "done",
    );
    all[0]!.stopRequested = true;
    result = accepted(initial(mode), {
      type: "next",
      children: all,
      cancelled: false,
      aborted: false,
    });
    assert.deepEqual(result.effect, { type: "launch", children: [] });
    assert.equal(
      accepted(result.state, { type: "observed", children: all, closed: false, aborted: false })
        .state.phase,
      "ready",
    );
  }
});
test("exhaustion wins over late abort and shutdown", () => {
  const state: State = { ...initial("single"), cursor: 1 };
  assert.equal(
    accepted(state, {
      type: "next",
      children: children(1),
      cancelled: true,
      aborted: true,
    }).state.phase,
    "done",
  );
});
test("scheduler rejects phase misuse, aborts, shutdown and missing batch identities", () => {
  const all = children(1);
  const next = { type: "next", children: all, cancelled: false, aborted: false } as const;
  const observe = { type: "observed", children: all, closed: false, aborted: false } as const;
  rejected(initial("single"), observe, "phase");
  rejected(initial("single"), { ...next, aborted: true }, "aborted");
  const running = accepted(initial("single"), next).state;
  rejected(running, next, "phase");
  rejected({ ...running, phase: "done" }, next, "phase");
  rejected({ ...running, phase: "done" }, observe, "phase");
  rejected(running, { ...observe, children: [] }, "missing-child");
  rejected(running, { ...observe, closed: true }, "closed");
  rejected(running, { ...observe, aborted: true }, "aborted");
});
