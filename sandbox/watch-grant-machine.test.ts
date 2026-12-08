import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSHWatchReadGrant } from "./api.js";
import type { ApprovalRequest } from "./approval-model.js";
import {
  initialState,
  step,
  USER_READ_APPROVAL_MS,
  WATCH_GRANT_MAX_MS,
  type Event,
  type State,
} from "./watch-grant-machine.js";

const watchId = `watch-${"a".repeat(24)}`;
const now = 1_000_000;
const path = "/worker/log";
const identity = "7:100";
const grant = (overrides = {}): AgentSHWatchReadGrant => ({
  watchId,
  toolCallId: "call-first",
  path,
  realPath: "/real/log",
  identity,
  active: () => true,
  current: () => identity,
  ...overrides,
});
function read(toolCallId = watchId, readIdentity: string | undefined = identity): ApprovalRequest {
  return {
    id: "approval-exact",
    kind: "file",
    target: path,
    fields: { operation: "read", path },
    actor: { tool_call_id: toolCallId, read_identity: readIdentity },
  };
}
// Clone data while retaining opaque callback identities, which step must never invoke.
function copy(value: any): any {
  if (value instanceof Map) return new Map([...value].map(([key, item]) => [key, copy(item)]));
  if (Array.isArray(value)) return value.map(copy);
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)]));
  return value;
}
function run(state: State, event: Event) {
  const before = copy(state);
  const input = copy(event);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.deepEqual(event, input);
  return result;
}
function approved(state = initialState(), approval = read("call-first"), at = now) {
  return run(state, {
    type: "user-read",
    approval,
    resolution: { decision: "approve" },
    now: at,
  }).state;
}
function registered(state = approved(), fields = {}) {
  return run(state, { type: "register", grant: grant(fields), now }).state;
}
function match(state: State, approval = read(), at = now) {
  return run(state, { type: "match", approval, now: at });
}
function observe(result: ReturnType<typeof step>, value: unknown) {
  assert.ok(result.observe);
  return run(result.state, { ...result.observe.event, value });
}
function covered(state: State, approval = read(), ...observed: [] | [unknown]) {
  return observe(observe(match(state, approval), true), observed.length ? observed[0] : identity);
}

test("user evidence accepts only approved absolute file reads and keeps exact identities", () => {
  const empty = initialState();
  assert.equal(
    run(empty, { type: "user-read", approval: read(), resolution: { decision: "deny" }, now })
      .rejection,
    "not-approved",
  );
  const invalid = [
    { kind: "network" },
    { kind: undefined },
    { fields: { operation: "write" } },
    { fields: undefined },
    { fields: { operation: "read", path: "relative" }, target: "relative" },
    { actor: {}, origin: {} },
    { actor: { tool_call_id: 7 }, origin: {} },
  ];
  for (const fields of invalid) {
    const approval = { ...read(), ...fields } as ApprovalRequest;
    assert.equal(
      run(empty, { type: "user-read", approval, resolution: { decision: "approve" }, now })
        .rejection,
      "not-read",
    );
    assert.equal(match(empty, approval).rejection, "not-read");
    assert.equal(run(empty, { type: "resolve", approval }).rejection, "not-read");
  }
  for (const operation of ["read", "open", "stat", "access"]) {
    const approval = {
      ...read(),
      kind: " FILE ",
      actor: undefined,
      origin: { tool_call_id: "call-origin" },
      fields: { scope_operation: ` ${operation.toUpperCase()} `, path },
    };
    const state = approved(empty, approval);
    assert.deepEqual(state.userReadApprovals, [
      { toolCallId: "call-origin", paths: [path], at: now },
    ]);
  }
  const state = approved(empty, {
    ...read(),
    target: "/real/log",
    origin: { tool_call_id: "not-the-actor" },
  });
  assert.deepEqual(state.userReadApprovals[0], {
    toolCallId: watchId,
    paths: [path, "/real/log"],
    at: now,
  });
});

test("evidence is pruned at ten minutes and bounded to the latest 32 reads", () => {
  let state = approved(initialState(), read("expired"), now - USER_READ_APPROVAL_MS);
  state = approved(state, read("fresh"), now - USER_READ_APPROVAL_MS + 1);
  state = approved(state);
  assert.deepEqual(
    state.userReadApprovals.map((entry) => entry.toolCallId),
    ["fresh", "call-first"],
  );
  for (let i = 0; i < 40; i++) state = approved(state, read(`call-${i}`));
  assert.equal(state.userReadApprovals.length, 32);
  assert.equal(state.userReadApprovals[0].toolCallId, "call-8");
});

