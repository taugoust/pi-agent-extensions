import assert from "node:assert/strict";
import { test } from "node:test";
import {
  initialState,
  step,
  type Event,
  type Rejection,
  type State,
  type Status,
} from "./approval-machine.js";
import { goalEgressGoalId, type AutoDecision } from "./auto-approval.js";

type Identity = { name: string };
type Machine = State<Identity, Identity>;
const client = { name: "local" };
const central = { name: "central" };
const egress = { name: "egress" };
const token = { name: "first" };
const replacement = { name: "second" };
const approved: AutoDecision = {
  action: "approve",
  source: "classifier",
  reason: "fixture",
  resolution: { decision: "approve", scope: "once", reason: "fixture" },
};
const ask: AutoDecision = { action: "ask", source: "classifier", reason: "fixture" };
const seenEvents = new Set<Event<Identity, Identity>["type"]>();
const seenRejections = new Set<Rejection>();

function run(state: Machine, event: Event<Identity, Identity>) {
  // Every event also asserts referential purity, including nested flight values.
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(result, step(state, event));
  seenEvents.add(event.type);
  if (result.rejection) seenRejections.add(result.rejection);
  return result;
}
function fresh(status: Status = "connected"): Machine {
  return { ...initialState<Identity, Identity>(), status };
}
function pending(owner?: Identity, egress = false, id = "a", state = fresh()) {
  return run(state, { type: "enqueue", id, client: owner, egress }).state;
}
function auto(owner?: Identity, egress = false) {
  return run(pending(owner, egress), {
    type: "auto-start",
    id: "a",
    token,
    watchGranted: false,
    hasApprover: true,
  }).state;
}
function classify(
  state: Machine,
  fields: Partial<
    Extract<
      Event<Identity, Identity>,
      {
        type: "classifier-result";
      }
    >
  > = {},
) {
  return run(state, {
    type: "classifier-result",
    id: "a",
    token,
    aborted: false,
    decision: approved,
    delegatedEgress: false,
    unattended: false,
    hasUI: true,
    kind: "network",
    ...fields,
  });
}
function rejected(state: Machine, event: Event<Identity, Identity>, reason: Rejection) {
  const result = run(state, event);
  assert.equal(result.rejection, reason);
  assert.equal(result.route, undefined);
  assert.deepEqual(result.effects, []);
}

test("enqueue deduplication, ownership and protected status", () => {
  assert.equal(initialState().status, "inactive");
  for (const status of [
    "inactive",
    "connected",
    "pending",
    "starting",
    "connecting",
    "error",
  ] as const) {
    const result = run(fresh(status), { type: "enqueue", id: "a", client, egress: false });
    assert.equal(result.route, "auto");
    assert.equal(result.state.pendingCount, 1);
    assert.equal(
      result.state.status,
      ["starting", "connecting", "error"].includes(status) ? status : "pending",
    );
    assert(result.state.seenApprovals.has("a"));
    assert.equal(run(result.state, { type: "client", id: "a" }).client, client);
    const fallback = run(result.state, { type: "client", id: "unknown" });
    assert.equal(fallback.client, undefined);
    assert.equal(fallback.route, "default-client");
    rejected(result.state, { type: "enqueue", id: "a", client: central, egress: false }, "seen");
    assert.equal(result.state.approvalClientsById.get("a"), client);
  }
  rejected(
    { ...fresh(), shuttingDown: true },
    {
      type: "enqueue",
      id: "a",
      egress: false,
    },
    "shutdown",
  );
  rejected(
    { ...fresh(), resolving: new Set(["a"]) },
    {
      type: "enqueue",
      id: "a",
      egress: false,
    },
    "resolving",
  );
});

test("default approval client readiness keeps owned clients independent of attachment", () => {
  for (const status of [
    "inactive",
    "starting",
    "connecting",
    "connected",
    "pending",
    "error",
  ] as const) {
    const state = pending(client, false, "a", fresh(status));
    assert.equal(run(state, { type: "client", id: "a" }).client, client);
    const result = run(fresh(status), { type: "require-client", client: central, active: true });
    if (["connecting", "connected", "pending"].includes(status))
      assert.equal(result.client, central);
    else assert.equal(result.rejection, "not-attached");
    rejected(state, { type: "require-client", client: central, active: false }, "not-attached");
    rejected(state, { type: "require-client", active: true }, "not-attached");
  }
});

