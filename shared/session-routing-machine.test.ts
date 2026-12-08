import assert from "node:assert/strict";
import { test } from "node:test";
import {
  step,
  transition,
  type Event,
  type State,
  type RoutingProfile,
} from "./session-routing-machine.ts";

const p = (revision = 0, ownerSessionId = "root"): RoutingProfile => ({
  version: 1,
  ownerSessionId,
  providerId: "openai",
  accountId: null,
  revision,
});
const identity = { file: "/root.json", owner: "root" };
const owner = { file: "/child.json", parent: identity };
function ok(event: Event, state: State = {}) {
  const before = { ...state };
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error(result.error);
  return result;
}
function no(event: Event, state: State = {}) {
  const before = { ...state };
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, false);
  assert.equal(result.state, state);
}

test("owner replacement and disposal keep exact registration identity and retain fences", () => {
  no({ type: "register", owner, absolute: false });
  let state = ok({ type: "register", owner, absolute: true }, { seen: p(4) }).state;
  assert.equal(state.owner, owner);
  const replacement = { ...owner };
  state = ok({ type: "register", owner: replacement, absolute: true }, state).state;
  assert.equal(ok({ type: "dispose", owner }, state).state, state);
  state = ok({ type: "dispose", owner: replacement }, state).state;
  assert.equal(state.owner, undefined);
  assert.deepEqual(state.seen, p(4));
  assert.equal(ok({ type: "dispose", owner }, state).state, state);
});

test("explicit default overrides inheritance without losing parent intent", () => {
  const event: Event = { type: "profileSource", identity, sessionId: "child", bypassOwner: true };
  assert.equal(ok(event).decision.source, "parent");
  assert.deepEqual(ok(event, { owner }).decision.identity, { file: owner.file, owner: "child" });
  const explicit = ok({ type: "override", explicit: true }, { owner }).state;
  assert.equal(ok(event, explicit).decision.source, "none");
  assert.equal(ok({ type: "inheritance", sessionId: "child" }, explicit).decision.inherited, true);
  const inherited = ok({ type: "override", explicit: false }, explicit).state;
  assert.equal(ok(event, inherited).decision.source, "local");
  assert.equal(ok({ ...event, bypassOwner: false }, explicit).decision.source, "owner");
  assert.equal(ok({ ...event, identity: undefined }).decision.source, "none");
  assert.equal(ok({ ...event, sessionId: "root" }).decision.source, "none");
  assert.equal(ok({ type: "inheritance", sessionId: "root", identity }).decision.inherited, false);
  assert.equal(ok({ type: "inheritance", sessionId: "child" }).decision.inherited, false);
});

test("observations advance, repeat, reject regression and conflict, and reset owners", () => {
  const first = ok({ type: "observe", profile: p(4) }).state;
  assert.deepEqual(first.seen, p(4));
  assert.deepEqual(ok({ type: "observe", profile: p(4) }, first).state.seen, p(4));
  no({ type: "observe", profile: p(3) }, first);
  no({ type: "observe", profile: { ...p(4), providerId: "openai-codex" } }, first);
  no({ type: "observe", profile: { ...p(4), accountId: "other" } }, first);
  assert.deepEqual(ok({ type: "observe", profile: p(5) }, first).state.seen, p(5));
  assert.deepEqual(
    ok({ type: "observe", profile: p(0, "new-root") }, first).state.seen,
    p(0, "new-root"),
  );
});

