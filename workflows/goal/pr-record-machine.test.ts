import { test } from "node:test";
import assert from "node:assert/strict";
import { step, type State } from "./pr-record-machine.ts";

const head = "a".repeat(40);
const other = "b".repeat(40);
const check = { verdict: "pending", pr: "https://forge/repo/pull/1", state: "open", head } as const;
function record(state: State = { prs: [] }, ref = "forge/repo#1") {
  const result = step(state, { type: "record", ref, check, at: 1 });
  assert.ok(result.accepted);
  return result.state;
}

test("record, refresh and drop preserve exact forge evidence", () => {
  const state = record();
  const refreshed = step(state, {
    type: "record",
    ref: state.prs[0].ref,
    check: { ...check, head: other, state: "merged", ci: "green" },
    at: 2,
  });
  assert.ok(refreshed.accepted);
  assert.equal(refreshed.state.prs[0].head, other);
  assert.equal(refreshed.state.prs[0].state, "merged");
  assert.equal(state.prs[0].head, head);
  const dropped = step(state, { type: "drop", ref: state.prs[0].ref });
  assert.deepEqual(dropped, { accepted: true, state: { prs: [] } });
  const unknown = step(state, {
    type: "record",
    ref: state.prs[0].ref,
    check: { ...check, head: "invalid" },
    at: 3,
  });
  assert.ok(unknown.accepted);
  assert.equal(unknown.state.prs[0].head, undefined);
});

for (const [event, field, value] of [
  ["merged", "state", "merged"],
  ["closed", "state", "closed"],
  ["ci-green", "ci", "green"],
  ["ci-failed", "ci", "failed"],
  ["push", "ci", "pending"],
] as const) {
  test(event, () => {
    const state = record();
    const result = step(state, {
      type: "observe",
      ref: state.prs[0].ref,
      observation: { event, head: other },
      at: 7,
    });
    assert.ok(result.accepted);
    assert.equal(result.state.prs[0][field], value);
    assert.equal(result.state.prs[0].checkedAt, 7);
    assert.equal(result.state.prs[0].head, event === "push" ? other : head);
    assert.equal(state.prs[0].checkedAt, 1);
  });
}

test("refresh retains optional metadata and unknown CI but not stale heads", () => {
  const state = record();
  state.prs[0] = { ...state.prs[0], title: "title", branch: "topic", ci: "failed" };
  const result = step(state, {
    type: "record",
    ref: state.prs[0].ref,
    check: { ...check, head: undefined },
    at: 2,
  });
  assert.ok(result.accepted);
  assert.equal(result.state.prs[0].title, "title");
  assert.equal(result.state.prs[0].branch, "topic");
  assert.equal(result.state.prs[0].ci, "failed");
  assert.equal(result.state.prs[0].head, undefined);
});

test("push with unknown head discards stale evidence", () => {
  const state = record();
  const result = step(state, {
    type: "observe",
    ref: state.prs[0].ref,
    observation: { event: "push" },
    at: 2,
  });
  assert.ok(result.accepted);
  assert.equal(result.state.prs[0].head, undefined);
});

test("every rejection", () => {
  assert.deepEqual(step({ prs: [] }, { type: "drop", ref: "missing" }), {
    accepted: false,
    reason: "missing",
  });
  assert.deepEqual(
    step({ prs: [] }, { type: "observe", ref: "missing", observation: { event: "merged" }, at: 1 }),
    { accepted: false, reason: "missing" },
  );
  const state = record();
  assert.deepEqual(
    step(state, {
      type: "observe",
      ref: state.prs[0].ref,
      observation: { event: "comment" },
      at: 1,
    }),
    { accepted: false, reason: "unhandled" },
  );
  const full = { prs: Array.from({ length: 50 }, (_, i) => ({ ...state.prs[0], ref: `${i}` })) };
  assert.deepEqual(step(full, { type: "record", ref: "new", check, at: 1 }), {
    accepted: false,
    reason: "limit",
  });
  assert.equal(record(full, "0").prs.length, 50);
});
