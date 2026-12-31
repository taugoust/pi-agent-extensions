import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "node:net";
import { mkdir, mkdtemp, rm, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  forwardGuidance,
  handleForwardedSubagent,
  GuidanceBroker,
  guidanceTarget,
  handleTarget,
  requestGuidance,
  guidanceLaunchEnvironment,
  guidanceRebinding,
  PARENT_JOB_REPLY_BYTES,
  validateGuidanceInput,
  type ParentJobHandler,
} from "./guidance.ts";
import {
  GUIDANCE_ENV,
  type GuidanceRecord,
  type GuidanceInput,
} from "../shared/guidance-contract.ts";
import { readBinding, rebindGuidance } from "./guidance-binding.ts";
import { registerKnownSecretValues } from "../shared/redact-command.ts";

const input: GuidanceInput = {
  kind: "guidance",
  prompt: "Which existing helper implements the assigned parser?",
  context: "Implementation only; no new product preference.",
};
const human: GuidanceInput = {
  kind: "human",
  questionnaire: {
    kind: "questionnaire",
    questions: [
      {
        id: "preference",
        prompt: "Which output style do you prefer?",
        allowOther: false,
        options: [{ value: "compact", label: "Compact" }],
      },
    ],
  },
};
const humanAnswer = {
  kind: "questionnaire" as const,
  cancelled: false,
  answers: [{ id: "preference", value: "compact", wasCustom: false }],
};
const identity = (ownerSessionId: string, n = 1) => ({
  ownerSessionId,
  taskId: `task-${n}`,
  childId: `child-${n}`,
  attempt: 1,
  workerEpoch: `worker-${n}`,
});
function inbox() {
  const buffered: GuidanceRecord[] = [];
  const waiters: Array<(record: GuidanceRecord) => void> = [];
  return {
    notify(record: GuidanceRecord) {
      const waiter = waiters.shift();
      if (waiter) waiter(record);
      else buffered.push(record);
    },
    next() {
      return buffered.length
        ? Promise.resolve(buffered.shift()!)
        : new Promise<GuidanceRecord>((resolve) => waiters.push(resolve));
    },
    buffered,
  };
}
async function fixture(t: any, owner = "root", upstream?: any, jobs?: ParentJobHandler) {
  const root = await mkdtemp(join(tmpdir(), "guidance-test-")),
    notices = inbox();
  const broker = new GuidanceBroker(owner, root, notices.notify, upstream, undefined, jobs);
  await broker.start();
  t.after(async () => {
    await broker.close();
    await rm(root, { recursive: true, force: true });
  });
  return { broker, root, notices };
}

test("guidance journals and delivered answers mask known secret text", async (t) => {
  const { broker, root, notices } = await fixture(t);
  const secret = "guidance/+credential=123";
  registerKnownSecretValues([secret]);
  const pending = requestGuidance(broker.bind(identity("root")), "worker-runtime", {
    kind: "guidance",
    prompt: secret,
    context: encodeURIComponent(secret),
  });
  const record = await notices.next();
  assert.deepEqual(record.input, { kind: "guidance", prompt: "***", context: "***" });
  await broker.reply(guidanceTarget(record), "masked-answer", {
    kind: "guidance",
    guidance: secret,
  });
  assert.deepEqual(await pending, { kind: "guidance", guidance: "***" });
  const journal = join(root, (await readdir(root))[0], "guidance.json");
  assert.equal((await readFile(journal, "utf8")).includes(secret), false);
});

test("parent job replies stop at the output reply cap", async (t) => {
  let content = "";
  const { broker } = await fixture(t, "root", undefined, async () => ({ content }));
  const binding = broker.bind(identity("root"));
  const call = (requestId: string) =>
    requestGuidance(
      binding,
      "worker-runtime",
      { kind: "parent-job", params: { action: "list" } },
      undefined,
      requestId,
    );
  const base = Buffer.byteLength(JSON.stringify({ result: { content } }) + "\n");
  content = "x".repeat(PARENT_JOB_REPLY_BYTES - base);
  assert.deepEqual(await call("job-at-cap"), { content });
  content += "x";
  await assert.rejects(call("job-over-cap"));
});

test("parent job replay refusal keeps a bounded recent window", async (t) => {
  const { broker } = await fixture(t, "root", undefined, async () => ({ ok: true }));
  const binding = broker.bind(identity("root"));
  const call = (requestId: string) =>
    requestGuidance(
      binding,
      "worker-runtime",
      { kind: "parent-job", params: { action: "list" } },
      undefined,
      requestId,
    );
  for (let i = 0; i <= 1024; i++) await call(`job-${i}`);
  await assert.rejects(call("job-1024"));
  await assert.rejects(call("job-1"));
  // The oldest request ID left the window.
  assert.deepEqual(await call("job-0"), { ok: true });
});

