import { test } from "node:test";
import { createLifetime } from "../shared/runtime-lifetime.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { configureGoalBackend, goalBackendSettings } from "../shared/goal-backend-settings.ts";
import { TaskwarriorGoalBackend } from "./taskwarrior-goal-backend.ts";
import {
  GuidanceBroker,
  guidanceTarget,
  requestGuidance,
  guidanceRebinding,
  guidanceChildScope,
} from "../subagent/guidance.ts";
import {
  recordGuidanceQuestion,
  recordQuestionnaireQuestion,
  recordLegacyQuestion,
  recordLegacyAnswer,
  currentGoalQuestionHistory,
} from "../shared/goal-question-journal.ts";
import {
  boundGoalQuestionHistory,
  type GoalQuestionHistoryEvent,
} from "../shared/goal-question-history.ts";
import { createGoalQuestions } from "./goal-questions.ts";
import { emptyGoalStory } from "./goal-story-machine.ts";
import { mergeGoalStory } from "./goal-story-updates.ts";
import type {
  GuidanceBinding,
  GuidanceRecord,
  GuidanceUpstream,
} from "../shared/guidance-contract.ts";
import { installDelegatedChildGoal } from "./delegated-child.ts";

const input = {
  kind: "questionnaire" as const,
  questions: [
    {
      id: "choice",
      prompt: "Which option?",
      allowOther: false,
      options: [{ value: "a", label: "A" }],
    },
  ],
};
const answer = {
  kind: "questionnaire" as const,
  cancelled: false,
  answers: [{ id: "choice", value: "a", wasCustom: false }],
};