test("profiles reject every invalid identity, account and revision without mutating state", () => {
  assert.deepEqual(
    ok({ type: "profile", value: p(), expectedOwner: "root" }).decision.profile,
    p(),
  );
  const invalid = [
    null,
    [],
    {},
    { ...p(), version: 2 },
    { ...p(), ownerSessionId: "" },
    { ...p(), ownerSessionId: "x".repeat(513) },
    { ...p(), ownerSessionId: 1 },
    { ...p(), providerId: "" },
    { ...p(), providerId: "bad provider" },
    { ...p(), providerId: "x".repeat(129) },
    { ...p(), providerId: "unknown" },
    { ...p(), providerId: "session-follow" },
    { ...p(), accountId: "" },
    { ...p(), accountId: "x".repeat(257) },
    { ...p(), accountId: "bad\naccount" },
    { ...p(), accountId: undefined },
    { ...p(), revision: -1 },
    { ...p(), revision: 0.1 },
    { ...p(), revision: Number.MAX_SAFE_INTEGER + 1 },
  ];
  for (const value of invalid) no({ type: "profile", value });
  no({ type: "profile", value: p(), expectedOwner: "other" });
  assert.throws(() => transition({}, { type: "profile", value: null }));
  assert.deepEqual(transition({}, { type: "profile", value: p() }).decision.profile, p());
  assert.equal(ok({ type: "requestReady", registered: false }).decision.profile, undefined);
  no({ type: "requestReady", registered: true });
  assert.deepEqual(
    ok({ type: "requestReady", registered: true, profile: p() }).decision.profile,
    p(),
  );
  no({ type: "requestReady", registered: true, profile: {} as RoutingProfile });
});

test("private document admission consumes filesystem facts without reading paths", () => {
  ok({ type: "profilePath", absolute: true, sessionId: "root" });
  no({ type: "profilePath", absolute: false, sessionId: "root" });
  no({ type: "profilePath", absolute: true, sessionId: "" });
  for (const writing of [true, false]) {
    ok({ type: "documentPath", absolute: true, writing });
    no({ type: "documentPath", absolute: false, writing });
  }
  const event: Event = {
    type: "privateDocument",
    isFile: true,
    size: 16_384,
    uid: 1000,
    mode: 0o600,
    currentUid: 1000,
  };
  ok(event);
  no({ ...event, isFile: false });
  no({ ...event, size: 16_385 });
  no({ ...event, uid: 1001 });
  no({ ...event, mode: 0o644 });
  no({ ...event, mode: 0o610 });
  ok({ ...event, uid: 1001, mode: 0o666, currentUid: undefined });
});

test("inherited publication uses the greater floor and advances above prior local epochs", () => {
  const binding: Event = {
    type: "inherit",
    ownerSessionId: "child",
    parentFile: identity.file,
    parentOwner: identity.owner,
    revision: 0,
  };
  assert.deepEqual(ok(binding).decision.identity, identity);
  for (const patch of [
    { ownerSessionId: "" },
    { parentFile: "" },
    { parentOwner: "" },
    { parentOwner: "child" },
    { revision: -1 },
    { revision: 0.5 },
    { revision: Number.MAX_SAFE_INTEGER + 1 },
  ])
    no({ ...binding, ...patch });
  const offset: Event = {
    type: "inheritOffset",
    ownerSessionId: "child",
    parent: p(2),
    revision: 0,
  };
  assert.equal(ok(offset).decision.offset, 0);
  assert.equal(ok({ ...offset, revision: 8 }).decision.offset, 8);
  const restored = ok({ ...offset, previous: p(12, "child") }).decision;
  assert.equal(restored.offset, 11);
  assert.deepEqual(restored.profile, p(13, "child"));
  assert.equal(ok({ ...offset, previous: p(1, "child") }).decision.offset, 0);
  no({ ...offset, parent: p(Number.MAX_SAFE_INTEGER), revision: 1 });
  no({ ...offset, previous: p(Number.MAX_SAFE_INTEGER, "child") });
});

