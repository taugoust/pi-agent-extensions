import assert from "node:assert/strict";
import {
  parseDecision,
  step,
  type AssistantResponse,
  type Event,
  type State,
} from "./classifier-machine.js";

const model = { provider: "p", id: "primary" };
const progress = {
  selectors: ["p/primary", "p/fallback"],
  index: 0,
  failures: [],
  deadline: 5000,
  attemptTimeoutMs: 2000,
};
const attempt = { ...progress, name: "p/primary", timeoutMs: 2000 };
const budget: Event = {
  type: "budget-start",
  now: 1000,
  attempts: 2,
  attemptTimeoutMs: 2000,
  expires: NaN,
  expirySlackMs: 3000,
};
const verdict = { decision: "approve" as const, reason: "requested" };
const response = (decision: string): AssistantResponse => ({
  content: [
    { type: "toolCall", name: "approval_decision", arguments: { decision, reason: " ok " } },
  ],
});
const states: Record<string, State> = {
  "budget-idle": { kind: "budget-idle" },
  "budget-ready": { kind: "budget-ready" },
  context: { kind: "context", deadline: 5000, now: 1000 },
  classifying: { kind: "classifying", deadline: 5000, now: 1000, aborted: false },
  "models-idle": { kind: "models-idle" },
  next: { kind: "next", ...progress },
  resolving: { kind: "resolving", ...attempt },
  "registry-ready": { kind: "registry-ready", ...attempt },
  preparing: { kind: "preparing", ...attempt, model },
  calling: { kind: "calling", ...attempt },
  done: { kind: "done", verdict },
  "timer-idle": { kind: "timer-idle" },
  "timer-unarmed": { kind: "timer", armed: false, aborted: false },
  "timer-armed": { kind: "timer", armed: true, aborted: false },
  "timer-closed": { kind: "timer-closed" },
};
const events: Event[] = [
  { type: "budget-configured", configured: true },
  budget,
  { type: "context-ready" },
  { type: "context-failed", error: "context" },
  { type: "classifier-verdict", verdict },
  { type: "classifier-failed", error: "provider" },
  { type: "classifier-timeout" },
  { type: "classifier-abort" },
  {
    type: "models-start",
    primary: "p/primary",
    fallbacks: [],
    deadline: 5000,
    attemptTimeoutMs: 2000,
  },
  { type: "next", now: 1000, aborted: false },
  { type: "registry-observed", available: true },
  { type: "model-resolved", name: "p/primary", model },
  { type: "model-prepared" },
  { type: "model-failed", name: "p/primary", error: "auth" },
  { type: "model-response", response: response("approve") },
  { type: "timer-open", aborted: false },
  { type: "timer-arm" },
  { type: "timer-abort" },
  { type: "timer-signal-abort" },
  { type: "timer-expired" },
  { type: "timer-close" },
];
const allowed: Record<string, string[]> = {
  "budget-idle": ["budget-configured"],
  "budget-ready": ["budget-start"],
  context: ["context-ready", "context-failed"],
  classifying: [
    "classifier-verdict",
    "classifier-failed",
    "classifier-timeout",
    "classifier-abort",
  ],
  "models-idle": ["models-start"],
  next: ["next"],
  resolving: ["registry-observed", "model-failed"],
  "registry-ready": ["model-resolved", "model-failed"],
  preparing: ["model-prepared", "model-failed"],
  calling: ["model-response", "model-failed"],
  done: [],
  "timer-idle": ["timer-open"],
  "timer-unarmed": ["timer-arm", "timer-abort", "timer-close"],
  "timer-armed": ["timer-abort", "timer-signal-abort", "timer-expired", "timer-close"],
  "timer-closed": [],
};
// Every state/event pair is accepted or explicitly rejected, including late results and timers.
for (const [name, state] of Object.entries(states)) {
  for (const event of events) {
    const before = structuredClone(state);
    const result = step(state, event);
    assert.deepEqual(state, before);
    if (allowed[name].includes(event.type)) assert.equal(result.rejection, undefined, name);
    else {
      assert.equal(result.rejection, "unexpected-event", `${name} / ${event.type}`);
      assert.equal(result.state, state);
      assert.deepEqual(result.effects, []);
    }
  }
}
function next(state: State, event: Event) {
  const result = step(state, event);
  assert.equal(result.rejection, undefined);
  return result.state;
}
function done(state: State, failure?: "infrastructure" | "malformed") {
  assert.equal(state.kind, "done");
  if (state.kind !== "done") throw new Error("not done");
  assert.equal(state.verdict.failure, failure);
  if (failure) assert.equal(state.verdict.decision, "ask");
  return state.verdict;
}

