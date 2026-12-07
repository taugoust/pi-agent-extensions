import { test } from "node:test";
import assert from "node:assert/strict";
import { initialState, step, type State, type Event } from "./goal-questions-machine.ts";
const input = {
  kind: "questionnaire" as const,
  questions: [
    { id: "q", prompt: "Choose", options: [{ value: "yes", label: "Yes" }], allowOther: false },
  ],
};
const ask: Event = {
  type: "ask",
  id: "11111111-1111-4111-8111-111111111111",
  now: 10,
  input,
  aborted: false,
  attachmentsAvailable: false,
  attachmentIds: [],
};
const answer = {
  kind: "questionnaire" as const,
  cancelled: false,
  answers: [{ id: "q", value: "yes", wasCustom: false }],
};
const reply = { questionId: ask.id, questionRevision: 1, workerEpoch: "epoch", answer };
const response: Event = {
  type: "answer",
  reply,
  requestId: "request",
  fingerprint: "a".repeat(64),
  now: 5,
};
function next(state: State, event: Event) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.ok("state" in result);
  return result.state;
}
function rejected(state: State, event: Event) {
  assert.ok("rejection" in step(state, event));
}
test("question lifecycle and receipt retry transitions", () => {
  const empty = initialState("epoch");
  const pending = next(empty, ask);
  assert.equal(pending.questions[0].status, "pending");
  const answered = next(pending, response);
  assert.equal(answered.questions[0].status, "answered");
  assert.equal(answered.questions[0].answeredAt, 10);
  assert.deepEqual(next(answered, response), answered);
  const cancelledAnswer = next(pending, {
    ...response,
    reply: { ...reply, answer: { ...answer, cancelled: true, answers: [] } },
  });
  assert.equal(cancelledAnswer.questions[0].status, "cancelled");
  const cancelled = next(pending, { type: "cancel", id: ask.id, now: 20 });
  assert.equal(cancelled.questions[0].status, "cancelled");
  assert.equal(cancelled.pending.length, 0);
  assert.deepEqual(next(cancelled, { type: "cancel", id: ask.id, now: 30 }), cancelled);
  assert.deepEqual(next(empty, { type: "cancel", id: "missing", now: 30 }), empty);
  assert.deepEqual(next(empty, { type: "reload", now: 30 }), empty);
  assert.equal(next(pending, { type: "reload", now: 30 }).questions[0].status, "cancelled");
  assert.equal(next(pending, { type: "forget", id: ask.id }).pending.length, 0);
  assert.equal(next(empty, { type: "close" }).closed, true);
});
test("all request and reply rejection guards", () => {
  const empty = initialState("epoch"),
    pending = next(empty, ask);
  rejected({ ...empty, closed: true }, ask);
  rejected(empty, { ...ask, aborted: true });
  rejected(empty, { ...ask, input: { kind: "invalid" } as any });
  rejected(empty, { ...ask, input: { ...input, questions: [] } });
  rejected({ ...empty, pending: ["1", "2", "3", "4"] }, ask);
  rejected(empty, {
    ...ask,
    input: { ...input, questions: [{ ...input.questions[0], attachmentIds: ["ref"] }] },
  });
  rejected({ ...pending, closed: true }, response);
  for (const patch of [
    { workerEpoch: "other" },
    { questionId: "missing" },
    { questionRevision: 2 },
    { answer: { ...answer, answers: [{ id: "q", value: "no", wasCustom: false }] } },
    { answer: { kind: "invalid" } },
  ])
    rejected(pending, { ...response, reply: { ...reply, ...patch } } as Event);
  for (const requestId of ["", "x".repeat(257)]) rejected(pending, { ...response, requestId });
  rejected({ ...pending, pending: [] }, response);
  rejected(
    { ...pending, questions: [{ ...pending.questions[0], workerEpoch: "other" }] },
    response,
  );
  rejected(next(pending, { type: "cancel", id: ask.id, now: 20 }), response);
  rejected(next(pending, response), { ...response, fingerprint: "b".repeat(64) });
  rejected(
    { ...pending, receipts: Array.from({ length: 256 }, (_, i) => [`r${i}`, "a".repeat(64)]) },
    response,
  );
});
test("restore validation and epoch-bound receipts", () => {
  const empty = initialState("epoch"),
    pending = next(empty, ask);
  const restore: Event = {
    type: "restore",
    questions: pending.questions,
    truncated: undefined,
    receipts: [["r", "a".repeat(64)]],
    workerEpoch: "epoch",
  };
  assert.equal(next(empty, restore).receipts.length, 1);
  assert.equal(next(empty, { ...restore, workerEpoch: "old" }).receipts.length, 0);
  rejected(empty, { ...restore, questions: [{ invalid: true }] as any });
  for (const receipts of [
    null,
    [["", "a".repeat(64)]],
    [["r", "bad"]],
    [[1, "a".repeat(64)]],
    [["x".repeat(257), "a".repeat(64)]],
    [["r"]],
    Array(257).fill(["r", "a".repeat(64)]),
  ])
    rejected(empty, { ...restore, receipts } as Event);
});
test("history pruning and attachment retention", () => {
  let state = initialState("epoch");
  for (let i = 0; i < 101; i++) {
    state = next(state, { ...ask, id: `${i}`, attachmentsAvailable: true, attachmentIds: ["ref"] });
    state = next(state, { type: "cancel", id: `${i}`, now: 20 });
  }
  const pending = next(initialState("epoch"), ask);
  rejected(
    {
      ...pending,
      pending: [],
      questions: Array.from({ length: 101 }, (_, i) => ({ ...pending.questions[0], id: `${i}` })),
    },
    ask,
  );
  assert.equal(state.truncated, true);
  assert.ok(state.questions.length <= 100);
  assert.deepEqual(state.questions.at(-1)?.attachmentIds, ["ref"]);
});