test("watcher status is terminal guarded and pending aware", () => {
  for (const state of [fresh(), pending()]) {
    const result = run({ ...state, lastError: "old" }, { type: "connected" });
    assert.equal(result.state.lastError, "");
    assert.equal(result.state.status, state.pendingCount ? "pending" : "connected");
    assert.deepEqual(result.effects, [{ type: "status" }]);
    for (const reconnectable of [true, false]) {
      const error = run(state, { type: "watcher-error", error: "fixture", reconnectable });
      assert.equal(error.state.lastError, "fixture");
      assert.equal(error.state.status, reconnectable ? "connecting" : "error");
      rejected(
        { ...state, terminalError: true },
        {
          type: "watcher-error",
          error: "fixture",
          reconnectable,
        },
        "terminal",
      );
    }
    rejected({ ...state, terminalError: true }, { type: "connected" }, "terminal");
  }
});

test("snapshots remove only the exact client's missing IDs and abort their active prompts", () => {
  let state = pending(undefined, false, "default");
  state = pending(client, false, "local", state);
  state = pending(central, false, "central", state);
  state = pending(egress, true, "egress", state);
  state = run(state, { type: "human-start", id: "local", token, hasUI: true }).state;
  const unrelated = run(state, { type: "snapshot", ids: [], client: { ...client } });
  assert.equal(unrelated.state.pendingCount, 4);
  assert.deepEqual(unrelated.effects, []);
  const retained = run(state, { type: "snapshot", ids: ["", "local", "local"], client });
  assert.equal(retained.state.pendingCount, 4);
  const removed = run(state, { type: "snapshot", ids: [], client });
  assert.equal(removed.state.pendingCount, 3);
  assert.equal(removed.state.approvalClientsById.has("local"), false);
  assert(removed.state.seenApprovals.has("local"));
  // Abort is an effect, not a call into the supplied token.
  assert.deepEqual(removed.effects, [
    { type: "abort", token },
    { type: "external", id: "local" },
    { type: "status" },
  ]);
  const defaults = run(removed.state, { type: "snapshot", ids: [] });
  assert.equal(defaults.state.pendingCount, 2);
  assert(defaults.state.pendingIds.has("central"));
  assert(defaults.state.pendingIds.has("egress"));
  const gone = run(defaults.state, { type: "snapshot", ids: [], client: egress });
  assert.equal(gone.state.egressApprovalIds.has("egress"), false);
  rejected(gone.state, { type: "enqueue", id: "egress", egress: true, client: egress }, "seen");
});

test("human queue admission is rechecked when a serialized prompt starts", () => {
  const state = pending();
  assert.equal(run(state, { type: "queue", id: "a", hasUI: true }).route, "queue");
  rejected(state, { type: "queue", id: "a", hasUI: false }, "headless");
  rejected(fresh(), { type: "queue", id: "a", hasUI: true }, "not-pending");
  rejected(state, { type: "human-start", id: "a", token, hasUI: false }, "headless");
  rejected(fresh(), { type: "human-start", id: "a", token, hasUI: true }, "not-pending");
  const started = run(state, { type: "human-start", id: "a", token, hasUI: true });
  assert.equal(started.route, "prompt");
  assert(started.state.resolving.has("a"));
  assert.equal(started.state.promptAbortControllers.get("a"), token);
  rejected(
    started.state,
    {
      type: "human-start",
      id: "a",
      token: replacement,
      hasUI: true,
    },
    "resolving",
  );
  const disappeared = run(state, { type: "snapshot", ids: [] }).state;
  rejected(disappeared, { type: "human-start", id: "a", token, hasUI: true }, "not-pending");
  rejected(started.state, { type: "human-choice", aborted: true }, "aborted");
  assert.equal(run(started.state, { type: "human-choice", aborted: false }).route, "resolve");
});