test("parent jobs use the authenticated worker scope without creating guidance", async (t) => {
  const calls: unknown[] = [];
  const result = {
    content: "x".repeat(50 * 1024),
    streams: { stdout: "\u0000".repeat(16 * 1024), stderr: "\u0000".repeat(16 * 1024) },
  };
  const { broker, notices } = await fixture(t, "root", undefined, async (scope, id, params) => {
    calls.push([scope, id, params]);
    return result;
  });
  const binding = broker.bind(identity("root"));
  const frame = {
    version: 1,
    token: binding.token,
    scope: binding.scope,
    requestId: "job-call",
    workerRuntimeEpoch: "worker-runtime",
    input: { kind: "parent-job", params: { action: "list" } },
  };
  const send = (change = {}) =>
    new Promise<any>((resolve, reject) => {
      const socket = createConnection(binding.socket);
      let data = "";
      socket.on("error", reject);
      socket.on("data", (chunk) => {
        data += chunk;
      });
      socket.on("end", () => resolve(JSON.parse(data)));
      socket.on("connect", () => socket.write(JSON.stringify({ ...frame, ...change }) + "\n"));
    });
  assert.deepEqual(
    await requestGuidance(
      binding,
      "worker-runtime",
      { kind: "parent-job", params: { action: "list" } },
      undefined,
      "job-call",
    ),
    result,
  );
  assert.deepEqual(calls, [[binding.scope, "job-call", { action: "list" }]]);
  for (const change of [
    {},
    { token: "foreign" },
    { scope: { ...binding.scope, childId: "foreign" } },
    { workerRuntimeEpoch: "replaced" },
    { input: { kind: "parent-job", params: { action: "list", childId: "foreign" } } },
  ])
    assert.equal(typeof (await send(change)).error, "string");
  broker.detachRuntime();
  assert.equal(typeof (await send({ requestId: "after-detach" })).error, "string");
  assert.equal(calls.length, 1);
  assert.deepEqual(broker.list(), []);
  assert.equal(notices.buffered.length, 0);
});

test("overlapping rebinds keep one token and do not cancel a pending request", async (t) => {
  const original = process.env[GUIDANCE_ENV];
  t.after(() => {
    if (original === undefined) delete process.env[GUIDANCE_ENV];
    else process.env[GUIDANCE_ENV] = original;
  });
  for (const reverse of [false, true]) {
    const owner = `overlap-${reverse}`;
    const { broker, notices } = await fixture(t, owner);
    const scope = { ...identity(owner), ownerRuntimeEpoch: "earlier-owner" };
    const first = guidanceRebinding(scope)!;
    const outcome = requestGuidance(first, "worker-runtime", input).then(
      (answer) => ({ answer }),
      (error) => ({ error }),
    );
    const record = await notices.next();
    const second = guidanceRebinding(scope)!;
    assert.deepEqual(second, first);
    assert.equal(broker.list()[0].status, "pending");
    process.env[GUIDANCE_ENV] = JSON.stringify({ ...first, scope });
    for (const binding of reverse ? [second, first] : [first, second]) rebindGuidance(binding);
    assert.deepEqual(readBinding(), first);
    await broker.reply(guidanceTarget(record), "overlap-answer", {
      kind: "guidance",
      guidance: "Go.",
    });
    assert.deepEqual(await outcome, { answer: { kind: "guidance", guidance: "Go." } });
  }
});

test(
  "terminal history rolls out of the bounded hot journal " + "without a lifetime quota or replay",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "guidance-history-")),
      notices = inbox(),
      archived = new Map<string, GuidanceRecord>();
    const broker = new GuidanceBroker("history-owner", root, notices.notify, undefined, {
      archive(record) {
        archived.set(record.requestId, record);
      },
      hasRequest(id) {
        return archived.has(id);
      },
    });
    await broker.start();
    t.after(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const firstBinding = broker.bind(identity("history-owner", 1));
    const firstPromise = requestGuidance(firstBinding, "runtime-one", input);
    const first = await notices.next();
    for (let n = 0; n < 1023; n++)
      broker.records.push({ ...first, requestId: "past-" + n, status: "answered" });
    const secondBinding = broker.bind(identity("history-owner", 2));
    const secondPromise = requestGuidance(secondBinding, "runtime-two", input);
    const second = await notices.next();
    assert.ok(broker.records.length <= 1024);
    assert.equal(archived.size, 128);
    assert.ok(
      broker.pendingNotifications().some((r) => r.requestId === first.requestId),
      "rollover evicted a live waiter",
    );
    await assert.rejects(
      requestGuidance(secondBinding, "runtime-two", input, undefined, "past-0"),
      Error,
    );
    for (const record of [first, second])
      await broker.reply(guidanceTarget(record), "answer-" + record.requestId, {
        kind: "guidance",
        guidance: "Continue the assigned implementation.",
      });
    await Promise.all([firstPromise, secondPromise]);
  },
);

