import assert from "node:assert/strict";
import { test } from "node:test";
import { step, TERMINAL_CHOICE, OTHER_CHOICE, CANCEL_CHOICE } from "./arbitration-machine.ts";

const question = {
  id: "scope",
  label: "Scope",
  prompt: "Which scope?",
  allowOther: true,
  options: [
    { value: "one", label: "Same" },
    { value: "two", label: "Same" },
  ],
};
const second = { ...question, id: "detail" };
const answer = { id: "scope", value: "one", label: "Same", wasCustom: false, index: 1 };
const frontend = () => ({
  kind: "frontend",
  phase: "pending",
  questions: [question, second],
  answers: [],
  remote: "pending",
});
const deadline = () => ({ kind: "deadline", phase: "created" });
const paseo = (questions = [question]) => ({
  kind: "paseo",
  phase: "created",
  questions,
  answers: [],
  index: 0,
  hasInput: false,
});
const bridge = (fields = {}) => ({
  type: "bridge",
  availability: "connected",
  hasInput: true,
  aborted: false,
  ...fields,
});
const choice = (value, fields = {}) => ({
  type: "choice",
  choice: value,
  aborted: false,
  connection: "connected",
  hasInput: true,
  ...fields,
});
const input = (value, fields = {}) => ({
  type: "input",
  value,
  aborted: false,
  connection: "connected",
  ...fields,
});
const types = (transition) => transition.effects.map((effect) => effect.type);
function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}
function advance(state, event) {
  const before = structuredClone(state);
  const result = step(freeze(state), freeze(event));
  assert.deepEqual(state, before);
  assert.equal(result.rejection, undefined);
  return result;
}
function rejected(state, event, reason) {
  const result = step(freeze(state), freeze(event));
  assert.equal(result.state, state);
  assert.deepEqual(result.effects, []);
  assert.equal(result.rejection, reason);
}

test("deadline start and pre-aborted caller", () => {
  assert.deepEqual(advance(deadline(), { type: "deadline-start", aborted: false }), {
    state: { kind: "deadline", phase: "pending" },
    effects: [{ type: "arm-deadline" }, { type: "run" }],
  });
  const early = advance(deadline(), { type: "deadline-start", aborted: true });
  assert.equal(early.state.phase, "settled");
  assert.deepEqual(early.effects, [{ type: "settle-deadline", outcome: "aborted" }]);
});
for (const [event, effects] of [
  [
    { type: "run-result", value: { opaque: "result" } },
    [{ type: "settle-deadline", outcome: "returned", value: { opaque: "result" } }],
  ],
  [
    { type: "run-error", error: "failure" },
    [{ type: "settle-deadline", outcome: "failed", error: "failure" }],
  ],
  [
    { type: "timeout" },
    [
      { type: "settle-deadline", outcome: "timeout" },
      { type: "abort-run", reason: "timeout" },
    ],
  ],
  [
    { type: "caller-abort" },
    [
      { type: "settle-deadline", outcome: "aborted" },
      { type: "abort-run", reason: "caller" },
    ],
  ],
])
  test(`deadline ${event.type} wins once and resolves before aborting transports`, () => {
    const pending = advance(deadline(), { type: "deadline-start", aborted: false }).state;
    const won = advance(pending, event);
    assert.equal(won.state.phase, "settled");
    assert.deepEqual(won.effects, effects);
    for (const late of [
      { type: "timeout" },
      { type: "caller-abort" },
      { type: "run-result", value: "late" },
      { type: "run-error", error: "late" },
    ])
      rejected(won.state, late, "completed");
    const closed = advance(won.state, { type: "deadline-close" });
    assert.equal(closed.state.phase, "closed");
    assert.deepEqual(closed.effects, [
      { type: "cleanup-deadline" },
      { type: "abort-run", reason: "cleanup" },
    ]);
  });

test("deadline retains human cancellation on caller abort but not timeout", () => {
  const pending = advance(deadline(), { type: "deadline-start", aborted: false }).state;
  const remembered = advance(pending, { type: "human-cancellation", value: "human" });
  assert.equal(remembered.state.phase, "pending");
  assert.deepEqual(remembered.effects, []);
  const aborted = advance(remembered.state, { type: "caller-abort" });
  assert.deepEqual(aborted.effects, [
    { type: "settle-deadline", outcome: "returned", value: "human" },
    { type: "abort-run", reason: "caller" },
  ]);
  rejected(aborted.state, { type: "human-cancellation", value: "late" }, "completed");
  assert.deepEqual(advance(remembered.state, { type: "timeout" }).effects, [
    { type: "settle-deadline", outcome: "timeout" },
    { type: "abort-run", reason: "timeout" },
  ]);
});