test("registration validates every field without invoking callbacks", () => {
  const state = approved();
  for (const fields of [
    { watchId: "watch-wrong" },
    { toolCallId: "" },
    { toolCallId: 7 },
    { path: undefined },
    { identity: undefined },
    { active: undefined },
    { current: undefined },
  ]) {
    const result = run(state, { type: "register", grant: grant(fields), now });
    assert.equal(result.rejection, "invalid-grant");
    assert.strictEqual(result.state, state);
  }
  assert.equal(
    run(state, { type: "register", grant: undefined as any, now }).rejection,
    "invalid-grant",
  );
  const callbacks = {
    active: () => {
      throw new Error("must not run");
    },
    current: () => {
      throw new Error("must not run");
    },
  };
  const result = run(state, { type: "register", grant: grant(callbacks), now });
  assert.equal(result.allowed, true);
  assert.strictEqual(match(result.state).observe!.callback, callbacks.active);
  assert.strictEqual(observe(match(result.state), true).observe!.callback, callbacks.current);
});

test("registration needs same call, overlapping absolute path and fresh evidence", () => {
  for (const state of [
    initialState(),
    approved(initialState(), read("another-call")),
    approved(initialState(), {
      ...read("call-first"),
      target: "/other",
      fields: { operation: "read" },
    }),
    approved(initialState(), read("call-first"), now - USER_READ_APPROVAL_MS),
  ]) {
    const result = run(state, { type: "register", grant: grant(), now });
    assert.equal(result.allowed, false);
    assert.equal(result.state.watchReadGrants.get(watchId)!.covered, undefined);
    assert.equal(covered(result.state).rejection, "uncovered");
  }
  const state = approved(initialState(), read("call-first"), now - USER_READ_APPROVAL_MS + 1);
  assert.equal(run(state, { type: "register", grant: grant(), now }).allowed, true);
  const real = approved(initialState(), {
    ...read("call-first"),
    fields: { operation: "read", path: "/real/log" },
    target: "/real/log",
  });
  assert.equal(run(real, { type: "register", grant: grant(), now }).allowed, true);
  const relative = registered(state, { path: "relative", realPath: undefined });
  assert.deepEqual(relative.watchReadGrants.get(watchId)!.paths, []);
});

test("expiry is capped at a day, replacement resets coverage and rearm", () => {
  for (const expiresAt of [undefined, NaN, Infinity, 1.5, now + 2 * WATCH_GRANT_MAX_MS]) {
    assert.equal(
      registered(undefined, { expiresAt }).watchReadGrants.get(watchId)!.expiresAt,
      now + WATCH_GRANT_MAX_MS,
    );
  }
  for (const expiresAt of [now - 1, now, now + 1]) {
    const state = registered(undefined, { expiresAt });
    assert.equal(state.watchReadGrants.get(watchId)!.expiresAt, expiresAt);
    if (expiresAt <= now) {
      const result = match(state);
      assert.equal(result.rejection, "expired");
      assert.equal(result.observe, undefined);
      assert.equal(result.state.watchReadGrants.has(watchId), false);
      assert.equal(result.state.userReadApprovals.length, 1);
    } else assert.equal(covered(state).allowed, true);
  }
  const rearmed = approved(registered(), read(watchId, ""));
  const replacement = run(rearmed, {
    type: "register",
    grant: grant({ toolCallId: "other" }),
    now,
  });
  assert.equal(replacement.state.watchReadGrants.get(watchId)!.rearm, false);
  assert.equal(replacement.state.watchReadGrants.get(watchId)!.covered, undefined);
});

test("matching enforces all paths and watch identity before observing callbacks", () => {
  assert.equal(match(initialState()).rejection, "unregistered");
  const state = registered();
  assert.equal(match(state, read("other-watch")).rejection, "unregistered");
  const mismatch = match(state, { ...read(), target: "/uncovered/alias" });
  assert.equal(mismatch.rejection, "path-mismatch");
  assert.equal(mismatch.observe, undefined);
  assert.equal(mismatch.state.watchReadGrants.has(watchId), true);
  assert.equal(covered(state).allowed, true);
  assert.equal(covered(state, read(), "7:101").rejection, "identity-mismatch");
  assert.equal(
    covered(state, read(), undefined).state.watchReadGrants.get(watchId)!.covered,
    undefined,
  );
  // An identity-less read of the same file asks but does not erase its existing coverage.
  const identityless = covered(state, read(watchId, ""));
  assert.equal(identityless.rejection, "identity-mismatch");
  assert.equal(identityless.state.watchReadGrants.get(watchId)!.covered, identity);
  const old = covered(state, read(watchId, "old"));
  assert.equal(old.allowed, false);
  assert.equal(old.state.watchReadGrants.get(watchId)!.covered, identity);
  const rotated = covered(state, read(), "7:200").state;
  assert.equal(covered(rotated).rejection, "uncovered");
});