test("human success, session reconciliation, abort, 404 and errors", () => {
  let state = pending();
  state = pending(undefined, false, "sibling", state);
  state = run(state, { type: "human-start", id: "a", token, hasUI: true }).state;
  rejected(state, { type: "human-resolved", id: "a", aborted: true, session: true }, "aborted");
  rejected(
    { ...state, shuttingDown: true },
    {
      type: "human-resolved",
      id: "a",
      aborted: false,
      session: false,
    },
    "shutdown",
  );
  const once = run(state, { type: "human-resolved", id: "a", aborted: false, session: false });
  assert.equal(once.route, "complete");
  assert.equal(once.state.pendingCount, 2);
  const session = run(state, { type: "human-resolved", id: "a", aborted: false, session: true });
  assert.equal(session.route, "reconcile");
  assert.equal(session.state.pendingCount, 1);
  const reconciled = run(session.state, { type: "snapshot", ids: [] }).state;
  assert.equal(reconciled.pendingCount, 0);
  assert.equal(run(reconciled, { type: "human-complete", id: "a" }).state.pendingCount, 0);
  const complete = run(once.state, { type: "human-complete", id: "a" }).state;
  assert.equal(complete.pendingCount, 1);
  const missing = run(state, { type: "human-error", id: "a", missing: true, error: "fixture" });
  assert.equal(missing.route, "external");
  assert.equal(missing.state.pendingCount, 1);
  assert.equal(missing.state.status, "pending");
  const error = run(state, { type: "human-error", id: "a", missing: false, error: "fixture" });
  assert.equal(error.route, "error");
  assert.equal(error.state.status, "error");
  assert.equal(error.state.lastError, "fixture");
  assert.equal(error.state.pendingCount, 2);
  const finished = run(error.state, { type: "human-finish", id: "a", token }).state;
  assert.equal(finished.resolving.size, 0);
  assert.equal(finished.promptAbortControllers.size, 0);
  assert.equal(finished.approvalFlights.size, 0);
});

test("auto admission reserves only classification or watch and otherwise hands off", () => {
  const state = pending();
  assert.equal(run(state, { type: "auto-route", id: "a" }).route, "check-watch");
  const busy = auto();
  assert.equal(run(busy, { type: "auto-route", id: "a" }).route, "queue");
  for (const hasApprover of [true, false]) {
    const watch = run(state, {
      type: "auto-start",
      id: "a",
      token,
      hasApprover,
      watchGranted: true,
    });
    assert.equal(watch.route, "watch");
    assert(watch.state.resolving.has("a"));
    assert.equal(watch.state.promptAbortControllers.size, 0);
    assert.equal(
      run(busy, {
        type: "auto-start",
        id: "a",
        token: replacement,
        hasApprover,
        watchGranted: true,
      }).route,
      "queue",
    );
  }
  assert.equal(
    run(state, {
      type: "auto-start",
      id: "a",
      token,
      hasApprover: false,
      watchGranted: false,
    }).route,
    "queue",
  );
  const classified = run(state, {
    type: "auto-start",
    id: "a",
    token,
    hasApprover: true,
    watchGranted: false,
  });
  assert.equal(classified.route, "classify");
  assert.equal(classified.state.promptAbortControllers.get("a"), token);
});

test("classifier result guards and ask logging", () => {
  rejected(
    auto(),
    {
      type: "auto-result",
      token,
      outcome: "ok",
    },
    "wrong-flight",
  );
  rejected(auto(), { type: "auto-audited", token, aborted: false }, "wrong-flight");
  assert.equal(classify(fresh()).rejection, "wrong-flight");
  assert.equal(classify(auto(), { token: replacement }).rejection, "wrong-flight");
  assert.equal(classify(auto(), { aborted: true }).rejection, "aborted");
  assert.equal(classify({ ...auto(), shuttingDown: true }).rejection, "shutdown");
  assert.equal(classify(run(auto(), { type: "snapshot", ids: [] }).state).rejection, "not-pending");
  for (const source of ["disabled", "never-auto", "classifier", "cache", "rule"] as const) {
    const result = classify(auto(), { decision: { ...ask, source } });
    assert.equal(result.route, "ask");
    assert.equal(result.audit, !["disabled", "never-auto"].includes(source));
    assert.equal(result.resolution, undefined);
    assert.equal(run(result.state, { type: "auto-finish", id: "a", token }).route, "queue");
  }
});

test("classifier denial routing requires delegated context or all standalone worker facts", () => {
  const delegated = classify(auto(), { decision: ask, delegatedEgress: true });
  assert.equal(delegated.route, "deny");
  assert.deepEqual(delegated.resolution, { decision: "deny", scope: "once", reason: ask.reason });
  for (const kind of ["network", " DNS "]) {
    const standalone = classify(auto(egress, true), {
      decision: ask,
      unattended: true,
      hasUI: false,
      kind,
    });
    assert.equal(standalone.route, "deny");
  }
  for (const fields of [
    { unattended: false, hasUI: false, kind: "network" },
    { unattended: true, hasUI: true, kind: "network" },
    { unattended: true, hasUI: false, kind: "file" },
  ]) {
    assert.equal(classify(auto(egress, true), { decision: ask, ...fields }).route, "ask");
  }
  assert.equal(
    classify(auto(client), {
      decision: ask,
      unattended: true,
      hasUI: false,
    }).route,
    "ask",
  );
  const approval = classify(auto(egress, true), {
    unattended: true,
    hasUI: false,
    delegatedEgress: true,
  });
  assert.equal(approval.route, "approve");
  assert.equal(approval.resolution, approved.resolution);
});