const guidanceAnswer = { kind: "guidance" as const, guidance: "Actual answer" };
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "goal-question-history-"));
  const previous = goalBackendSettings();
  configureGoalBackend({ taskData: join(root, "tasks"), nodeBinary: process.execPath });
  const id = randomUUID(),
    owner = randomUUID(),
    events = new EventEmitter();
  const store = new TaskwarriorGoalBackend(owner, goalBackendSettings());
  await store.load();
  const state = {
    version: 1 as const,
    revision: 1,
    entries: [
      {
        id,
        revision: 1,
        text: "Retrospective",
        status: "paused" as const,
        tasks: [],
        child: null,
        tokenBudget: null,
        tokensUsed: 0,
        automaticTurns: 0,
        noProgressTurns: 0,
        summary: null,
        waiting: null,
      },
    ],
  };
  await store.save(state);
  const brokers: GuidanceBroker[] = [];
  async function broker(
    sessionId: string,
    upstream?: GuidanceUpstream,
    observed: (record: GuidanceRecord) => void = () => {},
  ) {
    const result = new GuidanceBroker(
      sessionId,
      join(root, "guidance"),
      (record) => events.emit(sessionId, record),
      upstream,
      {
        async observe(record) {
          await recordGuidanceQuestion(record);
          observed(record);
        },
        archive() {},
        hasRequest: () => false,
      },
    );
    await result.start();
    brokers.push(result);
    return result;
  }
  function bind(broker: GuidanceBroker, childId: string, goalId?: string) {
    return broker.bind({
      ownerSessionId: broker.ownerSessionId,
      taskId: `task-${childId}`,
      childId,
      attempt: 1,
      workerEpoch: `epoch-${childId}`,
      ...(goalId ? { goalId } : {}),
    });
  }
  function upstream(binding: GuidanceBinding): GuidanceUpstream {
    return Object.assign(
      (input: any, signal?: AbortSignal, requestId?: string) =>
        requestGuidance(binding, `runtime-${binding.scope.childId}`, input, signal, requestId),
      { scope: binding.scope },
    );
  }
  return {
    root,
    id,
    owner,
    state,
    store,
    broker,
    bind,
    upstream,
    next: async (owner: string) => (await once(events, owner))[0] as GuidanceRecord,
    history: () => new TaskwarriorGoalBackend(owner, goalBackendSettings()).questionHistory(id),
    async close() {
      for (const broker of brokers.reverse()) await broker.close();
      configureGoalBackend(previous);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("questionnaires append actual ask and answer before promise resolution", async () => {
  const f = await fixture();
  try {
    const actor = {
      kind: "agent" as const,
      sessionId: "coordinator",
      childId: "coord",
      workerEpoch: "e",
    };
    const service = createGoalQuestions(f.id, "e", [], () => {}, {
      lifetime: createLifetime(),
      observe: (q, kind) => recordQuestionnaireQuestion(f.id, actor, q, kind),
    });
    const pending = service.request(input);
    const q = service.snapshot()[0];
    assert.deepEqual((await f.history())[0].actor, actor);
    assert.equal((await f.history())[0].kind, "asked");
    const reply = { questionId: q.id, questionRevision: 1, workerEpoch: "e", answer };
    await service.answer(reply, "receipt");
    assert.deepEqual(await pending, answer);
    const retained = await f.history();
    assert.deepEqual(
      retained.map((event) => event.kind),
      ["asked", "answered"],
    );
    assert.equal(retained[1].actor.kind, "user");
    assert.equal(retained[1].text, JSON.stringify(answer));
    assert.ok(retained[1].at >= retained[0].at);
    await service.answer(reply, "receipt");
    assert.deepEqual(await f.history(), retained);
    // A later catalog save based on a snapshot from before the ask cannot erase history.
    f.state.revision++;
    await f.store.save(f.state);
    assert.deepEqual(await f.history(), retained);
    service.dispose();
  } finally {
    await f.close();
  }
});

test("current history uses the initial child binding before any policy edits", async () => {
  const f = await fixture();
  let release: (() => void) | undefined;
  try {
    const broker = await f.broker(f.owner);
    const binding = f.bind(broker, "coord", f.id);
    await recordLegacyQuestion(binding.scope, "question", "Actual initial question");
    release = installDelegatedChildGoal({
      sessionId: "coordinator",
      snapshot: () => ({ entryId: f.id }),
    });
    assert.deepEqual(await currentGoalQuestionHistory("coordinator"), await f.history());
    assert.equal(await currentGoalQuestionHistory("unrelated-session"), undefined);
  } finally {
    release?.();
    await f.close();
  }
});

test("actual human cancellation records an answer, not abort or restored waiters", async () => {
  const f = await fixture();
  try {
    const branch: any[] = [];
    const observe = (q: any, kind: "asked" | "answered") =>
      recordQuestionnaireQuestion(
        f.id,
        { kind: "agent", childId: "coord", workerEpoch: "epoch" },
        q,
        kind,
      );
    const service = createGoalQuestions(
      f.id,
      "epoch",
      branch,
      (data) => branch.push({ type: "custom", customType: "delegated-goal-questions-v1", data }),
      { observe, lifetime: createLifetime() },
    );
    const cancelled = service.request(input);
    const question = service.snapshot()[0];
    await service.answer(
      {
        questionId: question.id,
        questionRevision: 1,
        workerEpoch: "epoch",
        answer: { kind: "questionnaire", cancelled: true, answers: [] },
      },
      "human-cancel",
    );
    assert.equal((await cancelled).cancelled, true);
    assert.equal((await f.history()).at(-1)?.actor.kind, "user");
    const abort = new AbortController();
    const aborted = assert.rejects(service.request(input, abort.signal));
    abort.abort();
    await aborted;
    const before = await f.history();
    assert.equal(before.at(-1)?.kind, "asked");
    const restored = createGoalQuestions(f.id, "replacement", branch, () => {}, {
      observe,
      lifetime: createLifetime(),
    });
    assert.deepEqual(await f.history(), before);
    service.dispose();
    restored.dispose();
  } finally {
    await f.close();
  }
});

test("history observer failure cannot change guidance acceptance or replies", async () => {
  const f = await fixture();
  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args) => {
    errors.push(args);
  };
  try {
    const broker = await f.broker(f.owner, undefined, () => {
      throw Error("storage unavailable");
    });
    const binding = f.bind(broker, "coord", f.id);
    const notice = f.next(f.owner);
    const pending = requestGuidance(binding, "runtime", { kind: "guidance", prompt: "Decision" });
    const record = await notice;
    await broker.reply(guidanceTarget(record), "reply", guidanceAnswer);
    assert.deepEqual(await pending, guidanceAnswer);
    assert.equal(errors.length, 2);
    assert.equal((await f.history()).at(-1)?.kind, "answered");
  } finally {
    console.error = original;
    await f.close();
  }
});

test("deep guidance retains membership, routes and the ultimate answering agent", async () => {
  const f = await fixture();
  try {
    const root = await f.broker(f.owner);
    let binding = f.bind(root, "coordinator", f.id);
    const chain = [root];
    for (let depth = 1; depth <= 3; depth++) {
      const broker = await f.broker(`depth-${depth}`, f.upstream(binding));
      chain.push(broker);
      binding = f.bind(broker, `worker-${depth}`);
      assert.equal(binding.scope.goalId, f.id);
    }
    let notice = f.next(chain.at(-1)!.ownerSessionId);
    const pending = requestGuidance(binding, "deep-runtime", {
      kind: "guidance",
      prompt: "Select design",
      context: "Deep context",
    });
    let record = await notice;
    const initialRequest = record.requestId;
    const flights: Promise<unknown>[] = [];
    for (let depth = chain.length - 1; depth > 0; depth--) {
      notice = f.next(chain[depth - 1].ownerSessionId);
      flights.push(chain[depth].forward(guidanceTarget(record)));
      record = await notice;
    }
    await root.reply(guidanceTarget(record), "root-answer", {
      kind: "guidance",
      guidance: "Use the existing design",
    });
    await Promise.all(flights);
    assert.deepEqual(await pending, { kind: "guidance", guidance: "Use the existing design" });
    const history = await f.history();
    const asks = history.filter((event) => event.kind === "asked");
    const replies = history.filter((event) => event.kind === "answered");
    assert.equal(asks.length, 4);
    assert.equal(replies.length, 4);
    assert.equal(asks[0].actor.childId, binding.scope.childId);
    assert.ok(replies.every((event) => event.actor.sessionId === f.owner));
    assert.equal(
      history.find((event) => event.kind === "answered" && event.questionId === initialRequest)
        ?.route,
      "escalated",
    );
    for (const event of history.filter((event) => event.kind === "routed"))
      assert.ok(asks.some((ask) => ask.questionId === event.relatedQuestionId));
    // Read the same durable journal from a fresh broker/runtime and a fresh backend.
    await root.close();
    const restarted = new GuidanceBroker(f.owner, join(f.root, "guidance"));
    await restarted.start();
    assert.equal(restarted.list()[0].receipt?.answer.kind, "guidance");
    assert.deepEqual(await f.history(), history);
    await restarted.close();
  } finally {
    await f.close();
  }
});

test("human guidance traverses coordinators and retains only actual human answers", async () => {
  const f = await fixture();
  try {
    const root = await f.broker(f.owner);
    const coordinator = f.bind(root, "coordinator", f.id);
    const middle = await f.broker("middle", f.upstream(coordinator));
    const child = f.bind(middle, "child");
    const notice = f.next(f.owner);
    const pending = requestGuidance(child, "runtime", { kind: "human", questionnaire: input });
    const record = await notice;
    await assert.rejects(() =>
      root.reply(guidanceTarget(record), "model", { kind: "guidance", guidance: "a" }),
    );
    await root.askHuman(guidanceTarget(record), async (actual) => {
      assert.deepEqual(actual, input);
      return answer;
    });
    assert.deepEqual(await pending, { kind: "human", answer });
    const replies = (await f.history()).filter((event) => event.kind === "answered");
    assert.equal(replies.length, 2);
    assert.ok(replies.every((event) => event.actor.kind === "user" && event.route === "user"));
  } finally {
    await f.close();
  }
});

test("legacy replies correlate one exact child epoch and retain ambiguity", async () => {
  const f = await fixture();
  try {
    const root = await f.broker(f.owner);
    const binding = f.bind(root, "coordinator", f.id);
    const { scope } = binding;
    await recordLegacyQuestion(scope, "one", "First question", "worker-session");
    await recordLegacyAnswer(scope, "reply-one", "First answer", f.owner);
    assert.equal((await f.history()).at(-1)?.questionId, "one");
    await recordLegacyQuestion(scope, "two", "Second question");
    await recordLegacyQuestion(scope, "three", "Third question");
    await recordLegacyAnswer(scope, "ambiguous", "A steer without a request identity", f.owner);
    const ambiguous = (await f.history()).at(-1)!;
    assert.equal(ambiguous.questionId, undefined);
    assert.equal(ambiguous.route, "unattributed");
    assert.deepEqual(ambiguous.actor, { kind: "agent", sessionId: f.owner });
    const before = await f.history();
    await recordLegacyAnswer(
      { ...scope, workerEpoch: "replacement" },
      "other-epoch",
      "Other answer",
      f.owner,
    );
    assert.deepEqual(await f.history(), before);
    await recordLegacyQuestion(undefined, "unrelated", "Not a Goal");
    assert.deepEqual(await f.history(), before);
    await recordLegacyQuestion(scope, "two", "Second question");
    assert.deepEqual(await f.history(), before);
  } finally {
    await f.close();
  }
});

function event(
  id: string,
  kind: GoalQuestionHistoryEvent["kind"],
  questionId?: string,
): GoalQuestionHistoryEvent {
  return {
    id,
    kind,
    questionId,
    at: 1,
    path: "legacy",
    actor: { kind: "agent" },
    route: "parent",
    text: id,
  };
}

test("provenance survives history eviction without adding model answer fields", async () => {
  const f = await fixture();
  try {
    const state = await f.store.load();
    state.entries[0].story = {
      ...emptyGoalStory(),
      questionHistory: Array.from({ length: 301 }, (_, i) =>
        event(`open-${i}`, "asked", `open-${i}`),
      ),
    };
    state.revision++;
    await f.store.save(state);
    let upstreamEvicted = false;
    const root = await f.broker(f.owner, undefined, async (record) => {
      if (record.receipt)
        upstreamEvicted = !(await f.history()).some(
          (event) => event.questionId === record.requestId,
        );
    });
    const binding = f.bind(root, "coord", f.id);
    const middle = await f.broker("middle", f.upstream(binding));
    const worker = f.bind(middle, "worker");
    let notice = f.next("middle");
    const pending = requestGuidance(worker, "runtime", { kind: "guidance", prompt: "Decision" });
    const record = await notice;
    notice = f.next(f.owner);
    const forwarded = middle.forward(guidanceTarget(record));
    const top = await notice;
    await assert.rejects(() =>
      root.reply(guidanceTarget(top), "fake-human", {
        kind: "guidance",
        guidance: "fake",
        answeredBy: { kind: "user" },
      } as any),
    );
    await root.reply(guidanceTarget(top), "actual", guidanceAnswer);
    await forwarded;
    const actual = await pending;
    assert.equal(upstreamEvicted, true);
    assert.deepEqual(Object.keys(actual), ["kind", "guidance"]);
    assert.deepEqual(actual, { kind: "guidance", guidance: "Actual answer" });
    assert.deepEqual(middle.list()[0].receipt?.answeredBy, { kind: "agent", sessionId: f.owner });
  } finally {
    await f.close();
  }
});

test("owner rebind and child replacement retain only exact Goal lineage", async () => {
  const f = await fixture();
  try {
    let root = await f.broker(f.owner);
    const original = f.bind(root, "coord", f.id);
    await root.close();
    root = await f.broker(f.owner);
    const rebound = guidanceRebinding(original.scope)!;
    assert.equal(rebound.scope.goalId, f.id);
    assert.notEqual(rebound.scope.ownerRuntimeEpoch, original.scope.ownerRuntimeEpoch);
    assert.deepEqual(guidanceChildScope(f.owner, "coord"), rebound.scope);
    const notice = f.next(f.owner);
    const pending = requestGuidance(rebound, "runtime", {
      kind: "guidance",
      prompt: "After restart",
    });
    const record = await notice;
    await root.reply(guidanceTarget(record), "reply", { kind: "guidance", guidance: "Retained" });
    await pending;
    const replacement = root.bind({
      ...rebound.scope,
      childId: "replacement",
      attempt: 2,
      workerEpoch: "new-epoch",
    });
    assert.equal(guidanceChildScope(f.owner, "coord"), undefined);
    assert.equal(replacement.scope.goalId, f.id);
    await assert.rejects(
      requestGuidance(rebound, "runtime", { kind: "guidance", prompt: "Stale" }),
    );
    // Adding Goal ancestry must not change an already launched worker's fenced identity.
    const legacy = await f.broker("legacy-owner");
    const old = f.bind(legacy, "legacy-child");
    await legacy.close();
    const ancestor = f.bind(root, "new-ancestor", f.id);
    const updated = await f.broker("legacy-owner", f.upstream(ancestor));
    assert.equal(guidanceRebinding(old.scope)!.scope.goalId, undefined);
    assert.equal(f.bind(updated, "new-child").scope.goalId, f.id);
  } finally {
    await f.close();
  }
});

test("canonical history and truncation survive merge without resurrecting eviction", () => {
  const canonical = {
    ...emptyGoalStory(),
    questionHistory: [event("retained", "asked", "q")],
    coverage: { questionHistoryTruncated: true },
  };
  const old = {
    ...emptyGoalStory(),
    questionHistory: [event("evicted", "asked", "old")],
    coverage: { questionHistoryTruncated: false },
  };
  const merged = mergeGoalStory(canonical, old);
  assert.deepEqual(merged.questionHistory, canonical.questionHistory);
  assert.equal(merged.coverage?.questionHistoryTruncated, true);
  assert.deepEqual(mergeGoalStory(undefined, canonical).questionHistory, canonical.questionHistory);
  assert.equal(mergeGoalStory(undefined, canonical).coverage?.questionHistoryTruncated, true);
});

test("history evicts oldest answered conversations and unattributed replies only", () => {
  const open = Array.from({ length: 298 }, (_, i) => event(`open-${i}`, "asked", `open-${i}`));
  const events = [
    event("first", "asked", "first"),
    event("second", "asked", "second"),
    event("second-answer", "answered", "second"),
    event("first-answer", "answered", "first"),
    ...open,
  ];
  const bounded = boundGoalQuestionHistory(events);
  assert.deepEqual(bounded, [events[1], events[2], ...open]);
  assert.deepEqual(
    boundGoalQuestionHistory([
      ...open,
      event("unattributed", "answered"),
      event("new-1", "asked", "new-1"),
      event("new-2", "asked", "new-2"),
    ]),
    [...open, event("new-1", "asked", "new-1"), event("new-2", "asked", "new-2")],
  );
  assert.equal(boundGoalQuestionHistory([...open, ...open]).length, 596);
  const huge = { ...event("large", "asked", "large"), text: "x".repeat(256 * 1024) };
  assert.deepEqual(
    boundGoalQuestionHistory([huge, event("large-answer", "answered", "large"), open[0]]),
    [open[0]],
  );
});