done(
  next(states["budget-idle"], { type: "budget-configured", configured: false }),
  "infrastructure",
);
assert.equal(next(states["budget-idle"], events[0]).kind, "budget-ready");
assert.deepEqual(next(states["budget-ready"], budget), states.context);
assert.deepEqual(next(states["budget-ready"], { ...budget, attempts: 0 }), {
  kind: "context",
  deadline: 3000,
  now: 1000,
});
assert.deepEqual(next(states["budget-ready"], { ...budget, expires: 7000 }), {
  kind: "context",
  deadline: 4000,
  now: 1000,
});
assert.deepEqual(next(states["budget-ready"], { ...budget, expires: 5000 }), {
  kind: "context",
  deadline: 2000,
  now: 1000,
});
done(next(states["budget-ready"], { ...budget, expires: 4999 }), "infrastructure");
assert.deepEqual(next(states.context, { type: "context-ready" }), states.classifying);
done(next(states.context, { type: "context-failed", error: "broken" }), "infrastructure");
for (const event of [
  { type: "classifier-timeout" },
  { type: "classifier-failed", error: "broken" },
] as const)
  done(next(states.classifying, event), "infrastructure");
assert.deepEqual(step(states.classifying, { type: "classifier-timeout" }).effects, [
  { type: "abort" },
]);
const aborted = next(states.classifying, { type: "classifier-abort" });
assert.deepEqual(aborted, { ...states.classifying, aborted: true });
assert.deepEqual(step(aborted, { type: "classifier-abort" }).effects, [{ type: "abort" }]);
// Linking abort does not independently settle an uncooperative classifier.
assert.deepEqual(done(next(aborted, { type: "classifier-verdict", verdict })), verdict);
for (const invalid of [undefined, {}, { decision: "deny", reason: "no" }, { decision: "ask" }])
  done(
    next(states.classifying, { type: "classifier-verdict", verdict: invalid as typeof verdict }),
    "malformed",
  );
for (const decision of ["ask", "approve"] as const) {
  const value = { decision, reason: "", model: "exact/model", failure: "infrastructure" as const };
  assert.deepEqual(next(states.classifying, { type: "classifier-verdict", verdict: value }), {
    kind: "done",
    verdict: value,
  });
}
const started = next(states["models-idle"], {
  type: "models-start",
  primary: "  ",
  fallbacks: [" ", " p/fallback "],
  deadline: 5000,
  attemptTimeoutMs: 2000,
});
assert.deepEqual(started, { ...states.next, selectors: [undefined, "p/fallback"] });
assert.deepEqual(next(states.next, { type: "next", now: 1000, aborted: false }), states.resolving);
assert.deepEqual(next(started, { type: "next", now: 4500, aborted: false }), {
  ...attempt,
  selectors: [undefined, "p/fallback"],
  kind: "resolving",
  name: "session model",
  timeoutMs: 500,
});
for (const [state, event] of [
  [states.next, { type: "next", now: 5000, aborted: false }],
  [states.next, { type: "next", now: 1000, aborted: true }],
  [
    { ...progress, kind: "next", index: 2 },
    { type: "next", now: 1000, aborted: false },
  ],
] as [State, Event][])
  done(next(state, event), "infrastructure");
