import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type State, type Rejection } from "./operation-machine.ts";

test("candidate admission, selection and history scheduling", () => {
  const candidate = {
    id: "linked",
    main: false,
    bare: false,
    current: false,
    stale: false,
    exists: true,
    locked: false,
  };
  assert.deepEqual(
    step(
      { phase: "inspect" },
      {
        type: "prune-heads",
        records: [
          { id: "stale", stale: true, detached: true },
          { id: "attached", stale: true, detached: false },
          { id: "live", stale: false, detached: true },
        ],
      },
    ).candidates,
    ["stale"],
  );
  for (const action of ["switch", "remove"] as const) {
    assert.deepEqual(
      step({ phase: "inspect" }, { type: "candidates", action, candidates: [candidate] })
        .candidates,
      ["linked"],
    );
    for (const update of [
      { bare: true },
      { current: true },
      ...(action === "switch" ? [{ stale: true }, { exists: false }] : [{ main: true }]),
    ]) {
      assert.deepEqual(
        step(
          { phase: "inspect" },
          { type: "candidates", action, candidates: [{ ...candidate, ...update }] },
        ).candidates,
        [],
      );
    }
  }
  for (const action of ["switch", "remove"] as const) {
    const state = step(inspect, { type: "candidates", action, candidates: [candidate] }).state;
    assert.equal(
      step(state, { type: "choose", id: candidate.id, required: true, action }).state.selected,
      candidate.id,
    );
    assert.equal(
      step(state, { type: "choose", id: "unknown", required: true, action }).rejection,
      "selection",
    );
    assert.equal(
      step(state, { type: "choose", id: undefined, required: false, action }).state.phase,
      "cancelled",
    );
  }
  assert.equal(
    step({ phase: "inspect" }, { type: "selection", candidate, required: false }).effect,
    "observe-history",
  );
  check({ type: "selection", candidate: undefined, required: true }, "selection");
  assert.equal(
    step(inspect, { type: "selection", candidate: undefined, required: false }).state.phase,
    "cancelled",
  );
  check(
    { type: "selection", candidate: { ...candidate, locked: true }, required: false },
    "locked",
  );
  check({ type: "selection", candidate: { ...candidate, stale: true }, required: false }, "stale");
  check(
    { type: "selection", candidate: { ...candidate, exists: false }, required: false },
    "stale",
  );
  assert.equal(step(inspect, { type: "removal-identity", same: false }).effect, "repreview");
  check({ type: "removal-identity", same: true });
  check({ type: "removed", stillRegistered: false });
  check({ type: "removed", stillRegistered: true }, "still-registered");
  assert.deepEqual(
    step(inspect, {
      type: "history-observed",
      commits: [
        { oid: "b", refs: [] },
        { oid: "a", refs: [] },
        { oid: "a", refs: [] },
        { oid: "c", refs: ["refs/tags/safe"] },
      ],
    }).oids,
    ["a", "b"],
  );
  check({ type: "detached", detached: false, head: undefined, refs: [] });
  check({ type: "detached", detached: true, head: undefined, refs: [] }, "missing-head");
  check({ type: "detached", detached: true, head: "oid", refs: [] }, "head-not-durable");
  check({ type: "detached", detached: true, head: "oid", refs: ["refs/tags/safe"] });
});

const inspect: State = { phase: "inspect" };
function check(event: Event, rejection?: Rejection) {
  const original = structuredClone(event);
  assert.equal(step(inspect, event).rejection, rejection);
  assert.deepEqual(event, original);
}
test("empty prune observations stop before administrative history inspection", () => {
  assert.equal(step(inspect, { type: "prune-observed", preview: "" }).state.phase, "cancelled");
  assert.equal(
    step(inspect, { type: "prune-observed", preview: "stale entry" }).effect,
    "observe-history",
  );
});
test("approvals survive waits and latest observations cannot replace them", () => {
  check(
    {
      type: "recheck-removal",
      loss: "a",
      ignored: [],
      consentRequired: false,
      confirmedLoss: undefined,
    },
    "phase",
  );
  check({ type: "recheck-history", administrativePath: "admin", risks: [] }, "phase");
  check({ type: "recheck-prune", preview: "dry", risks: [] }, "phase");
  let state = step(inspect, {
    type: "approve-removal",
    loss: "a",
    ignored: ["ignored"],
    hasLosses: true,
    administrativePath: "admin",
    risks: [],
  }).state;
  state = step(state, { type: "preview" }).state;
  state = step(state, { type: "confirm", accepted: true }).state;
  const latest = {
    type: "recheck-removal" as const,
    loss: "a",
    ignored: ["ignored"],
    consentRequired: true,
    confirmedLoss: "a",
  };
  assert.equal(step(state, { ...latest, loss: "b" }).rejection, "repreview");
  assert.equal(step(state, { ...latest, confirmedLoss: undefined }).rejection, "repreview");
  assert.equal(step(state, { ...latest, ignored: [] }).rejection, "ignored-changed");
  state = step(state, latest).state;
  assert.equal(state.history?.administrativePath, "admin");
  assert.equal(
    step(state, { type: "recheck-history", administrativePath: "other", risks: [] }).rejection,
    "history-changed",
  );
  assert.equal(
    step(state, { type: "recheck-history", administrativePath: "admin", risks: [] }).rejection,
    undefined,
  );
  state = step(state, { type: "approve-prune", preview: "dry", risks: [] }).state;
  assert.equal(
    step(state, { type: "recheck-prune", preview: "other", risks: [] }).rejection,
    "preview-changed",
  );
  assert.equal(
    step(state, { type: "recheck-prune", preview: "dry", risks: [] }).rejection,
    undefined,
  );
});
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