test("inactivity and callback failures revoke while user evidence survives", () => {
  const state = registered();
  for (const value of [false, undefined, "true", 1]) {
    const result = observe(match(state), value);
    assert.equal(result.rejection, "inactive");
    assert.equal(result.state.watchReadGrants.size, 0);
    assert.equal(result.observe, undefined);
    assert.deepEqual(result.state.userReadApprovals, state.userReadApprovals);
  }
  // Failure at either callback uses the same explicit observation-failed transition.
  for (const observation of [match(state), observe(match(state), true)]) {
    const result = run(observation.state, {
      type: "observation-failed",
      watchId: observation.observe!.event.read.toolCallId,
    });
    assert.equal(result.rejection, "callback-failed");
    assert.equal(result.state.watchReadGrants.size, 0);
  }
});

test("user approval renews an exact identity or rearms the next matching identity", () => {
  const state = registered();
  const renewed = approved(state, read(watchId, "7:200"));
  assert.equal(renewed.watchReadGrants.get(watchId)!.covered, "7:200");
  assert.equal(renewed.watchReadGrants.get(watchId)!.rearm, false);
  assert.equal(covered(renewed, read(watchId, "7:200"), "7:200").allowed, true);
  const rearmed = approved(state, read(watchId, ""));
  assert.equal(rearmed.watchReadGrants.get(watchId)!.covered, "");
  assert.equal(rearmed.watchReadGrants.get(watchId)!.rearm, true);
  const noIdentity = { ...read(), actor: { tool_call_id: watchId } };
  const pending = approved(state, noIdentity);
  assert.equal(pending.watchReadGrants.get(watchId)!.covered, undefined);
  const wait = covered(pending, noIdentity, undefined);
  assert.equal(wait.allowed, false);
  assert.equal(wait.state.watchReadGrants.get(watchId)!.rearm, true);
  const adopted = covered(wait.state, read(watchId, "7:200"), "7:200");
  assert.equal(adopted.allowed, true);
  assert.equal(adopted.state.watchReadGrants.get(watchId)!.rearm, false);
  assert.equal(covered(adopted.state, read(watchId, "7:200"), "7:200").allowed, true);
  assert.equal(covered(adopted.state).allowed, false);
  const unrelated = approved(pending, { ...read(), target: "/other" });
  assert.deepEqual(unrelated.watchReadGrants, pending.watchReadGrants);
  // Renewal does not extend the grant's lifetime, even when evidence lives longer.
  const expired = registered(undefined, { expiresAt: now - 1 });
  assert.equal(match(approved(expired, read())).rejection, "expired");
});

test("revocation is idempotent and reset removes grants and evidence", () => {
  const state = registered();
  assert.deepEqual(run(state, { type: "revoke", watchId: "other" }).state, state);
  const revoked = run(state, { type: "revoke", watchId }).state;
  assert.equal(revoked.watchReadGrants.size, 0);
  assert.equal(revoked.userReadApprovals.length, 1);
  assert.deepEqual(run(revoked, { type: "revoke", watchId }).state, revoked);
  assert.deepEqual(run(state, { type: "reset" }).state, initialState());
});

test("resolution is once-only and classifies missing separately from failure", () => {
  const state = registered();
  const result = run(state, { type: "resolve", approval: read() });
  assert.equal(result.resolution!.decision, "approve");
  assert.equal(result.resolution!.scope, "once");
  assert.equal(typeof result.resolution!.reason, "string");
  assert.equal(run(state, { type: "resolve-result" }).outcome, "ok");
  for (const error of ["Approval not found", "HTTP 404 absent"])
    assert.equal(run(state, { type: "resolve-result", error }).outcome, "missing");
  for (const error of ["", "HTTP 500", "connection refused"])
    assert.equal(run(state, { type: "resolve-result", error }).outcome, "error");
});

test("harness and worker in separate linked worktrees retain exact path evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "watch-grant-worktrees-"));
  const harness = join(root, "harness");
  const worker = join(root, "worker");
  const cwd = process.cwd();
  const git = (args: string[]) => execFileSync("git", args, { stdio: "pipe" });
  try {
    git(["init", harness]);
    git([
      "-C",
      harness,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      "commit",
      "--allow-empty",
      "-m",
      "fixture",
    ]);
    git(["-C", harness, "worktree", "add", "--detach", worker]);
    process.chdir(harness);
    const workerLog = join(worker, "log");
    const approval = {
      ...read("call-first"),
      target: workerLog,
      fields: { operation: "read", path: workerLog },
    };
    const state = registered(approved(initialState(), approval), {
      path: workerLog,
      realPath: workerLog,
    });
    const poll = { ...approval, actor: { tool_call_id: watchId, read_identity: identity } };
    assert.equal(covered(state, poll).allowed, true);
    const harnessLog = join(harness, "log");
    assert.equal(
      match(state, {
        ...poll,
        target: harnessLog,
        fields: { operation: "read", path: harnessLog },
      }).rejection,
      "path-mismatch",
    );
    assert.deepEqual(state.watchReadGrants.get(watchId)!.paths, [workerLog, workerLog]);
  } finally {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true });
  }
});
