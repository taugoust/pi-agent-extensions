import { strict as assert } from "node:assert";
import { test } from "node:test";
import { step, identityKeys, type Identity, type TaskNameRecord } from "./task-name-machine.ts";

const identity: Identity = {
  ownerSessionId: "owner",
  taskId: "task",
  groupId: "group",
  childId: "child",
  attempt: 1,
  runtimeId: "runtime",
  workerEpoch: "worker",
};
const claim = (who = identity, name = "First Name", occupied: string[] = []) =>
  ({ type: "claim", identity: who, name, occupied }) as const;
function record(): TaskNameRecord {
  const result = step(undefined, claim());
  assert.ok(result.ok);
  return result.state;
}
const rename = (overrides = {}) => ({
  type: "rename" as const,
  identity,
  name: "Next Name",
  expectedRevision: 1,
  source: "pi" as const,
  occupied: [],
  ...overrides,
});
test("first claim allocates and collision facts choose a different alias", () => {
  const first = record();
  const result = step(undefined, claim(identity, "First Name", [first.alias]));
  assert.ok(result.ok && result.write && result.allocateAlias);
  assert.notEqual(result.state.alias, first.alias);
  assert.equal(first.revision, 1);
  assert.equal(first.source, "parent");
});
test("claim is idempotent and successor preserves presentation but replaces exact identity", () => {
  const prior = record();
  const same = step(prior, claim(identity, "Ignored Name"));
  assert.ok(same.ok && !same.write && !same.allocateAlias);
  assert.equal(same.state, prior);
  const successor = { ...identity, attempt: 2, childId: "next", workerEpoch: "next" };
  const next = step(prior, claim(successor, "Ignored Name"));
  assert.ok(next.ok && next.write && !next.allocateAlias);
  assert.deepEqual(next.state, {
    ...prior,
    ...successor,
    revision: 2,
  });
});
test("every competing identity component rejects claim and rename", () => {
  const prior = record();
  for (const key of identityKeys) {
    const competitor = { ...identity, [key]: key === "attempt" ? 0 : "different" };
    assert.equal(step(prior, claim(competitor)).ok, false);
    assert.equal(step(prior, rename({ identity: competitor })).ok, false);
  }
});
test("rename rejects missing and stale revision, and empty names reject either operation", () => {
  assert.equal(step(undefined, rename()).ok, false);
  assert.equal(step(record(), rename({ expectedRevision: 2 })).ok, false);
  assert.equal(step(undefined, claim(identity, "")).ok, false);
  assert.equal(step(record(), rename({ name: "" })).ok, false);
  assert.equal(step(record(), rename({ name: undefined })).ok, false);
  assert.equal(step(undefined, claim(identity, "Five words are too many")).ok, false);
});
test("accepted spelling is normalized without changing authority", () => {
  const result = step(undefined, claim(identity, "First   Name"));
  assert.ok(result.ok);
  assert.equal(result.state.displayName, "First Name");
});
test("same name is a no-op, rename increments revision and records source and prior name", () => {
  const prior = record();
  const same = step(prior, rename({ name: prior.displayName }));
  assert.ok(same.ok && !same.write && !same.allocateAlias);
  assert.equal(same.state, prior);
  for (const source of ["pi", "paseo"] as const) {
    const next = step(prior, rename({ source }));
    assert.ok(next.ok && next.write && next.allocateAlias);
    assert.equal(next.state.revision, 2);
    assert.equal(next.state.previousName, prior.displayName);
    assert.equal(next.state.source, source);
    assert.equal(prior.revision, 1);
  }
});