test("frontend transport rejection is terminal and does not manufacture an answer", () => {
  const result = advance(frontend(), { type: "frontend-error", error: "failure" });
  assert.equal(result.state.phase, "failed");
  assert.deepEqual(result.effects, [
    { type: "abort-remote" },
    { type: "reject", error: "failure" },
  ]);
  rejected(result.state, { type: "timeout" }, "completed");
});

test("local pending answers replace in insertion order without mutating state", () => {
  let state = advance(frontend(), { type: "local-answer", answer }).state;
  state = advance(state, { type: "local-answer", answer: { ...answer, id: "detail" } }).state;
  state = advance(state, { type: "local-answer", answer: { ...answer, value: "two" } }).state;
  assert.deepEqual(
    state.answers.map((a) => [a.id, a.value]),
    [
      ["scope", "two"],
      ["detail", "one"],
    ],
  );
  const won = advance(state, { type: "local-submit", cancelled: false });
  assert.equal(won.state.result.answers, state.answers);
  assert.equal(won.state.result.cancelled, false);
  assert.deepEqual(types(won), ["abort-remote", "complete-local", "resolve"]);
});

test("an independently resolved local UI promise wins without manufacturing cancellation", () => {
  const result = { questions: [question], answers: [answer], cancelled: false };
  const won = advance(frontend(), { type: "local-result", result });
  assert.equal(won.state.result, result);
  assert.deepEqual(types(won), ["abort-remote", "complete-local", "resolve"]);
});

test("local cancel preserves partial answers and aborts the agent only after latching", () => {
  const state = advance(frontend(), { type: "local-answer", answer }).state;
  const won = advance(state, { type: "local-submit", cancelled: true });
  assert.equal(won.state.phase, "resolved");
  assert.equal(won.state.result.cancelledByHuman, true);
  assert.deepEqual(won.state.result.answers, [answer]);
  assert.deepEqual(types(won), ["abort-remote", "abort-agent", "complete-local", "resolve"]);
});

for (const value of [
  undefined,
  null,
  false,
  "answer",
  {},
  { answers: {} },
  { answers: [] },
  { answers: [null, { id: "unknown" }] },
  { cancelled: true },
])
  test(`invalid external evidence ${JSON.stringify(value)}`, () => {
    rejected(frontend(), { type: "external-answer", answer: value }, "invalid-external-answer");
  });
test("external partial answers retain filtering and coercion compatibility", () => {
  const won = advance(frontend(), {
    type: "external-answer",
    answer: {
      answers: [null, { id: "unknown" }, { id: "scope", label: 17, wasCustom: 1, index: "2" }],
    },
  });
  assert.deepEqual(won.state.result.answers, [
    { id: "scope", value: "17", label: "17", wasCustom: true, index: undefined },
  ]);
  assert.deepEqual(types(won), ["abort-remote", "complete-local", "resolve"]);
});
test("external complete and duplicate answers retain their original order", () => {
  const answers = [answer, { ...answer, id: "detail" }, { ...answer, value: "two" }];
  const won = advance(frontend(), { type: "external-answer", answer: { answers } });
  assert.deepEqual(won.state.result.answers, answers);
});
test("external cancellation has human provenance but does not stop the agent", () => {
  const won = advance(frontend(), {
    type: "external-answer",
    answer: {
      cancelled: true,
      answers: [],
    },
  });
  assert.equal(won.state.result.cancelledByHuman, true);
  assert.deepEqual(types(won), ["abort-remote", "complete-local", "resolve"]);
});
test("external normalization preserves value-only, empty and numeric-index answers", () => {
  const won = advance(frontend(), {
    type: "external-answer",
    answer: {
      answers: [{ id: "scope", value: "one", index: 2 }, { id: "detail" }],
    },
  });
  assert.deepEqual(won.state.result.answers, [
    { id: "scope", value: "one", label: "one", index: 2, wasCustom: false },
    { id: "detail", value: "", label: "", index: undefined, wasCustom: false },
  ]);
});
for (const outcome of [null, { kind: "terminal" }])
  test(`remote ${JSON.stringify(outcome)} leaves the terminal usable`, () => {
    const handoff = advance(frontend(), { type: "remote-result", outcome });
    assert.equal(handoff.state.phase, "pending");
    assert.equal(handoff.state.remote, "terminal");
    assert.deepEqual(handoff.effects, []);
    advance(handoff.state, { type: "local-submit", cancelled: false });
    rejected(handoff.state, { type: "remote-result", outcome }, "wrong-phase");
  });
