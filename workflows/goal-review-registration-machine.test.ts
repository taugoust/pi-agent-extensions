import { test } from "node:test";
import assert from "node:assert/strict";
import { step, type State, type Event } from "./goal-review-registration-machine.ts";

const goal = {
  entryId: "entry",
  childGoalId: "goal",
  childActivationId: "activation",
  revision: 1,
  goal: { status: "active" },
};
const request = { request_id: "request", title: "Title", target: "file", role: "source" as const };
const initial = (): State => ({
  refs: [],
  receipts: new Map(),
  closed: false,
  uncertain: false,
  phase: "idle",
});
const begin: Event = { type: "begin", request, fingerprint: "fingerprint", goal };
const check: Event = { type: "check", entryId: "entry", current: goal, readEnabled: true };
const ref = { id: "reference" } as State["refs"][number];

test("registration transitions and durable exact retry", () => {
  let state = initial();
  assert.equal(step(state, check).state, state);
  state = step(state, begin).state;
  assert.equal(state.phase, "authorizing");
  state = step(state, {
    type: "authorized",
    contained: true,
    authorized: true,
    version: { dev: 1, ino: 2, size: 3, mtimeMs: 4, ctimeMs: 5 },
  }).state;
  assert.equal(state.phase, "registering");
  const receipts = new Map([
    [request.request_id, { fingerprint: "fingerprint", referenceId: ref.id }],
  ]);
  state = step(state, { type: "prepare", refs: [ref], receipts }).state;
  assert.equal(state.phase, "persisting");
  state = step(state, { type: "persisted", refs: [ref], receipts }).state;
  assert.equal(state.phase, "idle");
  assert.equal(step(state, begin).reference, ref);
  assert.equal(step(state, { type: "reset" }).state.pending, undefined);
  assert.equal(step(state, { type: "close" }).state.closed, true);
  assert.equal(step(state, { type: "persistenceFailed" }).state.uncertain, true);
  assert.equal(
    step(initial(), { type: "prepare", refs: [], receipts: new Map() }).state.phase,
    "persisting",
  );
});

test("all rejection branches retain state", () => {
  const idle = initial();
  const pending = step(idle, begin).state;
  const cases: [State, Event][] = [
    [{ ...idle, closed: true }, check],
    [{ ...idle, uncertain: true }, check],
    [idle, { ...check, entryId: "other" }],
    [idle, { ...check, current: { ...goal, childGoalId: null } }],
    [idle, { ...check, current: { ...goal, childActivationId: null } }],
    [idle, { ...check, current: { ...goal, goal: { status: "paused" } } }],
    [pending, { ...check, expected: { ...goal, childGoalId: "other" } }],
    [pending, { ...check, expected: { ...goal, childActivationId: "other" } }],
    [idle, { ...check, readEnabled: false }],
    [idle, { ...check, aborted: true }],
    [pending, begin],
    [
      {
        ...idle,
        receipts: new Map([
          [
            "request",
            {
              fingerprint: "different",
              referenceId: "reference",
            },
          ],
        ]),
      },
      begin,
    ],
    [
      {
        ...idle,
        receipts: new Map([
          [
            "request",
            {
              fingerprint: "fingerprint",
              referenceId: "missing",
            },
          ],
        ]),
      },
      begin,
    ],
    [{ ...idle, refs: Array(16).fill(ref) }, begin],
    [
      {
        ...idle,
        receipts: new Map(
          Array.from({ length: 256 }, (_, i) => [
            String(i),
            { fingerprint: "x", referenceId: "x" },
          ]),
        ),
      },
      begin,
    ],
    [idle, { type: "authorized", contained: true, authorized: true }],
    [pending, { type: "authorized", contained: false, authorized: true }],
    [pending, { type: "authorized", contained: true, authorized: false }],
    [pending, { type: "prepare", refs: [], receipts: new Map() }],
    [idle, { type: "persisted", refs: [], receipts: new Map() }],
  ];
  for (const [state, event] of cases) {
    const result = step(state, event);
    assert.ok(result.rejection, JSON.stringify(event));
    assert.equal(result.state, state);
  }
});