test("an unapproved Goal-routed egress request waits for the user", () => {
  const routed = {
    id: "a",
    kind: "network",
    fields: {
      draft_session_id: "session-11111111-2222-4333-8444-555555555555",
      guest_kind: "network",
      subagent_request: "goal-g1",
    },
    origin: { actor: { kind: "parent", goal_id: "g1" } },
  };
  assert.equal(goalEgressGoalId(routed), "g1");
  // A spawn_subagent Draft keeps its immediate denial.
  const draft = { ...routed, fields: { ...routed.fields, subagent_request: "req-1" } };
  assert.equal(goalEgressGoalId(draft), undefined);
  assert.equal(goalEgressGoalId({ ...routed, origin: {} }), undefined);

  const asked = classify(auto(), { decision: ask, delegatedEgress: true, goalEgress: true });
  assert.equal(asked.route, "ask");
  assert.equal(asked.resolution, undefined);
  assert.equal(asked.state.pendingCount, 1);
  assert.equal(run(asked.state, { type: "auto-finish", id: "a", token }).route, "queue");
  const approval = classify(auto(), { delegatedEgress: true, goalEgress: true });
  assert.equal(approval.route, "approve");
});

test("auto success, missing and error preserve fail-closed denial", () => {
  for (const deny of [false, true]) {
    const classified = classify(auto(egress, true), {
      decision: deny ? ask : approved,
      unattended: true,
      hasUI: false,
    }).state;
    for (const outcome of ["ok", "missing", "error"] as const) {
      const result = run(classified, { type: "auto-result", token, outcome });
      if (outcome === "missing") {
        assert.equal(result.route, undefined);
        assert.equal(result.state.pendingCount, 0);
      } else if (outcome === "error" && !deny) {
        assert.equal(result.route, "warning");
        assert.equal(result.state.pendingCount, 1);
      } else {
        assert.equal(result.route, "audit");
        assert.equal(result.state.pendingCount, 1);
        const audited = run(result.state, { type: "auto-audited", token, aborted: false });
        assert.equal(
          audited.route,
          deny ? (outcome === "error" ? "denial-error" : "denied") : "approved",
        );
        assert.equal(audited.state.pendingCount, 0);
        if (deny) assert.equal(audited.standalone, true);
      }
      const finished = run(result.state, { type: "auto-finish", id: "a", token });
      assert.equal(finished.route, outcome === "error" && !deny ? "queue" : undefined);
      assert.equal(finished.state.resolving.size, 0);
      assert.equal(finished.state.promptAbortControllers.size, 0);
      assert.equal(finished.state.approvalFlights.size, 0);
    }
  }
  const success = run(classify(auto()).state, { type: "auto-result", token, outcome: "ok" }).state;
  rejected(success, { type: "auto-audited", token, aborted: true }, "aborted");
  rejected(
    { ...success, shuttingDown: true },
    {
      type: "auto-audited",
      token,
      aborted: false,
    },
    "shutdown",
  );
  const deny = run(classify(auto(), { decision: ask, delegatedEgress: true }).state, {
    type: "auto-result",
    token,
    outcome: "ok",
  }).state;
  assert.equal(
    run(
      { ...deny, shuttingDown: true },
      {
        type: "auto-audited",
        token,
        aborted: true,
      },
    ).route,
    "denied",
  );
});