test(
  "byte-bound rollover retires enough terminal history in one request " +
    "rather than introducing a lifetime byte quota",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "guidance-history-bytes-")),
      notices = inbox(),
      archived = new Set<string>();
    const broker = new GuidanceBroker("history-bytes", root, notices.notify, undefined, {
      archive(record) {
        archived.add(record.requestId);
      },
      hasRequest(id) {
        return archived.has(id);
      },
    });
    await broker.start();
    t.after(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const one = broker.bind(identity("history-bytes", 1)),
      pending = requestGuidance(one, "runtime", input),
      first = await notices.next();
    for (let n = 0; n < 1023; n++)
      broker.records.push({
        ...first,
        requestId: "byte-old-" + n,
        status: "answered",
        ...(n >= 512
          ? {
              input: { kind: "guidance", prompt: "History", context: "x".repeat(8192) },
              receipt: {
                replyId: "historic",
                fingerprint: "historic",
                at: "2020-01-01",
                answer: { kind: "guidance", guidance: "y".repeat(8192) },
              },
            }
          : {}),
      });
    const two = broker.bind(identity("history-bytes", 2)),
      next = requestGuidance(two, "second-runtime", input),
      second = await notices.next();
    assert.ok(archived.size > 128);
    assert.ok(Buffer.byteLength(JSON.stringify(broker.records)) < 8 * 1024 * 1024);
    for (const record of [first, second])
      await broker.reply(guidanceTarget(record), "reply-" + record.requestId, {
        kind: "guidance",
        guidance: "Continue.",
      });
    await Promise.all([pending, next]);
  },
);

test(
  "history persistence failure reports backpressure " + "without discarding an existing waiter",
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), "guidance-history-failure-")),
      notices = inbox();
    let fail = true;
    const archived = new Set<string>();
    const broker = new GuidanceBroker("archive-failure", root, notices.notify, undefined, {
      archive(record) {
        if (fail) throw Error("history storage unavailable");
        archived.add(record.requestId);
      },
      hasRequest(id) {
        return archived.has(id);
      },
    });
    await broker.start();
    t.after(async () => {
      await broker.close();
      await rm(root, { recursive: true, force: true });
    });
    const one = broker.bind(identity("archive-failure", 1)),
      pending = requestGuidance(one, "runtime", input);
    const first = await notices.next();
    for (let n = 0; n < 1023; n++)
      broker.records.push({ ...first, requestId: "old-" + n, status: "cancelled" });
    const two = broker.bind(identity("archive-failure", 2));
    await assert.rejects(requestGuidance(two, "second-runtime", input), Error);
    assert.equal(broker.records.length, 1024);
    assert.equal(broker.pendingNotifications().length, 1);
    fail = false;
    const retry = requestGuidance(two, "second-runtime", input),
      second = await notices.next();
    for (const record of [first, second])
      await broker.reply(guidanceTarget(record), "reply-" + record.requestId, {
        kind: "guidance",
        guidance: "Continue.",
      });
    await Promise.all([pending, retry]);
  },
);

test(
  "actual waiter awaits exact owner reply; " +
    "request/receipt durable before notification/resolution",
  async (t) => {
    const { broker, root, notices } = await fixture(t);
    const binding = broker.bind(identity("root"));
    let resolved = false;
    const promise = requestGuidance(binding, "process-1", input).then((answer) => {
      resolved = true;
      return answer;
    });
    const record = await notices.next();
    assert.equal(resolved, false);
    const files = await import("node:fs/promises").then((fs) => fs.readdir(root));
    const journal = join(root, files[0], "guidance.json");
    assert.equal(JSON.parse(await readFile(journal, "utf8")).records[0].status, "pending");
    const target = guidanceTarget(record),
      answer = {
        kind: "guidance" as const,
        guidance: "Use parseExisting; retain the current grammar.",
      };
    const receipt = await broker.reply(target, "reply-1", answer);
    assert.equal(receipt.status, "answered");
    assert.equal(JSON.parse(await readFile(journal, "utf8")).records[0].receipt.replyId, "reply-1");
    assert.deepEqual(await promise, answer);
    assert.deepEqual(await broker.reply(target, "reply-1", answer), receipt);
    await assert.rejects(
      broker.reply(target, "reply-1", { ...answer, guidance: "Different" }),
      Error,
    );
    await assert.rejects(broker.reply(target, "reply-2", answer), Error);
  },
);