for (const outcome of [
  { kind: "answered", answers: [answer] },
  { kind: "cancelled" },
  { kind: "cancelled", reason: "declined" },
  { kind: "cancelled", byUser: true },
])
  test(`remote winner ${JSON.stringify(outcome)}`, () => {
    const won = advance(frontend(), { type: "remote-result", outcome });
    assert.deepEqual(won.state.result.answers, outcome.answers ?? []);
    assert.equal(won.state.result.cancelled, outcome.kind === "cancelled");
    assert.equal(won.state.result.cancelledByHuman, outcome.byUser);
    assert.equal(
      won.state.result.failure?.code,
      outcome.kind === "cancelled" && !outcome.byUser ? "interaction_unavailable" : undefined,
    );
    assert.equal(won.state.result.failure?.reason, outcome.reason);
    assert.deepEqual(types(won), [
      ...(outcome.byUser ? ["abort-agent"] : []),
      "complete-local",
      "resolve",
    ]);
  });
for (const type of ["timeout", "caller-abort"])
  test(`frontend ${type} discards partial answers and is never human cancellation`, () => {
    const pending = advance(frontend(), { type: "local-answer", answer }).state;
    const won = advance(pending, { type });
    assert.deepEqual(won.state.result.answers, []);
    assert.equal(won.state.result.cancelledByHuman, undefined);
    assert.equal(won.state.result.timedOut, type === "timeout" ? true : undefined);
    assert.equal(won.state.result.cancelled, type === "caller-abort");
    assert.deepEqual(types(won), ["abort-remote", "complete-local", "resolve"]);
  });
const completions = [
  { type: "local-result", result: { questions: [question], answers: [answer], cancelled: false } },
  { type: "local-submit", cancelled: false },
  { type: "local-submit", cancelled: true },
  { type: "external-answer", answer: { answers: [answer] } },
  { type: "remote-result", outcome: { kind: "answered", answers: [answer] } },
  { type: "remote-result", outcome: { kind: "cancelled", byUser: true } },
  { type: "remote-result", outcome: { kind: "cancelled" } },
  { type: "timeout" },
  { type: "caller-abort" },
];
for (const first of completions)
  test(`all competing completions lose after ${JSON.stringify(first)}`, () => {
    const won = advance(frontend(), first);
    for (const late of [...completions, { type: "local-answer", answer }])
      rejected(won.state, late, "completed");
    const publication = advance(won.state, { type: "publish" });
    if (won.state.result.failure) {
      assert.equal(publication.state.phase, "published");
      assert.deepEqual(publication.effects, []);
    } else {
      assert.deepEqual(publication.effects, [{ type: "publish", result: won.state.result }]);
      const published = advance(publication.state, { type: "published" });
      assert.equal(published.state.phase, "published");
      rejected(published.state, first, "completed");
    }
  });

for (const [fields, outcome] of [
  [{ availability: "absent", aborted: true }, null],
  [{ availability: "unknown" }, { kind: "cancelled", reason: "bridge-unknown" }],
  [{ aborted: true }, { kind: "cancelled", reason: "aborted" }],
])
  test(`Paseo bridge evidence ${JSON.stringify(fields)}`, () => {
    const result = advance(paseo(), bridge(fields));
    assert.equal(result.state.phase, "settled");
    assert.deepEqual(result.effects, [{ type: "remote-complete", outcome }]);
  });
test("empty remote questionnaire completes without opening a card", () => {
  for (const aborted of [false, true])
    assert.deepEqual(advance(paseo([]), bridge({ aborted })).effects, [
      { type: "remote-complete", outcome: { kind: "answered", answers: [] } },
    ]);
});
test("remote selected and literal custom answers progress in order", () => {
  let result = advance(paseo([question, second]), bridge());
  assert.deepEqual(result.effects, [{ type: "select", index: 0 }]);
  result = advance(result.state, choice("2. Same"));
  assert.deepEqual(result.effects, [{ type: "select", index: 1 }]);
  result = advance(result.state, choice(OTHER_CHOICE));
  assert.deepEqual(result.effects, [{ type: "input", index: 1 }]);
  result = advance(result.state, input("  literal\nanswer  "));
  assert.deepEqual(result.effects, [
    {
      type: "remote-complete",
      outcome: {
        kind: "answered",
        answers: [
          { ...answer, value: "two", index: 2 },
          {
            id: "detail",
            value: "  literal\nanswer  ",
            label: "  literal\nanswer  ",
            wasCustom: true,
          },
        ],
      },
    },
  ]);
});
test("remote custom answer also advances to another selected card", () => {
  let state = advance(paseo([question, second]), bridge()).state;
  state = advance(state, choice(OTHER_CHOICE)).state;
  const next = advance(state, input("custom"));
  assert.deepEqual(next.effects, [{ type: "select", index: 1 }]);
  assert.equal(advance(next.state, choice("1. Same")).state.phase, "settled");
});
for (const [questions, hasInput] of [
  [[question], false],
  [[{ ...question, allowOther: false }], true],
])
  test(`unavailable custom input fails closed ${hasInput}`, () => {
    const state = advance(paseo(questions), bridge({ hasInput })).state;
    assert.deepEqual(advance(state, choice(OTHER_CHOICE, { hasInput })).effects, [
      { type: "remote-complete", outcome: { kind: "cancelled", reason: "unknown-choice" } },
    ]);
  });