test("watch success, 404, audit failure and resolution failure", () => {
  rejected(fresh(), { type: "watch-result", token, outcome: "ok" }, "wrong-flight");
  rejected(auto(), { type: "watch-result", token, outcome: "ok" }, "wrong-flight");
  rejected(fresh(), { type: "watch-finish", id: "a", token }, "wrong-flight");
  const start = () =>
    run(pending(), {
      type: "auto-start",
      id: "a",
      token,
      watchGranted: true,
      hasApprover: true,
    }).state;
  const watch = start();
  assert.equal(classify(watch).rejection, "wrong-flight");
  rejected(watch, { type: "auto-result", token, outcome: "ok" }, "wrong-flight");
  rejected(watch, { type: "auto-audited", token, aborted: false }, "wrong-flight");
  for (const outcome of ["ok", "missing", "error"] as const) {
    const handled = outcome !== "error";
    const resolved = run(watch, { type: "watch-result", token, outcome }).state;
    const finished = run(resolved, { type: "watch-finish", id: "a", token });
    assert.equal(finished.route, handled ? undefined : "queue");
    assert.equal(finished.state.pendingCount, handled ? 0 : 1);
    assert.equal(finished.state.resolving.size, 0);
    assert.equal(finished.state.approvalFlights.size, 0);
  }
  let audited = run(start(), { type: "watch-result", token, outcome: "ok" }).state;
  audited = run(audited, { type: "watch-result", token, outcome: "error" }).state;
  assert.equal(run(audited, { type: "watch-finish", id: "a", token }).state.pendingCount, 0);
});

test("reset and shutdown abort owned prompts and preserve in-flight cleanup semantics", () => {
  const state = auto(client);
  const stopped = run(state, { type: "shutdown" });
  assert.equal(stopped.state.shuttingDown, true);
  assert.deepEqual(stopped.effects, [{ type: "abort", token }]);
  assert.equal(stopped.state.pendingCount, 1);
  const reset = run(
    { ...stopped.state, terminalError: true, lastError: "retained" },
    { type: "reset" },
  );
  assert.deepEqual(reset.effects, [{ type: "abort", token }]);
  assert.equal(reset.state.shuttingDown, true);
  assert.equal(reset.state.terminalError, false);
  assert.equal(reset.state.lastError, "retained");
  assert.equal(reset.state.status, "inactive");
  for (const field of [
    "pendingIds",
    "seenApprovals",
    "resolving",
    "egressApprovalIds",
    "approvalClientsById",
    "promptAbortControllers",
  ] as const)
    assert.equal(reset.state[field].size, 0);
  assert.equal(reset.state.approvalFlights.size, 1);
  const stale = run(reset.state, { type: "auto-finish", id: "a", token });
  assert.equal(stale.rejection, "stale-token");
  assert.equal(stale.route, undefined);
  assert.equal(stale.state.approvalFlights.size, 0);
  const restarted = run(reset.state, { type: "start" }).state;
  assert.equal(restarted.shuttingDown, false);
  const enqueued = pending(central, false, "a", restarted);
  const replaced = run(enqueued, {
    type: "auto-start",
    id: "a",
    token: replacement,
    watchGranted: false,
    hasApprover: true,
  }).state;
  const old = run(replaced, { type: "auto-finish", id: "a", token });
  assert.equal(old.rejection, "stale-token");
  assert.equal(old.state.promptAbortControllers.get("a"), replacement);
  assert(old.state.resolving.has("a"));
  // Human cleanup was not identity guarded. This extraction deliberately does not change it.
  const humanFinished = run(replaced, { type: "human-finish", id: "a", token }).state;
  assert.equal(humanFinished.promptAbortControllers.size, 0);
  assert.equal(humanFinished.resolving.size, 0);
  // Watch flights have no controller and survive reset until their finally block runs.
  const watch = run(pending(), {
    type: "auto-start",
    id: "a",
    token,
    watchGranted: true,
    hasApprover: true,
  }).state;
  const watchReset = run(watch, { type: "reset" }).state;
  const watchDone = run(watchReset, { type: "watch-result", token, outcome: "ok" }).state;
  assert.equal(run(watchDone, { type: "watch-finish", id: "a", token }).state.pendingCount, 0);
});

test("all event kinds and explicit rejections are exercised", () => {
  assert.deepEqual(
    [...seenEvents].sort(),
    [
      "connected",
      "watcher-error",
      "enqueue",
      "snapshot",
      "client",
      "require-client",
      "queue",
      "human-start",
      "human-choice",
      "human-resolved",
      "human-complete",
      "human-error",
      "human-finish",
      "auto-route",
      "auto-start",
      "classifier-result",
      "auto-result",
      "auto-audited",
      "auto-finish",
      "watch-result",
      "watch-finish",
      "reset",
      "shutdown",
      "start",
    ].sort(),
  );
  assert.deepEqual(
    [...seenRejections].sort(),
    [
      "terminal",
      "shutdown",
      "seen",
      "resolving",
      "headless",
      "not-pending",
      "aborted",
      "stale-token",
      "wrong-flight",
      "not-attached",
    ].sort(),
  );
});