test("an exact reply retry after restart returns its receipt without writing", async (t) => {
  const { broker, root, notices } = await fixture(t);
  const binding = broker.bind(identity("root"));
  const waiting = requestGuidance(binding, "worker-runtime", input);
  const record = await notices.next();
  const answer = { kind: "guidance" as const, guidance: "Use the existing helper." };
  const receipt = await broker.reply(guidanceTarget(record), "saved-reply", answer);
  assert.deepEqual(await waiting, answer);
  await broker.close();
  let forwarded = false;
  const restarted = new GuidanceBroker("root", root, undefined, async () => {
    forwarded = true;
    return answer;
  });
  await restarted.start();
  try {
    const journal = join(root, (await readdir(root))[0], "guidance.json");
    const before = await readFile(journal, "utf8");
    const target = handleTarget(restarted.list()[0]);
    assert.deepEqual(await restarted.reply(target, "saved-reply", answer), receipt);
    await assert.rejects(restarted.reply(target, "saved-reply", { ...answer, guidance: "Other." }));
    await assert.rejects(restarted.reply(target, "other-reply", answer));
    await assert.rejects(restarted.forward(target));
    assert.equal(forwarded, false);
    assert.equal(await readFile(journal, "utf8"), before);
  } finally {
    await restarted.close();
  }
});

test("aborting an escalation clears its link and keeps the local waiter", async (t) => {
  const top = await fixture(t);
  const parent = top.broker.bind(identity("root"));
  const middle = await fixture(
    t,
    "middle",
    (value: GuidanceInput, signal?: AbortSignal, id?: string) =>
      requestGuidance(parent, "middle-runtime", value, signal, id),
  );
  const child = middle.broker.bind(identity("middle"));
  const waiting = requestGuidance(child, "child-runtime", input);
  void waiting.catch(() => {});
  const record = await middle.notices.next();
  const controller = new AbortController();
  const forwarding = middle.broker.forward(guidanceTarget(record), controller.signal);
  const rejected = assert.rejects(forwarding);
  await top.notices.next();
  assert.ok(middle.broker.list()[0].forwarded);
  controller.abort();
  await rejected;
  const retained = middle.broker.list()[0];
  assert.equal(retained.status, "pending");
  assert.equal(retained.forwarded, undefined);
  const journal = join(middle.root, (await readdir(middle.root))[0], "guidance.json");
  assert.deepEqual(JSON.parse(await readFile(journal, "utf8")).records, [retained]);
  const answer = { kind: "guidance" as const, guidance: "Continue here." };
  await middle.broker.reply(guidanceTarget(retained), "local-after-abort", answer);
  assert.deepEqual(await waiting, answer);
});

test("two-level ordinary guidance resolves both waiters without human interaction", async (t) => {
  const top = await fixture(t),
    parentBinding = top.broker.bind(identity("root"));
  const middle = await fixture(
    t,
    "middle",
    Object.assign(
      (value: GuidanceInput, signal?: AbortSignal, requestId?: string) =>
        requestGuidance(parentBinding, "middle-runtime", value, signal, requestId),
      { scope: parentBinding.scope },
    ),
  );
  const child = middle.broker.bind(identity("middle", 2));
  const waiting = requestGuidance(child, "child-runtime", input);
  const local = await middle.notices.next();
  assert.equal(top.notices.buffered.length, 0, "ordinary work first routes only to direct parent");
  const forwarding = middle.broker.forward(guidanceTarget(local));
  const escalated = await top.notices.next();
  assert.equal(escalated.input.kind, "guidance");
  assert.deepEqual(middle.broker.list()[0].forwarded, {
    requestId: escalated.requestId,
    scope: parentBinding.scope,
  });
  const answer = {
    kind: "guidance" as const,
    guidance: "Reuse the existing parser; this is within the delegated assignment.",
  };
  await top.broker.reply(guidanceTarget(escalated), "top-reply", answer);
  await forwarding;
  assert.deepEqual(await waiting, answer);
  assert.equal(middle.broker.list()[0].status, "answered");
});