assert.deepEqual(
  next(states.resolving, { type: "registry-observed", available: true }),
  states["registry-ready"],
);
assert.deepEqual(next(states.resolving, { type: "registry-observed", available: false }), {
  ...progress,
  kind: "next",
  index: 1,
  failures: ["p/primary: no model registry"],
});
const prepared = next(states["registry-ready"], {
  type: "model-resolved",
  name: "selector",
  model,
  reasoning: "high",
});
assert.deepEqual(prepared, { ...states.preparing, reasoning: "high" });
assert.equal(next(prepared, { type: "model-prepared" }).kind, "calling");
for (const state of [
  states.resolving,
  states["registry-ready"],
  states.preparing,
  states.calling,
]) {
  assert.deepEqual(next(state, { type: "model-failed", name: "observed/name", error: "auth" }), {
    ...progress,
    kind: "next",
    index: 1,
    failures: ["observed/name: auth"],
  });
}
const unknown = next(states["registry-ready"], { type: "model-resolved", name: "p/missing" });
assert.deepEqual(
  next(
    { ...attempt, kind: "registry-ready", selectors: [undefined] },
    {
      type: "model-resolved",
      name: "session model",
    },
  ),
  {
    ...progress,
    kind: "next",
    selectors: [undefined],
    index: 1,
    failures: ["session model: no session model"],
  },
);
assert.deepEqual(unknown, {
  ...progress,
  kind: "next",
  index: 1,
  failures: ["p/missing: unknown model"],
});
assert.deepEqual(
  next(states["registry-ready"], {
    type: "model-resolved",
    name: "selector",
    model: { ...model, api: "pi-virtual" },
  }),
  {
    ...progress,
    kind: "next",
    index: 1,
    failures: ["p/primary: virtual model"],
  },
);
for (const stopReason of ["error", "aborted"]) {
  for (const errorMessage of [undefined, "provider failure"]) {
    assert.deepEqual(
      next(states.calling, { type: "model-response", response: { stopReason, errorMessage } }),
      {
        ...progress,
        kind: "next",
        index: 1,
        failures: [`p/primary: ${errorMessage || `request ${stopReason}`}`],
      },
    );
  }
}
for (const decision of ["ask", "approve"]) {
  const result = done(
    next(states.calling, { type: "model-response", response: response(decision) }),
  );
  assert.equal(result.decision, decision);
  assert.equal(result.model, "p/primary");
}
for (const malformed of [undefined, {}, response("deny"), { content: [{ type: "text" }] }])
  done(
    next(states.calling, { type: "model-response", response: malformed as AssistantResponse }),
    "malformed",
  );
// Fallbacks retain failure order and never continue after a valid ask or malformed answer.
let fallback = next(states.resolving, { type: "model-failed", name: "p/primary", error: "auth" });
fallback = next(fallback, { type: "next", now: 2000, aborted: false });
assert.equal(fallback.kind, "resolving");
fallback = next(fallback, { type: "model-failed", name: "p/fallback", error: "network" });
const exhausted = done(
  next(fallback, { type: "next", now: 3000, aborted: false }),
  "infrastructure",
);
assert.ok(exhausted.reason.indexOf("p/primary") < exhausted.reason.indexOf("p/fallback"));

assert.deepEqual(step(states["timer-idle"], { type: "timer-open", aborted: false }), {
  state: states["timer-unarmed"],
  effects: [],
});
assert.deepEqual(step(states["timer-idle"], { type: "timer-open", aborted: true }), {
  state: { kind: "timer", aborted: true, armed: false },
  effects: [{ type: "abort" }],
});
assert.deepEqual(next(states["timer-unarmed"], { type: "timer-arm" }), states["timer-armed"]);
for (const state of [states["timer-unarmed"], states["timer-armed"]]) {
  assert.deepEqual(step(state, { type: "timer-abort" }), {
    state: { ...state, aborted: true },
    effects: [{ type: "abort" }],
  });
  assert.equal(next(state, { type: "timer-close" }).kind, "timer-closed");
}
assert.deepEqual(step(states["timer-armed"], { type: "timer-signal-abort" }), {
  state: { kind: "timer", armed: true, aborted: true },
  effects: [{ type: "reject-attempt", error: "cancelled" }],
});
assert.deepEqual(step(states["timer-armed"], { type: "timer-expired" }), {
  state: states["timer-armed"],
  effects: [{ type: "abort" }, { type: "reject-attempt", error: "timed out" }],
});
// The shell executes abort before reject. Reentrant signal observations retain that order.
const timer = next(states["timer-armed"], { type: "timer-abort" });
assert.deepEqual(step(timer, { type: "timer-expired" }).effects, [
  { type: "abort" },
  { type: "reject-attempt", error: "timed out" },
]);

for (const content of [
  [],
  [response("approve").content![0], response("ask").content![0]],
  [{ type: "toolCall", name: "other", arguments: { decision: "approve", reason: "yes" } }],
  ...[
    undefined,
    null,
    "text",
    {},
    { decision: "ask", reason: 1 },
    { decision: "ask", reason: " " },
  ].map((arguments_) => [{ type: "toolCall", name: "approval_decision", arguments: arguments_ }]),
])
  assert.equal(parseDecision({ content }), undefined);
assert.equal(
  parseDecision({
    content: [
      {
        type: "toolCall",
        name: "approval_decision",
        arguments: { decision: "ask", reason: "a".repeat(600) },
      },
    ],
  })?.reason.length,
  500,
);
console.log("sandbox classifier machine checks passed");