for (const phase of ["selecting", "input"]) {
  const pending = () => {
    const selected = advance(paseo(), bridge()).state;
    return phase === "input" ? advance(selected, choice(OTHER_CHOICE)).state : selected;
  };
  const reply = phase === "input" ? input : choice;
  for (const connection of ["connected", "disconnected", "unknown"])
    test(`undefined remote ${phase} reply with ${connection} evidence`, () => {
      const result = advance(pending(), reply(undefined, { connection }));
      assert.deepEqual(result.effects, [
        {
          type: "remote-complete",
          outcome:
            connection === "disconnected"
              ? { kind: "terminal" }
              : { kind: "cancelled", reason: "declined" },
        },
      ]);
    });
  test(`abort and transport failure in remote ${phase} are not human cancellation`, () => {
    for (const [event, reason] of [
      [
        reply(phase === "input" ? "custom" : CANCEL_CHOICE, {
          aborted: true,
          connection: "disconnected",
        }),
        "aborted",
      ],
      [{ type: "transport-error" }, "transport-error"],
    ])
      assert.deepEqual(advance(pending(), event).effects, [
        { type: "remote-complete", outcome: { kind: "cancelled", reason } },
      ]);
  });
}
for (const [value, outcome] of [
  [TERMINAL_CHOICE, { kind: "terminal" }],
  [CANCEL_CHOICE, { kind: "cancelled", byUser: true }],
  ["unknown", { kind: "cancelled", reason: "unknown-choice" }],
])
  test(`remote selection ${value}`, () => {
    const state = advance(paseo(), bridge()).state;
    assert.deepEqual(advance(state, choice(value)).effects, [{ type: "remote-complete", outcome }]);
  });
for (const value of ["", " \n\t "])
  test(`blank remote input ${JSON.stringify(value)} is the user cancelling`, () => {
    let state = advance(paseo(), bridge()).state;
    state = advance(state, choice(OTHER_CHOICE)).state;
    assert.deepEqual(advance(state, input(value)).effects, [
      { type: "remote-complete", outcome: { kind: "cancelled", byUser: true } },
    ]);
  });

test("every event rejected in an incompatible phase is explicit and effect-free", () => {
  const events = [
    { type: "deadline-start", aborted: false },
    { type: "deadline-close" },
    { type: "run-result", value: 1 },
    { type: "run-error", error: 1 },
    { type: "timeout" },
    { type: "caller-abort" },
    { type: "local-answer", answer },
    { type: "local-submit", cancelled: false },
    {
      type: "local-result",
      result: { questions: [question], answers: [answer], cancelled: false },
    },
    { type: "external-answer", answer: {} },
    { type: "remote-result", outcome: null },
    { type: "publish" },
    { type: "published" },
    { type: "frontend-error", error: "failure" },
    { type: "human-cancellation", value: "human" },
    bridge(),
    choice("1. Same"),
    input("custom"),
    { type: "transport-error" },
  ];
  const states = [
    [deadline(), ["deadline-start"], "completed"],
    [
      { kind: "deadline", phase: "pending" },
      ["run-result", "run-error", "timeout", "caller-abort", "human-cancellation"],
      "wrong-phase",
    ],
    [{ kind: "deadline", phase: "settled" }, ["deadline-close"], "completed"],
    [{ kind: "deadline", phase: "closed" }, [], "completed"],
    [
      frontend(),
      [
        "local-answer",
        "local-submit",
        "local-result",
        "external-answer",
        "remote-result",
        "timeout",
        "caller-abort",
        "frontend-error",
      ],
      "wrong-phase",
    ],
    [advance(frontend(), { type: "timeout" }).state, ["publish"], "completed"],
    [{ ...frontend(), phase: "publishing" }, ["published"], "completed"],
    [{ ...frontend(), phase: "published" }, [], "completed"],
    [{ ...frontend(), phase: "failed" }, [], "completed"],
    [paseo(), ["bridge"], "wrong-phase"],
    [advance(paseo(), bridge()).state, ["choice", "transport-error"], "wrong-phase"],
    [
      advance(advance(paseo(), bridge()).state, choice(OTHER_CHOICE)).state,
      ["input", "transport-error"],
      "wrong-phase",
    ],
    [{ ...paseo(), phase: "settled" }, [], "completed"],
  ];
  for (const [state, allowed, reason] of states)
    for (const event of events) {
      if (allowed.includes(event.type)) continue;
      const special =
        (state.kind === "deadline" && ["deadline-start", "deadline-close"].includes(event.type)) ||
        (state.kind === "frontend" && ["publish", "published"].includes(event.type));
      rejected(state, event, special ? "wrong-phase" : reason);
    }
});