test(
  "genuine human question automatically reaches only top level " + "and returns exact human result",
  async (t) => {
    const top = await fixture(t),
      parentBinding = top.broker.bind(identity("root"));
    const middle = await fixture(
      t,
      "middle",
      Object.assign(
        (value: GuidanceInput, signal?: AbortSignal, requestId?: string) =>
          requestGuidance(parentBinding, "middle-runtime", value, signal, requestId),
        { scope: parentBinding.scope },
      ),
    );
    const waiting = requestGuidance(
      middle.broker.bind(identity("middle", 2)),
      "child-runtime",
      human,
    );
    const escalated = await top.notices.next();
    assert.equal(escalated.input.kind, "human");
    assert.equal(middle.notices.buffered.length, 0);
    await assert.rejects(
      top.broker.reply(guidanceTarget(escalated), "model-answer", {
        kind: "guidance",
        guidance: "compact",
      }),
      Error,
    );
    let middleAsked = false;
    await assert.rejects(
      middle.broker.askHuman(guidanceTarget(middle.broker.list()[0]), async () => {
        middleAsked = true;
        return humanAnswer;
      }),
    );
    assert.equal(middleAsked, false);
    let asked = 0;
    await top.broker.askHuman(guidanceTarget(escalated), async (value) => {
      asked++;
      assert.deepEqual(value, human.questionnaire);
      return humanAnswer;
    });
    assert.deepEqual(await waiting, { kind: "human", answer: humanAnswer });
    assert.equal(asked, 1);
  },
);

