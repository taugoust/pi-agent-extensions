import assert from "node:assert/strict";
import { AutoApprover, type AutoApprovalContext, type ClassifierRequest } from "./auto-approval.js";
import {
  createModelClassifier,
  type ClassifierRegistry,
  type ModelClassifierOptions,
} from "./auto-approval-classifier.js";

const request = { id: "deadline", kind: "network", target: "example.com" };
const context: AutoApprovalContext = { workspaceRoots: [], requester: { kind: "parent" } };
const approve = { decision: "approve" as const, reason: "requested" };
const response = {
  content: [{ type: "toolCall", name: "approval_decision", arguments: approve }],
};

// The outer budget is computed once, capped by expiry, and passed unchanged to the classifier.
let observedDeadline: number | undefined;
const budgeted = new AutoApprover({
  enabled: () => true,
  now: () => 1000,
  attempts: () => 3,
  attemptTimeoutMs: 2000,
  classify: async (_request, { deadline }) => {
    observedDeadline = deadline;
    return approve;
  },
});
assert.equal(
  (await budgeted.decide({ ...request, expires_at: new Date(7000).toISOString() }, context)).action,
  "approve",
);
assert.equal(observedDeadline, 4000);
let calls = 0;
const expiring = new AutoApprover({
  enabled: () => true,
  now: () => 1000,
  attemptTimeoutMs: 100,
  classify: async () => {
    calls++;
    return approve;
  },
});
assert.equal(
  (await expiring.decide({ ...request, expires_at: new Date(4999).toISOString() }, context)).action,
  "ask",
);
assert.equal(calls, 0);

// Outer expiry aborts an uncooperative classifier before returning the ask outcome.
let timeoutSignal: AbortSignal | undefined;
let aborts = 0;
const hanging = new AutoApprover({
  enabled: () => true,
  attemptTimeoutMs: 5,
  classify: async (_request, { signal }) => {
    timeoutSignal = signal;
    signal.addEventListener("abort", () => aborts++);
    return await new Promise(() => {});
  },
});
assert.equal((await hanging.decide(request, context)).action, "ask");
assert.equal(timeoutSignal?.aborted, true);
assert.equal(aborts, 1);

// An outer abort is linked, but does not independently override a classifier verdict.
const preAborted = new AbortController();
preAborted.abort();
const ignoring = new AutoApprover({
  enabled: () => true,
  attemptTimeoutMs: 100,
  classify: async (_request, { signal }) => {
    assert.equal(signal.aborted, true);
    return approve;
  },
});
assert.equal((await ignoring.decide(request, context, preAborted.signal)).action, "approve");

const order: string[] = [];
let stream: ClassifierRegistry["streamSimple"] = () => ({ result: async () => response });
const registry: ClassifierRegistry = {
  find: (provider, id) => ({ provider, id }),
  streamSimple: (model, input, options) => {
    order.push(model.id);
    return stream(model, input, options);
  },
};
const make = (extra: Partial<ModelClassifierOptions> = {}) =>
  createModelClassifier({
    registry: () => registry,
    sessionModel: () => undefined,
    primary: "p/primary",
    fallbacks: ["p/fallback"],
    attemptTimeoutMs: 5,
    ...extra,
  });
const run = (classifier: ReturnType<typeof make>, signal = new AbortController().signal) =>
  classifier({} as ClassifierRequest, { signal, deadline: Date.now() + 1000 });
assert.equal((await run(make(), preAborted.signal)).failure, "infrastructure");
assert.deepEqual(order, []);
assert.equal((await run(make({ now: () => Infinity }))).failure, "infrastructure");
assert.deepEqual(order, []);

// Preparation failure advances exactly once. A successful response stops the fallback loop.
assert.equal(
  (
    await run(
      make({
        prepareModel: (model) => {
          if (model.id === "primary") throw new Error("auth unavailable");
          return { provider: "p", id: model.id };
        },
      }),
    )
  ).decision,
  "approve",
);
assert.deepEqual(order, ["fallback"]);
order.length = 0;

// Abort during preparation still starts the already-selected attempt with an aborted signal.
const duringPrepare = new AbortController();
stream = (_model, _input, { signal }) => {
  assert.equal(signal?.aborted, true);
  return { result: async () => response };
};
assert.equal(
  (
    await run(
      make({
        prepareModel: (model) => {
          duringPrepare.abort();
          return model;
        },
      }),
      duringPrepare.signal,
    )
  ).decision,
  "approve",
);
assert.deepEqual(order, ["primary"]);
order.length = 0;

// A live abort settles the current attempt and prevents starting the next model.
const live = new AbortController();
stream = (_model, _input, { signal }) => ({
  result: () =>
    new Promise((resolve) => {
      signal!.addEventListener("abort", () => resolve({ stopReason: "aborted" }));
      queueMicrotask(() => live.abort());
    }),
});
assert.equal((await run(make(), live.signal)).failure, "infrastructure");
assert.deepEqual(order, ["primary"]);

console.log("sandbox classifier deadline checks passed");
