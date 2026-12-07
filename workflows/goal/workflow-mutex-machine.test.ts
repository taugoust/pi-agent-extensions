import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGENT_WORKFLOW_GROUP as group,
  initialState,
  isOwner,
  step,
} from "./workflow-mutex-machine.ts";
import { WorkflowMutex, WORKFLOW_MUTEX_CHANNEL } from "./workflow-mutex.ts";
import { EventEmitter } from "node:events";

const session = {};
const owner = Symbol();
const bound = () => step(initialState(), { type: "bind", session }).state;
const grant = () => ({
  type: "acquire-result" as const,
  session,
  generation: 1,
  group,
  observedSession: session,
  observedGroup: group,
  busy: false,
  emitted: true,
  owner,
});
const held = () => step(bound(), grant()).state;

test("binding and unbinding invalidate exact session ownership", () => {
  const state = held();
  assert.equal(step(state, { type: "unbind", session: {} }).rejection, "session-mismatch");
  for (const event of [
    { type: "bind" as const, session },
    { type: "bind" as const, session: {} },
    { type: "unbind" as const, session },
  ]) {
    const next = step(state, event).state;
    assert.equal(next.generation, 2);
    assert.equal(next.heldGroups.size, 0);
    assert.equal(next.session, event.type === "bind" ? event.session : undefined);
  }
  assert.equal(state.heldGroups.get(group), owner);
});

test("acquire probe and result cover every refusal without mutating state", () => {
  assert.equal(step(initialState(), { type: "acquire", group }).rejection, "unbound");
  assert.equal(step(bound(), { type: "acquire", group }).rejection, undefined);
  assert.equal(step(held(), { type: "acquire", group }).rejection, "held");
  assert.equal(step(held(), { type: "acquire", group: "other" }).rejection, undefined);
  const state = bound();
  for (const [patch, reason] of [
    [{ emitted: false }, "emit-failed"],
    [{ session: {} }, "superseded"],
    [{ generation: 2 }, "superseded"],
    [{ observedSession: {} }, "invalid-response"],
    [{ observedGroup: "other" }, "invalid-response"],
    [{ busy: true }, "invalid-response"],
    [{ busy: undefined }, "invalid-response"],
  ] as const) {
    const result = step(state, { ...grant(), ...patch });
    assert.equal(result.rejection, reason);
    assert.equal(result.state, state);
  }
  assert.equal(step(held(), grant()).rejection, "held");
  const next = step(state, grant()).state;
  assert.equal(isOwner(next, owner, group), true);
  assert.equal(state.heldGroups.size, 0);
});

test("release requires exact token and group", () => {
  const state = held();
  for (const [token, key] of [
    [undefined, group],
    [Symbol(), group],
    [owner, "other"],
  ] as const) {
    assert.equal(step(state, { type: "release", owner: token, group: key }).rejection, "not-owner");
  }
  const next = step(state, { type: "release", owner, group }).state;
  assert.equal(next.heldGroups.size, 0);
  assert.equal(state.heldGroups.size, 1);
});

test("answer validates protocol and only refuses the shared workflow group", () => {
  const state = held();
  const answer = { type: "answer" as const, session, group, busy: false };
  for (const [patch, reason] of [
    [{ session: {} }, "session-mismatch"],
    [{ group: "other" }, "unsupported-group"],
    [{ busy: undefined }, "invalid-busy"],
  ] as const) {
    assert.equal(step(state, { ...answer, ...patch }).rejection, reason);
  }
  assert.equal(step(bound(), answer).rejection, "not-held");
  assert.equal(step(state, answer).rejection, undefined);
  assert.equal(step(state, { ...answer, busy: true }).rejection, undefined);
});

test("shell coordinates siblings and rejects reentrant replacement and failures", () => {
  const events = new EventEmitter();
  const pi = { events } as unknown as ConstructorParameters<typeof WorkflowMutex>[0];
  const a = new WorkflowMutex(pi);
  const b = new WorkflowMutex(pi);
  a.bindSession(session);
  b.bindSession(session);
  const token = a.acquire();
  assert.ok(token);
  assert.equal(b.acquire(), undefined);
  a.release(Symbol());
  assert.equal(a.isOwner(token), true);
  a.release(token);
  assert.ok(b.acquire());
  events.on(WORKFLOW_MUTEX_CHANNEL, () => a.bindSession(session));
  assert.equal(a.acquire("other"), undefined);
  events.on(WORKFLOW_MUTEX_CHANNEL, () => {
    throw new Error("probe");
  });
  assert.equal(a.acquire("other"), undefined);
  events.removeAllListeners(WORKFLOW_MUTEX_CHANNEL);
  new WorkflowMutex(pi);
  for (const payload of [
    null,
    [],
    1,
    {
      get session() {
        throw new Error("getter");
      },
    },
  ]) {
    assert.doesNotThrow(() => events.emit(WORKFLOW_MUTEX_CHANNEL, payload));
  }
});