test("askHuman reports each refusal condition independently", async (t) => {
  const cases: Array<{
    name: string;
    input: GuidanceInput;
    upstream?: (value: GuidanceInput) => Promise<any>;
  }> = [
    {
      name: "upstream session",
      input,
      upstream: async () => ({ kind: "guidance", guidance: "unused" }),
    },
    { name: "stale epoch", input: human },
    { name: "wrong kind", input },
    { name: "not pending", input: human },
    { name: "stale revision", input: human },
    { name: "no waiter", input: human },
  ];

  for (const [index, refusal] of cases.entries()) {
    const { broker, notices } = await fixture(t, `ask-human-${index}`, refusal.upstream);
    const waiting = requestGuidance(
      broker.bind(identity(`ask-human-${index}`)),
      "runtime",
      refusal.input,
    );
    void waiting.catch(() => {});
    const record = await notices.next();
    let target = guidanceTarget(record);
    switch (refusal.name) {
      case "stale epoch": {
        const stored = (broker as any).records[0] as GuidanceRecord;
        stored.ownerRuntimeEpoch = "stale-runtime";
        target = guidanceTarget(stored);
        break;
      }
      case "not pending":
        broker.cancel(record.requestId, "fixture cancellation");
        target = guidanceTarget(broker.list()[0]);
        break;
      case "stale revision":
        target.expectedRevision++;
        break;
      case "no waiter":
        (broker as any).waiters.delete(record.requestId);
        break;
    }

    let error: unknown,
      asked = false;
    try {
      await broker.askHuman(target, async () => {
        asked = true;
        return humanAnswer;
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof Error, `${refusal.name} must be refused`);
    assert.equal(asked, false, `${refusal.name} must not invoke the human questionnaire`);
  }
});

test("exact session/task/child/attempt/epochs/goal/request/revision fencing", async (t) => {
  const { broker, notices } = await fixture(t);
  const binding = broker.bind({ ...identity("root"), goalId: "goal-1" });
  const waiting = requestGuidance(binding, "worker-runtime", input);
  const record = await notices.next(),
    target = guidanceTarget(record);
  const answer = { kind: "guidance" as const, guidance: "Use existing implementation" };
  for (const key of [
    "ownerSessionId",
    "ownerRuntimeEpoch",
    "taskId",
    "childId",
    "workerEpoch",
    "goalId",
    "requestId",
    "workerRuntimeEpoch",
  ] as const)
    await assert.rejects(broker.reply({ ...target, [key]: "foreign" }, "reply", answer), Error);
  await assert.rejects(broker.reply({ ...target, attempt: 2 }, "reply", answer), Error);
  await assert.rejects(broker.reply({ ...target, expectedRevision: 2 }, "reply", answer), Error);
  await assert.rejects(
    broker.reply({ ...target, permission: true } as any, "reply", answer),
    Error,
  );
  for (const scope of [
    { ...binding.scope, childId: "foreign" },
    { ...binding.scope, ownerRuntimeEpoch: "old" },
  ])
    await assert.rejects(requestGuidance({ ...binding, scope }, "worker-runtime", input));
  await broker.reply(target, "good", answer);
  await waiting;
});

test("permission payloads and model-supplied human answers never enter guidance", async (t) => {
  const { broker, notices } = await fixture(t);
  const waiting = requestGuidance(broker.bind(identity("root")), "worker-runtime", input);
  const record = await notices.next();
  for (const value of [
    { kind: "permission", value: "allow" },
    { ...input, permission: "approve" },
    { kind: "human", questionnaire: { kind: "permission", title: "Allow", options: ["yes"] } },
  ])
    assert.throws(() => validateGuidanceInput(value as any), { name: "Error" });
  for (const answer of [
    { kind: "human", answer: humanAnswer },
    { kind: "guidance", guidance: "ok", approved: true },
  ])
    await assert.rejects(broker.reply(guidanceTarget(record), "reply", answer as any));
  await broker.reply(guidanceTarget(record), "good", {
    kind: "guidance",
    guidance: "No permission granted",
  });
  await waiting;
});

test("explicit abort retains cancelled state and rejects stale answers", async (t) => {
  const { broker, notices } = await fixture(t),
    controller = new AbortController();
  const waiting = requestGuidance(
    broker.bind(identity("root")),
    "worker-runtime",
    input,
    controller.signal,
  );
  const record = await notices.next();
  controller.abort();
  await assert.rejects(waiting);
  // Socket-close callbacks execute on the next event-loop iteration, not sleeps.
  for (let i = 0; i < 20 && broker.list()[0].status === "pending"; i++)
    await new Promise((resolve) => setImmediate(resolve));
  assert.equal(broker.list()[0].status, "cancelled");
  await assert.rejects(
    broker.reply(guidanceTarget(record), "late", { kind: "guidance", guidance: "late" }),
    Error,
  );
});

test(
  "parent replacement, worker restart, attempt replacement, " + "absent owner never replay",
  async (t) => {
    const { broker, root, notices } = await fixture(t);
    const binding = broker.bind(identity("root"));
    const waiting = requestGuidance(binding, "runtime-1", input);
    const record = await notices.next();
    await assert.rejects(requestGuidance(binding, "runtime-2", input));
    const replaced = broker.bind({ ...identity("root"), attempt: 2, workerEpoch: "new-worker" });
    await assert.rejects(waiting);
    assert.equal(broker.list()[0].status, "cancelled");
    await assert.rejects(requestGuidance(binding, "runtime-1", input));
    const second = requestGuidance(replaced, "runtime-2", input);
    await notices.next();
    const rejected = assert.rejects(second);
    await broker.close();
    await rejected;
    const restored = new GuidanceBroker("root", root);
    await restored.start();
    assert.equal(restored.list().at(-1)?.status, "unavailable");
    await assert.rejects(
      restored.reply(guidanceTarget(record), "old-owner", { kind: "guidance", guidance: "old" }),
    );
    await assert.rejects(requestGuidance(replaced, "runtime-2", input));
    await restored.close();
  },
);

test("missing owner socket is retryable and does not claim a restart", async (t) => {
  const { broker } = await fixture(t);
  const binding = broker.bind(identity("root"));
  await broker.close();
  await assert.rejects(requestGuidance(binding, "worker-runtime", input));
});

test("crash-retained pending records become unavailable without recreating promises", async (t) => {
  const { broker, root, notices } = await fixture(t);
  const waiting = requestGuidance(broker.bind(identity("root")), "runtime", input);
  const record = await notices.next();
  const journal = join(root, (await readdir(root))[0], "guidance.json");
  const beforeCrash = await readFile(journal, "utf8");
  const rejected = assert.rejects(waiting);
  await broker.close();
  await rejected;
  // Reproduce the last fsynced image from before abrupt owner death.
  await writeFile(journal, beforeCrash, { mode: 0o600 });
  const recovered = new GuidanceBroker("root", root);
  await recovered.start();
  assert.equal(recovered.list()[0].status, "unavailable");
  assert.equal(JSON.parse(await readFile(journal, "utf8")).records[0].status, "unavailable");
  await assert.rejects(
    recovered.reply(guidanceTarget(record), "stale", {
      kind: "guidance",
      guidance: "no replay",
    }),
  );
  await recovered.close();
});

test("failed receipt persistence cannot resolve/replay the waiter", async (t) => {
  const { broker, notices } = await fixture(t);
  const waiting = requestGuidance(broker.bind(identity("root")), "runtime", input);
  const record = await notices.next();
  const persist = (broker as any).persist.bind(broker);
  (broker as any).persist = () => {
    throw new Error("fixture fsync failed");
  };
  const rejected = assert.rejects(waiting);
  await assert.rejects(
    broker.reply(guidanceTarget(record), "reply", {
      kind: "guidance",
      guidance: "not delivered",
    }),
    Error,
  );
  await rejected;
  assert.equal(broker.list()[0].status, "unavailable");
  await assert.rejects(
    broker.reply(guidanceTarget(record), "reply", {
      kind: "guidance",
      guidance: "not delivered",
    }),
    Error,
  );
  (broker as any).persist = persist;
});

test(
  "concurrent human invocation is single-flight; " + "no human result replay on failure",
  async (t) => {
    const { broker, notices } = await fixture(t);
    const waiting = requestGuidance(broker.bind(identity("root")), "runtime", human);
    const record = await notices.next();
    let answer!: (value: typeof humanAnswer) => void;
    const first = broker.askHuman(
      guidanceTarget(record),
      async () =>
        await new Promise((resolve) => {
          answer = resolve;
        }),
    );
    let secondAsked = false;
    await assert.rejects(
      broker.askHuman(guidanceTarget(record), async () => {
        secondAsked = true;
        return humanAnswer;
      }),
    );
    assert.equal(secondAsked, false);
    answer(humanAnswer);
    await first;
    assert.equal((await waiting).kind, "human");
    const settled = broker.list()[0];
    let replayed = false;
    await assert.rejects(
      broker.askHuman(guidanceTarget(record), async () => {
        replayed = true;
        return humanAnswer;
      }),
    );
    assert.equal(replayed, false);
    assert.deepEqual(broker.list()[0].receipt, settled.receipt);
  },
);

test(
  "another live owner cannot overwrite the journal " + "or invalidate its pending waiter",
  async (t) => {
    const { broker, notices, root } = await fixture(t);
    const waiting = requestGuidance(broker.bind(identity("root")), "runtime", input);
    const record = await notices.next();
    const directory = join(root, (await readdir(root))[0]);
    const journal = join(directory, "guidance.json");
    const before = await readFile(journal, "utf8");
    const inode = (await stat(join(directory, "owner.flock"))).ino;
    const { GuidanceBroker: OtherBroker } = await import("./guidance.ts?other-runtime");
    const contender = new OtherBroker("root", root);
    await assert.rejects(contender.start(), Error);
    assert.equal(await readFile(journal, "utf8"), before);
    assert.equal(broker.list()[0].status, "pending");
    await broker.reply(guidanceTarget(record), "reply", {
      kind: "guidance",
      guidance: "exact owner",
    });
    await waiting;
    await broker.close();
    const successor = new OtherBroker("root", root);
    try {
      await successor.start();
      assert.equal((await stat(join(directory, "owner.flock"))).ino, inode);
      assert.equal((await forwardGuidance(root, "root", { operation: "list" })).total, 1);
    } finally {
      await successor.close();
    }
  },
);

test(
  "launch binding registry explicitly fences absent owner " +
    "instead of inheriting ancestor capability",
  async (t) => {
    assert.deepEqual(JSON.parse(guidanceLaunchEnvironment(identity("absent"))[GUIDANCE_ENV]), {
      unavailable: true,
    });
    const { broker } = await fixture(t);
    const env = guidanceLaunchEnvironment({ ...identity("root"), goalId: "goal-1" });
    const binding = JSON.parse(env[GUIDANCE_ENV]);
    assert.equal(binding.scope.ownerRuntimeEpoch, broker.epoch);
    assert.equal(binding.scope.goalId, "goal-1");
  },
);

test("closing during acquisition reclaims stale sockets and skips recovery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "guidance-close-start-"));
  const stale = await mkdtemp(join(tmpdir(), "pi-guidance-"));
  t.after(() => Promise.all([root, stale].map((p) => rm(p, { recursive: true, force: true }))));
  const broker = new GuidanceBroker("close-during-acquisition", root);
  const directory = join(root, (await readdir(root))[0]);
  const metadata = join(directory, "owner.lock");
  await writeFile(metadata, JSON.stringify({ socketDirectory: stale }), { mode: 0o600 });
  const starting = broker.start();
  const rejected = assert.rejects(starting);
  await broker.close();
  await rejected;
  await assert.rejects(readdir(stale), { code: "ENOENT" });
  await assert.rejects(readFile(join(directory, "guidance.json")), { code: "ENOENT" });
  await assert.rejects(readFile(metadata), { code: "ENOENT" });
  await assert.rejects(broker.start());
});

test("a restarted owner removes its crashed runtime's socket directory", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "guidance-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new GuidanceBroker("crashed", root);
  await first.start();
  const lockFile = join(root, (await readdir(root))[0], "owner.lock");
  await first.close();
  const leftover = await mkdtemp(join(tmpdir(), "pi-guidance-"));
  t.after(() => rm(leftover, { recursive: true, force: true }));
  const deadOwner = { socketDirectory: leftover };
  await writeFile(lockFile, JSON.stringify(deadOwner), { mode: 0o600 });
  const second = new GuidanceBroker("crashed", root);
  await second.start();
  await second.close();
  await assert.rejects(readdir(leftover), { code: "ENOENT" });
});

