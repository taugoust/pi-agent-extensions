import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type State, type Rejection } from "./operation-machine.ts";

const inspect: State = { phase: "inspect" };
function check(event: Event, rejection?: Rejection) {
  const original = structuredClone(event);
  assert.equal(step(inspect, event).rejection, rejection);
  assert.deepEqual(event, original);
}
test("owner observations reject abort and superseded menu owners", () => {
  check({ type: "owner", aborted: false, current: true });
  check({ type: "owner", aborted: true, current: true }, "aborted");
  check({ type: "owner", aborted: true, current: false }, "aborted");
  check({ type: "owner", aborted: false, current: false }, "superseded");
});
test("preview and confirmation transition and reject all other phases", () => {
  for (const phase of ["inspect", "preview", "confirmed", "ready", "cancelled"] as const) {
    assert.deepEqual(
      step({ phase }, { type: "preview" }),
      phase === "inspect"
        ? { state: { phase: "preview" } }
        : { state: { phase }, rejection: "phase" },
    );
    for (const accepted of [true, false]) {
      assert.deepEqual(
        step({ phase }, { type: "confirm", accepted }),
        phase === "preview"
          ? { state: { phase: accepted ? "confirmed" : "cancelled" } }
          : { state: { phase }, rejection: "phase" },
      );
    }
  }
});
test("target revalidation after a wait rejects stale and replaced targets", () => {
  const target: Extract<Event, { type: "target" }> = {
    type: "target",
    registered: true,
    sameIdentity: true,
    bare: false,
    stale: false,
    exists: true,
    current: false,
  };
  assert.deepEqual(step(inspect, target), { state: { phase: "ready" } });
  check({ ...target, registered: false }, "unregistered");
  check({ ...target, sameIdentity: false }, "identity");
  for (const update of [{ bare: true }, { stale: true }, { exists: false }, { current: true }]) {
    check({ ...target, ...update }, "unavailable");
  }
});
test("prune refuses staged-only data and non-durable administrative heads or branches", () => {
  const candidate: Extract<Event, { type: "prune-candidate" }> = {
    type: "prune-candidate",
    indexDirty: false,
    head: "oid",
    headRefs: ["refs/heads/main"],
    branchRef: undefined,
    branchDurable: false,
  };
  check(candidate);
  check({ ...candidate, indexDirty: true }, "index-dirty");
  check({ ...candidate, headRefs: [] }, "head-not-durable");
  check({ ...candidate, head: undefined }, "ref-not-durable");
  check({ ...candidate, head: undefined, branchRef: "refs/heads/main" }, "ref-not-durable");
  check({ ...candidate, head: undefined, branchRef: "refs/heads/main", branchDurable: true });
});
test("administrative history comparison preserves physical linked-worktree identity facts", () => {
  const history: Extract<Event, { type: "history" }> = {
    type: "history",
    sameAdministrativePath: true,
    approved: [{ label: "linked", oids: ["b", "a", "a"] }],
    latest: [{ label: "linked", oids: ["a", "b"] }],
  };
  check(history);
  check({ ...history, sameAdministrativePath: false }, "history-changed");
  check({ ...history, latest: [] }, "history-changed");
  const preview: Extract<Event, { type: "prune-preview" }> = {
    type: "prune-preview",
    approved: "dry run",
    latest: "dry run",
    approvedHistory: history.approved,
    latestHistory: history.latest,
  };
  assert.deepEqual(step(inspect, preview), { state: { phase: "ready" } });
  check({ ...preview, latest: "changed" }, "preview-changed");
  check({ ...preview, latestHistory: [] }, "preview-changed");
});
test("removal eligibility and repreview before irreversible removal", () => {
  const eligibility: Extract<Event, { type: "removal-state" }> = {
    type: "removal-state",
    main: false,
    locked: false,
    stale: false,
  };
  check(eligibility);
  for (const update of [{ main: true }, { locked: true }, { stale: true }]) {
    check({ ...eligibility, ...update }, "removal-ineligible");
  }
  const removal: Extract<Event, { type: "removal" }> = {
    type: "removal",
    approvedLoss: "fingerprint",
    latestLoss: "fingerprint",
    hasLosses: true,
    consentRequired: true,
    confirmedLoss: "fingerprint",
    approvedIgnored: ["b", "a", "a"],
    latestIgnored: ["a", "b"],
  };
  assert.deepEqual(step(inspect, removal), { state: { phase: "ready" } });
  check({ ...removal, latestLoss: "changed" }, "repreview");
  check({ ...removal, confirmedLoss: undefined }, "repreview");
  check({ ...removal, confirmedLoss: undefined, hasLosses: false });
  check({ ...removal, confirmedLoss: undefined, consentRequired: false });
  check({ ...removal, latestIgnored: [] }, "ignored-changed");
});