test("descriptor traversal distinguishes leaves, offsets and invalid chains", () => {
  ok({ type: "chainVisit", owner: "root", repeated: false, depth: 31 });
  no({ type: "chainVisit", owner: "", repeated: false, depth: 0 });
  no({ type: "chainVisit", owner: "root", repeated: true, depth: 1 });
  no({ type: "chainVisit", owner: "root", repeated: false, depth: 32 });
  assert.deepEqual(
    ok({ type: "descriptor", document: p(), owner: "root", parentAbsolute: false }).decision
      .profile,
    p(),
  );
  no({ type: "descriptor", document: {}, owner: "root", parentAbsolute: false });
  const document = {
    version: 1,
    kind: "inherit",
    ownerSessionId: "child",
    parentFile: identity.file,
    parentOwner: "root",
    revision: 2,
  };
  const event: Event = { type: "descriptor", document, owner: "child", parentAbsolute: true };
  assert.deepEqual(ok(event).decision, { identity, offset: 2 });
  for (const patch of [
    { version: 2 },
    { ownerSessionId: "other" },
    { parentFile: null },
    { parentOwner: "" },
    { parentOwner: null },
    { revision: -1 },
    { revision: 0.5 },
  ])
    no({ ...event, document: { ...document, ...patch } });
  no({ ...event, parentAbsolute: false });
  assert.deepEqual(
    ok({ type: "inheritProfile", parent: p(3), owner: "child", offset: 2 }).decision.profile,
    p(5, "child"),
  );
  no({ type: "inheritProfile", parent: p(Number.MAX_SAFE_INTEGER), owner: "child", offset: 1 });
});

test("incomplete environment identity and private AgentSH bindings never fall back", () => {
  const direct: Event = { type: "identity", ...identity, absolute: true };
  assert.deepEqual(ok(direct).decision.identity, identity);
  no({ ...direct, absolute: false });
  no({ ...direct, owner: "" });
  no({ ...direct, file: "" });
  no({ type: "identity", file: identity.file, absolute: true });
  no({ type: "identity", owner: "root", absolute: false });
  const inherited: Event = { type: "identity", absolute: false };
  assert.equal(ok(inherited).decision.source, "none");
  assert.equal(
    ok({ ...inherited, childId: "child", requestId: "generic" }).decision.source,
    "none",
  );
  assert.equal(ok({ ...inherited, requestId: "pi-route-id" }).decision.source, "none");
  no({ ...inherited, childId: "child", requestId: "pi-route-id" });
  assert.equal(
    ok({ ...inherited, childId: "child", requestId: "pi-route-id", agentDir: "/agent" }).decision
      .source,
    "binding",
  );
  const binding = { version: 1, ownerSessionId: "root", file: identity.file };
  assert.deepEqual(
    ok({ type: "bindingIdentity", binding, absolute: true }).decision.identity,
    identity,
  );
  for (const value of [
    null,
    {},
    { ...binding, version: 2 },
    { ...binding, ownerSessionId: "" },
    { ...binding, file: 1 },
  ])
    no({ type: "bindingIdentity", binding: value, absolute: true });
  no({ type: "bindingIdentity", binding, absolute: false });
  const path: Event = {
    type: "bindingPath",
    absolute: true,
    requestId: "pi-route-11111111-1111-4111-8111-111111111111",
  };
  ok(path);
  no({ ...path, absolute: false });
  no({ ...path, requestId: "pi-route-invalid" });
});

test("binding publication requires a profile and release distinguishes absence", () => {
  const publish: Event = { type: "publishBinding", ...identity };
  no({ ...publish, file: undefined });
  no({ ...publish, owner: undefined });
  assert.deepEqual(ok(publish).effects, []);
  assert.deepEqual(ok(publish).decision.identity, identity);
  no({ ...publish, profile: p(0, "wrong") });
  const ready = ok({ ...publish, profile: p() });
  assert.deepEqual(ready.effects, ["publish-binding"]);
  assert.deepEqual(ready.decision.descriptor, {
    version: 1,
    ownerSessionId: "root",
    file: identity.file,
  });
  assert.deepEqual(ok({ type: "releaseBinding" }).effects, ["release-binding"]);
  assert.deepEqual(ok({ type: "bindingReleased" }).effects, []);
  assert.deepEqual(ok({ type: "bindingReleased", errorCode: "ENOENT" }).effects, []);
  assert.deepEqual(ok({ type: "bindingReleased", errorCode: "EACCES" }).effects, ["warn-cleanup"]);
});