test("a stale socket directory outside the guidance prefix is left alone", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "guidance-crash-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const first = new GuidanceBroker("foreign", root);
  await first.start();
  const lockFile = join(root, (await readdir(root))[0], "owner.lock");
  await first.close();
  const deadOwner = { socketDirectory: root };
  await writeFile(lockFile, JSON.stringify(deadOwner), { mode: 0o600 });
  const second = new GuidanceBroker("foreign", root);
  await second.start();
  await second.close();
  assert.ok((await readdir(root)).length > 0);
});

/** Runs body with TMPDIR set to a directory whose socket path would pass the Unix limit. */
async function withLongTmpdir(
  runtimeDir: string | undefined,
  body: (long: string) => Promise<void>,
) {
  const short = await mkdtemp(join(tmpdir(), "g-"));
  const long = join(short, "x".repeat(100 - short.length));
  await mkdir(long, { recursive: true });
  const saved = { TMPDIR: process.env.TMPDIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
  process.env.TMPDIR = long;
  if (runtimeDir) process.env.XDG_RUNTIME_DIR = runtimeDir;
  else delete process.env.XDG_RUNTIME_DIR;
  try {
    await body(long);
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await rm(short, { recursive: true, force: true });
  }
}

test("a long TMPDIR still gives the owner a socket it can listen on", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "guidance-long-"));
  const runtimeDir = await mkdtemp(join(tmpdir(), "r-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await withLongTmpdir(runtimeDir, async () => {
    const broker = new GuidanceBroker("long-tmpdir", root);
    try {
      await broker.start();
      const binding = broker.bind(identity(broker.ownerSessionId));
      assert.ok(Buffer.byteLength(binding.socket) < 108);
      assert.equal(dirname(dirname(binding.socket)), runtimeDir);
    } finally {
      await broker.close();
    }
  });
});