test("launch environment selects the immediate owner and refuses unready registrations", () => {
  const event: Event = { type: "environment", identity, sessionId: "child" };
  assert.deepEqual(ok(event).decision.identity, identity);
  assert.equal(ok({ ...event, sessionId: "root" }).decision.identity, undefined);
  assert.equal(ok({ ...event, identity: undefined }).decision.identity, undefined);
  no(event, { owner });
  assert.deepEqual(ok({ ...event, profile: p() }, { owner }).decision.identity, {
    file: owner.file,
    owner: "child",
  });
});

test("physical model, snapshot, profile and fallback keep their precedence", () => {
  assert.equal(ok({ type: "physicalProvider" }).decision.provider, undefined);
  for (const model of [
    { provider: "unknown" },
    { provider: "session-follow" },
    { provider: "openai", api: "pi-virtual" },
  ])
    assert.equal(ok({ type: "physicalProvider", model }).decision.provider, undefined);
  assert.equal(
    ok({ type: "physicalProvider", model: { provider: "openai" } }).decision.provider,
    "openai",
  );
  const provider: Event = { type: "provider", registered: false, fallback: "claude-bridge" };
  assert.equal(ok(provider).decision.provider, "claude-bridge");
  assert.equal(ok({ ...provider, profile: p() }).decision.provider, "openai");
  assert.equal(ok({ ...provider, registered: true, snapshot: p() }).decision.provider, "openai");
  assert.equal(
    ok({ ...provider, physical: "physical", snapshot: {} as RoutingProfile }).decision.provider,
    "physical",
  );
  no({ ...provider, snapshot: {} as RoutingProfile });
  no({ ...provider, registered: true });
  no({ ...provider, fallback: undefined });
  no({ ...provider, fallback: "unknown" });
  no({ ...provider, fallback: "session-follow" });
  assert.deepEqual(ok({ type: "selector", selector: "openai/model:low" }).decision, {
    model: "model:low",
    legacyProvider: "openai",
  });
  assert.equal(ok({ type: "selector", selector: "model" }).decision.model, "model");
  for (const selector of ["", "bad model", "openai/"]) no({ type: "selector", selector });
  no({ type: "physicalReference" });
  ok({ type: "physicalReference", reference: { provider: "openai", id: "model" } });
});

test("branch selection restores inheritance or defaults and validates named accounts", () => {
  const selection = { providerId: "openai-codex", accountId: "work" };
  assert.equal(
    ok({ type: "selection", present: false, value: undefined }).decision.selection,
    null,
  );
  assert.equal(
    ok({ type: "selection", present: true, value: null, version: 1 }).decision.selection,
    null,
  );
  no({ type: "selection", present: true, value: null, version: 2 });
  no({ type: "selection", present: true, value: undefined, version: 1 });
  no({
    type: "selection",
    present: true,
    value: { ...selection, providerId: "openai" },
    version: 1,
  });
  assert.deepEqual(
    ok({ type: "selection", present: true, value: selection, version: 1 }).decision.selection,
    selection,
  );
  assert.equal(
    ok({
      type: "selection",
      present: true,
      value: { providerId: "openai", accountId: null },
      version: 1,
    }).decision.selection!.accountId,
    null,
  );
  no({ type: "knownSelection", catalog: [], selection });
  no({ type: "knownSelection", catalog: [{ provider: "other" }], selection });
  no({
    type: "knownSelection",
    catalog: [{ provider: selection.providerId, api: "pi-virtual" }],
    selection,
  });
  assert.equal(
    ok({ type: "knownSelection", catalog: [{ provider: selection.providerId }], selection })
      .decision.route,
    "selection",
  );
  assert.equal(
    ok({
      type: "knownSelection",
      catalog: [{ provider: selection.providerId }],
      selection: { ...selection, accountId: null },
    }).decision.route,
    "default",
  );
  no({ type: "knownAccount", available: false, accounts: [], accountId: "work" });
  no({ type: "knownAccount", available: true, accounts: [], accountId: "work" });
  no({ type: "knownAccount", available: true, accounts: [{ id: "other" }], accountId: "work" });
  ok({ type: "knownAccount", available: true, accounts: [{ id: "work" }], accountId: "work" });
});