test("a crashed owner's socket directory in the fallback base is removed", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "guidance-crash-"));
  const runtimeDir = await mkdtemp(join(tmpdir(), "r-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  await withLongTmpdir(runtimeDir, async () => {
    const first = new GuidanceBroker("crashed-fallback", root);
    await first.start();
    const lockFile = join(root, (await readdir(root))[0], "owner.lock");
    await first.close();
    const leftover = await mkdtemp(join(runtimeDir, "pi-guidance-"));
    const deadOwner = { socketDirectory: leftover };
    await writeFile(lockFile, JSON.stringify(deadOwner), { mode: 0o600 });
    const second = new GuidanceBroker("crashed-fallback", root);
    await second.start();
    await second.close();
    await assert.rejects(readdir(leftover), { code: "ENOENT" });
  });
});

test("another runtime of the session lists and answers through the owner (#667)", async (t) => {
  const { broker, root, notices } = await fixture(t, "forward-owner");
  const binding = broker.bind(identity("forward-owner"));
  const outcome = requestGuidance(binding, "worker-runtime", input);
  await notices.next();
  const page = await forwardGuidance(root, "forward-owner", { operation: "list" });
  assert.equal(page.total, 1);
  assert.equal(page.records[0].status, "pending");
  const settled = await forwardGuidance(root, "forward-owner", {
    operation: "reply",
    handle: page.records[0].handle,
    replyId: "forwarded",
    answer: { kind: "guidance", guidance: "Use the parser helper." },
  });
  assert.equal(settled.status, "answered");
  assert.deepEqual(await outcome, { kind: "guidance", guidance: "Use the parser helper." });
  await assert.rejects(
    forwardGuidance(root, "forward-owner", { operation: "list" }, AbortSignal.abort()),
    Error,
  );
});

test("a forwarded call with a wrong parent token is refused (#667)", async (t) => {
  const { root } = await fixture(t, "forward-foreign");
  const lockFile = join(root, (await readdir(root))[0], "owner.lock");
  const lock = JSON.parse(await readFile(lockFile, "utf8"));
  await writeFile(lockFile, JSON.stringify({ ...lock, parentToken: "0".repeat(64) }));
  await assert.rejects(forwardGuidance(root, "forward-foreign", { operation: "list" }), Error);
  await writeFile(lockFile, JSON.stringify(lock));
});

test("forwarding without an owner says so plainly (#667)", async () => {
  const root = await mkdtemp(join(tmpdir(), "guidance-test-"));
  try {
    await assert.rejects(forwardGuidance(root, "nobody", { operation: "list" }), Error);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("subagent operations forward to the runtime that runs the workers (#667)", async (t) => {
  const { root } = await fixture(t, "forward-subagent");
  await assert.rejects(
    forwardGuidance(root, "forward-subagent", {
      operation: "subagent",
      params: { operation: "reap" },
    }),
    Error,
  );
  const release = handleForwardedSubagent("forward-subagent", async (params) => ({
    content: [{ type: "text", text: `ran ${String(params.operation)}` }],
  }));
  t.after(release);
  const result = await forwardGuidance(root, "forward-subagent", {
    operation: "subagent",
    params: { operation: "reap", job_id: "subagent-job-1" },
  });
});