test("child and request routes retain provider splits and avoid needless session reads", () => {
  const selection = { providerId: "openai-codex", accountId: null };
  assert.equal(
    ok({ type: "childRoute", selection, model: "openai-codex/model" }).decision.route,
    "selection",
  );
  assert.equal(ok({ type: "childRoute", selection, model: "other/model" }).decision.route, "probe");
  assert.equal(
    ok({ type: "childRoute", selection, model: "other/model", sessionProvider: "openai" }).decision
      .route,
    "default",
  );
  assert.equal(
    ok({ type: "childRoute", selection, model: "other/model", sessionProvider: "other" }).decision
      .route,
    "session",
  );
  assert.equal(
    ok({ type: "childRoute", selection: null, model: "other/model", sessionProvider: undefined })
      .decision.route,
    "session",
  );
  assert.equal(ok({ type: "childRoute", selection }).decision.route, "session");
  assert.equal(
    ok({ type: "childRoute", selection, model: "bare-model" }).decision.route,
    "session",
  );
  const request: Event = { type: "requestRoute", selection, models: [] };
  assert.equal(ok(request).decision.route, "session");
  assert.equal(
    ok({ ...request, selection: null, models: ["openai/a", "other/b"] }).decision.route,
    "session",
  );
  no({ ...request, models: ["openai-codex/a", "other/b"] });
  no({ ...request, models: ["openai-codex/a", undefined] });
  assert.equal(ok({ ...request, models: ["other/a", "another/b"] }).decision.route, "session");
  assert.equal(
    ok({ ...request, models: ["openai-codex/a", "openai-codex/b"] }).decision.route,
    "child",
  );
  assert.equal(ok({ ...request, models: [undefined] }).decision.route, "child");
});

test("service epochs, exact contexts and branch revisions fence stale asynchronous writes", () => {
  const context = {},
    other = {};
  assert.equal(ok({ type: "branch", entry: {} }).state.revision, 1);
  let state = ok({
    type: "serviceStart",
    sessionId: "child",
    serviceEpoch: "epoch",
    context,
  }).state;
  assert.equal(state.revision, 1);
  const access: Event = {
    type: "serviceAccess",
    active: true,
    liveSessionId: "child",
    sessionId: "child",
  };
  ok(access, state);
  no({ ...access, active: false }, state);
  no(access);
  no({ ...access, liveSessionId: "other" }, state);
  no({ ...access, sessionId: "other", liveSessionId: "other" }, state);
  no({ ...access, context: other }, state);
  no({ ...access, expectedEpoch: "old" }, state);
  no({ ...access, expectedEpoch: undefined }, state);
  no({ ...access, expectedRevision: undefined }, state);
  no({ ...access, expectedRevision: 0 }, state);
  ok({ ...access, context, expectedEpoch: "epoch", expectedRevision: 1 }, state);
  assert.equal(ok({ type: "branch", entry: undefined }, state).state, state);
  const entry = {};
  state = ok({ type: "branch", entry }, state).state;
  assert.equal(state.revision, 2);
  assert.equal(ok({ type: "branch", entry }, state).state, state);
  state = ok({ type: "branch", entry: undefined }, state).state;
  assert.equal(state.revision, 3);
  no({ ...access, expectedRevision: 2 }, state);
  const restarted = ok(
    { type: "serviceStart", sessionId: "new", serviceEpoch: "new-epoch", context: other },
    state,
  ).state;
  assert.equal(restarted.revision, 4);
  no(access, restarted);
  const stopped = ok({ type: "serviceStop", active: true }, state);
  assert.deepEqual(stopped.effects, ["remove-service"]);
  no(access, stopped.state);
  assert.deepEqual(ok({ type: "serviceStop", active: false }, state).effects, []);
});
