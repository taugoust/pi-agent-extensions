import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import memoryExtension, {
  AUTO_LEARN_MIN_INPUTS,
  TRIAGE_THRESHOLD,
  TRIAGE_TIMEOUT_MS,
  hasWorkerIdentity,
  isMainInteractiveContext,
} from "./index.ts";
import { semanticRecallId } from "./injector.ts";
import { MemoryStore } from "./store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flushTasks() {
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function modelResult() {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          semantic: [{ key: "pref.editor", value: "helix", confidence: 0.9 }],
          lessons: [{ rule: "Verify changes before publishing", category: "general" }],
        }),
      },
    ],
  };
}

async function runtimeFixture(t: any, options: any = {}) {
  const root = await mkdtemp(join(process.env.XDG_STATE_HOME!, "runtime-"));
  const events = new Map<string, Function>();
  const busEvents = new Map<string, Set<Function>>();
  const commands = new Map<string, any>();
  const tools = new Map<string, any>();
  const calls: any[] = [];
  const notices: string[] = [];
  const notifications: Array<{ text: string; level: string }> = [];
  const stores: MemoryStore[] = [];
  const databasePaths: string[] = [];
  const dialogs: any[] = [];
  const selections: any[] = [];
  const edits: string[] = [];
  const statuses = new Map<string, string>();
  const statusUpdates: Array<{ key: string; text: string | undefined }> = [];
  let opened = 0;
  let prepared = 0;
  const pi = {
    on: (event: string, handler: Function) => events.set(event, handler),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    events: {
      on: (event: string, handler: Function) => {
        const listeners = busEvents.get(event) ?? new Set<Function>();
        listeners.add(handler);
        busEvents.set(event, listeners);
        return () => listeners.delete(handler);
      },
      emit: (event: string, data: unknown) => {
        for (const handler of busEvents.get(event) ?? []) handler(data);
      },
    },
  };
  const complete = (...args: any[]) => {
    calls.push(args);
    return options.complete?.(...args) ?? Promise.resolve(modelResult());
  };
  memoryExtension(
    pi as any,
    {
      readSettings: async () => ({
        enabled: options.enabled !== false,
        autoLearn: options.autoLearn !== false,
        consolidationModel: options.consolidationModel ?? "openai-codex/gpt-6-luna",
        lessonInjection: "selective",
      }),
      openDatabase: async () => {
        prepared += 1;
        if (options.pathError) throw new Error("unsafe storage");
        const path = join(root, `memory-${opened}.db`);
        let store = new MemoryStore(path);
        if (options.seedStore) {
          options.seedStore(store);
          store.close();
          store = new MemoryStore(path);
        }
        opened += 1;
        stores.push(store);
        databasePaths.push(path);
        return store;
      },
      complete,
    } as any,
  );
  const ctx: any = {
    mode: "tui",
    hasUI: true,
    cwd: "/work/alpha",
    model: options.sessionModel,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: { buildContextEntries: () => [] },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      hasConfiguredAuth: () => true,
      getApiKey: async () => "fake-test-key",
      complete,
    },
    ui: {
      setStatus: (key: string, text: string | undefined) => {
        statusUpdates.push({ key, text });
        if (text === undefined) statuses.delete(key);
        else statuses.set(key, text);
      },
      notify: (text: string, level: string) => {
        notices.push(text);
        notifications.push({ text, level });
      },
      select: async (_title: string, choices: string[]) => {
        dialogs.push(choices);
        const selection = selections.shift();
        return typeof selection === "function" ? selection(choices) : selection;
      },
      input: async (_title: string, initial: string) => {
        dialogs.push(initial);
        return edits.shift();
      },
      editor: async (_title: string, initial: string) => {
        dialogs.push(initial);
        return typeof options.triageEdit === "function"
          ? options.triageEdit(initial)
          : (options.triageEdit ?? initial);
      },
    },
  };
  const emit = (event: string, data: any = {}, context = ctx) => events.get(event)?.(data, context);
  const emitBus = (event: string, data: unknown) => {
    for (const handler of busEvents.get(event) ?? []) handler(data);
  };
  const command = (args: string, context = ctx) => commands.get("memory").handler(args, context);
  const search = async (query: string, context = ctx) => {
    const result = await tools
      .get("memory_search")
      .execute("id", { query }, undefined, undefined, context);
    return result.content.map((part: any) => part.text ?? "").join("\n");
  };
  t.after(async () => {
    await emit("session_shutdown");
    await flushTasks();
    await rm(root, { recursive: true, force: true });
  });
  return {
    emit,
    emitBus,
    command,
    search,
    calls,
    notices,
    notifications,
    stores,
    ctx,
    dialogs,
    selections,
    edits,
    databasePaths,
    statuses,
    statusUpdates,
    opened: () => opened,
    prepared: () => prepared,
  };
}

async function confirmInput(fixture: any, text: string) {
  await fixture.emit("input", { text, source: "interactive" });
  return fixture.emit("before_agent_start", { prompt: text, messageType: "user" });
}

function autoClock(t: any) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_800_000_000_000 });
  return async (milliseconds: number) => {
    t.mock.timers.tick(milliseconds);
    await flushTasks();
  };
}

async function humanTurns(fixture: any, count: number, prefix = "human preference") {
  for (let index = 0; index < count; index += 1) {
    await confirmInput(fixture, `${prefix} ${index}`);
    await fixture.emit("agent_start");
    await fixture.emit("agent_settled");
  }
}

function assertPendingCount(fixture: any, count: number) {
  assert.equal(fixture.stores.at(-1)?.countPending(), count);
}

async function reviewChoice(fixture: any, marker: string, action: string, edit?: string) {
  fixture.selections.push((choices: string[]) => choices.find((choice) => choice.includes(marker)));
  fixture.selections.push(action);
  if (edit !== undefined) fixture.edits.push(edit);
  await fixture.command("review");
}

test("automatic learning threshold is ten distinct confirmed turns", () => {
  assert.equal(AUTO_LEARN_MIN_INPUTS, 10);
});

test("auto learning requires ten confirmed turns and thirty seconds settled idle", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
    .run(new Date().toISOString());
  database.close();
  await humanTurns(fixture, 9);
  await advance(60_000);
  assert.equal(fixture.calls.length, 0);
  await confirmInput(fixture, "tenth durable preference");
  await fixture.emit("agent_settled");
  await advance(29_999);
  assert.equal(fixture.calls.length, 0);
  await advance(1);
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.stores[0]!.listSemantic("pending").length, 1);
  assert.equal(fixture.stores[0]!.listLessons("pending").length, 1);
  assertPendingCount(fixture, 2);
  await fixture.search("helix");
  assert.equal(await confirmInput(fixture, "helix"), undefined);
  await reviewChoice(fixture, "helix", "accept");
  await fixture.search("helix");
  assert.equal(fixture.stores[0]!.searchAcceptedSemantic("helix").length, 1);
  assertPendingCount(fixture, 1);
});

test("Paseo receipts count accepted human prompts, including expanded slash routes", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  for (const text of [
    "Paseo preference: use helix.",
    "/template preference",
    "/skill:preference keep changes small",
  ]) {
    fixture.emitBus("paseo:user-input", { text });
  }
  for (const text of ["extension notice one", "extension notice two", "extension notice three"]) {
    await fixture.emit("input", { source: "extension", text });
    await fixture.emit("before_agent_start", { messageType: "user", prompt: text });
  }
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
  const prompt = JSON.stringify(fixture.calls[0]![1]);
  assert.match(prompt, /Paseo preference: use helix/);
  assert.match(prompt, /\/template preference/);
  assert.match(prompt, /\/skill:preference keep changes small/);
  assert.doesNotMatch(prompt, /extension notice/);
});

test("Paseo receipts before agent_settled wait for the full settled idle interval", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  for (let index = 0; index < 10; index += 1) {
    fixture.emitBus("paseo:user-input", { text: `Paseo preference ${index}` });
  }
  await advance(60_000);
  assert.equal(fixture.calls.length, 0);
  await fixture.emit("agent_settled");
  await advance(29_999);
  assert.equal(fixture.calls.length, 0);
  await advance(1);
  assert.equal(fixture.calls.length, 1);
});

test("Paseo receipt after agent_settled schedules the full idle interval", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await fixture.emit("agent_settled");
  for (let index = 0; index < 10; index += 1) {
    fixture.emitBus("paseo:user-input", { text: `Paseo preference ${index}` });
  }
  await advance(29_999);
  assert.equal(fixture.calls.length, 0);
  await advance(1);
  assert.equal(fixture.calls.length, 1);
});

test("Paseo receipts reject malformed, oversized, and post-shutdown input", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  fixture.emitBus("paseo:user-input", null);
  fixture.emitBus("paseo:user-input", { text: "   " });
  fixture.emitBus("paseo:user-input", { text: "x".repeat(2001) });
  await fixture.command("learn");
  assert.equal(fixture.calls.length, 0);
  await fixture.emit("session_shutdown");
  for (let index = 0; index < 3; index += 1) {
    fixture.emitBus("paseo:user-input", { text: `late Paseo input ${index}` });
  }
  await fixture.command("learn");
  assert.equal(fixture.calls.length, 0);
});

test("Paseo receipts fail closed when disabled or in a worker", async (t) => {
  const disabled = await runtimeFixture(t, { enabled: false });
  await disabled.emit("session_start");
  disabled.emitBus("paseo:user-input", { text: "disabled Paseo input" });
  await disabled.command("learn");
  assert.equal(disabled.calls.length, 0);

  const worker = await runtimeFixture(t);
  const previous = process.env.PI_SUBAGENT_ID;
  process.env.PI_SUBAGENT_ID = "fake-worker";
  try {
    await worker.emit("session_start");
    worker.emitBus("paseo:user-input", { text: "worker Paseo input" });
    await worker.command("learn");
    assert.equal(worker.calls.length, 0);
  } finally {
    if (previous === undefined) delete process.env.PI_SUBAGENT_ID;
    else process.env.PI_SUBAGENT_ID = previous;
  }
});

test("auto learning requires ten new turns after consuming its previous batch", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await humanTurns(fixture, 10, "first batch");
  await advance(30_000);
  assert.equal(fixture.calls.length, 1);
  await humanTurns(fixture, 9, "second batch");
  await advance(60_000);
  assert.equal(fixture.calls.length, 1);
  await humanTurns(fixture, 1, "tenth new preference");
  await advance(30_000);
  assert.equal(fixture.calls.length, 2);
  const prompt = JSON.stringify(fixture.calls[1][1]);
  assert.match(prompt, /second batch|third new preference/);
  assert.doesNotMatch(prompt, /first batch/);
});

for (const interruption of ["input", "agent_start"]) {
  test(`auto idle timer resets on ${interruption}`, async (t) => {
    const advance = autoClock(t);
    const fixture = await runtimeFixture(t);
    await fixture.emit("session_start");
    await humanTurns(fixture, 10);
    await advance(20_000);
    await fixture.emit(interruption, { source: "interactive", text: "new input" });
    await advance(40_000);
    assert.equal(fixture.calls.length, 0);
    await fixture.emit("agent_settled");
    await advance(29_999);
    assert.equal(fixture.calls.length, 0);
    await advance(1);
    assert.equal(fixture.calls.length, 1);
  });
}

for (const gate of ["isIdle", "hasPendingMessages"]) {
  test(`auto learning rechecks ${gate} at scheduling and timer expiry`, async (t) => {
    const advance = autoClock(t);
    const fixture = await runtimeFixture(t);
    let allowed = false;
    fixture.ctx[gate] = () => (gate === "isIdle" ? allowed : !allowed);
    await fixture.emit("session_start");
    await humanTurns(fixture, 10);
    await advance(30_000);
    assert.equal(fixture.calls.length, 0);
    allowed = true;
    await fixture.emit("agent_settled");
    await advance(29_999);
    allowed = false;
    await advance(1);
    assert.equal(fixture.calls.length, 0);
    allowed = true;
    await fixture.emit("agent_settled");
    await advance(30_000);
    assert.equal(fixture.calls.length, 1);
  });
}

test("autoLearn false disables automatic work but manual learn remains available", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t, { autoLearn: false });
  await fixture.emit("session_start");
  await humanTurns(fixture, 10);
  await advance(60_000);
  assert.equal(fixture.calls.length, 0);
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
});

test("auto learning excludes injected, historical and custom-message inputs", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  fixture.ctx.sessionManager.buildContextEntries = () => [
    { type: "message", message: { role: "user", content: "historical secret" } },
  ];
  await fixture.emit("session_start");
  for (const source of ["extension", "rpc", "injected", "parent"]) {
    for (let index = 0; index < 3; index += 1) {
      const text = `${source} secret ${index}`;
      await fixture.emit("input", { source, text });
      await fixture.emit("before_agent_start", { messageType: "user", prompt: text });
      await fixture.emit("agent_settled");
    }
  }
  for (let index = 0; index < 3; index += 1) {
    const text = `custom secret ${index}`;
    await fixture.emit("input", { source: "interactive", text });
    await fixture.emit("before_agent_start", { messageType: "custom", prompt: text });
    await fixture.emit("agent_settled");
  }
  await advance(60_000);
  assert.equal(fixture.calls.length, 0);
});

for (const identity of ["worker", "headless"]) {
  test(`auto timer refuses a runtime that becomes ${identity}`, async (t) => {
    const advance = autoClock(t);
    const fixture = await runtimeFixture(t);
    await fixture.emit("session_start");
    await humanTurns(fixture, 10);
    const previous = process.env.PI_SUBAGENT_ID;
    if (identity === "worker") process.env.PI_SUBAGENT_ID = "fake-worker";
    else fixture.ctx.hasUI = false;
    try {
      await advance(30_000);
      assert.equal(fixture.calls.length, 0);
      await fixture.emit("session_shutdown");
    } finally {
      if (previous === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = previous;
    }
  });
}

for (const starter of ["auto", "manual"]) {
  test(
    `auto and manual learning never overlap when ${starter} starts first`,
    { timeout: 2000 },
    async (t) => {
      const advance = autoClock(t);
      const pending = deferred<any>();
      const fixture = await runtimeFixture(t, { complete: () => pending.promise });
      await fixture.emit("session_start");
      await humanTurns(fixture, 10);
      if (starter === "auto") {
        await advance(30_000);
        assert.equal(fixture.calls.length, 1);
        await fixture.command("learn");
      } else {
        await advance(29_999);
        await fixture.command("learn");
        await advance(1);
      }
      await fixture.emit("agent_settled");
      await advance(30_000);
      assert.equal(fixture.calls.length, 1);
      pending.resolve(modelResult());
      await flushTasks();
      assert.equal(fixture.stores[0]!.listSemantic("pending").length, 1);
    },
  );
}

for (const reason of ["shutdown", "reload"]) {
  test(`auto pending timer is cleared before ${reason}`, async (t) => {
    const advance = autoClock(t);
    const fixture = await runtimeFixture(t);
    await fixture.emit("session_start");
    await humanTurns(fixture, 10);
    await advance(29_999);
    await fixture.emit("session_shutdown", { reason });
    await advance(60_000);
    assert.equal(fixture.calls.length, 0);
    assert.equal(fixture.statuses.size, 0);
  });

  test(
    `auto inflight learning aborts on ${reason} without awaiting or stale writes`,
    { timeout: 2000 },
    async (t) => {
      const advance = autoClock(t);
      const pending = deferred<any>();
      const fixture = await runtimeFixture(t, { complete: () => pending.promise });
      await fixture.emit("session_start");
      await humanTurns(fixture, 10);
      await advance(30_000);
      assert.equal(fixture.calls.length, 1);
      const signal = fixture.calls[0][2].signal;
      await fixture.emit("session_shutdown", { reason });
      assert.equal(signal.aborted, true);
      await flushTasks();
      const statusUpdates = fixture.statusUpdates.length;
      const notices = fixture.notices.length;
      pending.resolve(modelResult());
      await flushTasks();
      await advance(60_000);
      assert.equal(fixture.statusUpdates.length, statusUpdates);
      assert.equal(fixture.notices.length, notices);
      const persisted = new MemoryStore(fixture.databasePaths[0]!);
      try {
        assert.equal(persisted.listSemantic("pending").length, 0);
        assert.equal(persisted.listLessons("pending").length, 0);
      } finally {
        persisted.close();
      }
    },
  );
}

test("auto learning waits for UI prompts and a full idle period after they close", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await humanTurns(fixture, 10);
  await advance(20_000);
  await fixture.emit("ui_prompt_start");
  await fixture.emit("agent_settled");
  await advance(60_000);
  assert.equal(fixture.calls.length, 0);
  await fixture.emit("ui_prompt_end");
  await advance(29_999);
  assert.equal(fixture.calls.length, 0);
  await advance(1);
  assert.equal(fixture.calls.length, 1);
});

test(
  "active review prevents manual extraction until its dialog returns",
  { timeout: 2000 },
  async (t) => {
    const fixture = await runtimeFixture(t, {
      autoLearn: false,
      seedStore: (store: MemoryStore) => store.addSemantic("pref.editor", "helix"),
    });
    await fixture.emit("session_start");
    await confirmInput(fixture, "I prefer the helix editor.");
    const selection = deferred<any>();
    fixture.selections.push(() => selection.promise);
    const reviewing = fixture.command("review");
    await flushTasks();
    await fixture.command("learn");
    assert.equal(fixture.calls.length, 0);
    selection.resolve(undefined);
    await reviewing;
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 1);
  },
);

test("large backlog triage is bounded, human edited, and cannot accept", async (t) => {
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 130; index += 1) {
        store.addSemantic(`pref.${String(index).padStart(3, "0")}`, `fact marker ${index}`);
      }
      for (let index = 0; index < 75; index += 1) {
        store.addLesson(`lessonmarker${index} distinctpolicy${index}`);
      }
    },
    complete: async (_model: any, request: any) => {
      const prompt = request.messages[0].content[0].text;
      assert.match(prompt, /lessonmarker74/);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              actions: [
                { action: "reject", item: "fact:pref.000" },
                {
                  action: "merge",
                  source: "fact:pref.002",
                  target: "fact:pref.001",
                  mergedText: "model merged facts",
                },
              ],
            }),
          },
        ],
      };
    },
    triageEdit: (initial: string) => {
      const batch = JSON.parse(initial);
      batch.actions = [
        {
          action: "merge",
          source: "fact:pref.002",
          target: "fact:pref.001",
          mergedText: "human edited merged facts",
        },
      ];
      return JSON.stringify(batch);
    },
  });
  await fixture.emit("session_start");
  assert.equal(TRIAGE_THRESHOLD, 40);
  assert.equal(
    fixture.stores[0]!.pendingSnapshot().facts.length +
      fixture.stores[0]!.pendingSnapshot().lessons.length,
    205,
  );
  await fixture.command("review");
  const store = fixture.stores[0]!;
  assert.equal(store.getSemantic("pref.000")?.status, "pending");
  assert.equal(store.getSemantic("pref.001")?.value, "human edited merged facts");
  assert.equal(store.getSemantic("pref.001")?.status, "pending");
  assert.equal(store.getSemantic("pref.002")?.status, "rejected");
  assert.equal(store.getSemantic("pref.003")?.status, "pending");
  assert.equal(store.countPending(), 204);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.dialogs.length, 2);
  assert.match(fixture.dialogs[0], /fact marker 0/);
  assert.match(fixture.dialogs[0], /model merged facts/);
});

test("mixed threshold is 40 undeleted pending items", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 19; index += 1) {
        store.addSemantic(`pref.fact${index}`, `value ${index}`);
        store.addLesson(`lessonmarker${index} uniquepolicy${index}`);
      }
      store.addLesson("lessonmarker19 uniquepolicy19");
      const deleted = store.addLesson("deletedlesson uniquevalue").id!;
      store.deleteLesson(deleted);
    },
    complete: async () => ({ content: [{ type: "text", text: JSON.stringify({ actions: [] }) }] }),
  });
  await fixture.emit("session_start");
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
    .run(new Date().toISOString());
  database.close();
  assert.equal(fixture.stores[0]!.countPending(), 39);
  await advance(30_000);
  assert.equal(fixture.calls.length, 0);
  fixture.stores[0]!.addSemantic("pref.last", "last value");
  await fixture.emit("agent_settled");
  await advance(30_000);
  assert.equal(fixture.stores[0]!.countPending(), 40);
  assert.equal(fixture.calls.length, 1);
});

test("background triage prepares on idle startup for one later human review", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ actions: [{ action: "reject", item: "fact:pref.0" }] }),
        },
      ],
    }),
  });
  await fixture.emit("session_start");
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
    .run(new Date().toISOString());
  database.close();
  await advance(30_000);
  assert.equal(fixture.calls.length, 1);
  assert.equal(fixture.dialogs.length, 0);
  fixture.selections.push(undefined);
  await fixture.command("review");
  assert.equal(fixture.calls.length, 1);
  assert.match(fixture.dialogs[0], /value 0/);
  assert.equal(fixture.stores[0]!.getSemantic("pref.0")?.status, "rejected");
});

test("idle expiry runs without opening memory review", async (t) => {
  const advance = autoClock(t);
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => store.addSemantic("pref.old", "old fact"),
  });
  await fixture.emit("session_start");
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
    .run("2000-01-01 00:00:00");
  database
    .prepare("UPDATE semantic SET updated_at = ? WHERE key = ?")
    .run("2000-01-01 00:00:00", "pref.old");
  database.close();
  await advance(30_000);
  assert.equal(fixture.stores[0]!.getSemantic("pref.old")?.status, "rejected");
  assert.equal(fixture.dialogs.length, 0);
});

test(
  "timed-out background triage still sweeps expired facts without review",
  { timeout: 2000 },
  async (t) => {
    const advance = autoClock(t);
    const pending = deferred<any>();
    const fixture = await runtimeFixture(t, {
      seedStore: (store: MemoryStore) => {
        store.addSemantic("pref.old", "old fact");
        for (let index = 0; index < 39; index += 1) {
          store.addSemantic(`pref.filler${index}`, `filler value ${index}`);
        }
      },
      complete: () => pending.promise,
    });
    await fixture.emit("session_start");
    const database = new DatabaseSync(fixture.databasePaths[0]!);
    database
      .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
      .run("2000-01-01 00:00:00");
    database
      .prepare("UPDATE semantic SET updated_at = ? WHERE key = ?")
      .run("2000-01-01 00:00:00", "pref.old");
    database.close();
    await advance(30_000);
    assert.equal(fixture.calls.length, 1);
    await advance(TRIAGE_TIMEOUT_MS);
    assert.equal(fixture.stores[0]!.getSemantic("pref.old")?.status, "rejected");
    assert.equal(fixture.dialogs.length, 0);
    pending.resolve({ content: [{ type: "text", text: JSON.stringify({ actions: [] }) }] });
  },
);

test("background triage can be explicitly cancelled", async (t) => {
  const advance = autoClock(t);
  const pending = deferred<any>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: () => pending.promise,
  });
  await fixture.emit("session_start");
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE memory_meta SET value = ? WHERE key = 'triage_rollout_at'")
    .run(new Date().toISOString());
  database.close();
  await advance(30_000);
  const signal = fixture.calls[0][2].signal;
  await fixture.command("cancel");
  assert.equal(signal.aborted, true);
  pending.resolve({ content: [{ type: "text", text: JSON.stringify({ actions: [] }) }] });
  await flushTasks();
  assert.equal(fixture.dialogs.length, 0);
  assert.equal(fixture.stores[0]!.countPending(), 40);
});

test("shutdown cancels triage and ignores late model output", async (t) => {
  const pending = deferred<any>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: () => pending.promise,
  });
  await fixture.emit("session_start");
  const reviewing = fixture.command("review");
  await flushTasks();
  const signal = fixture.calls[0][2].signal;
  await fixture.emit("session_shutdown");
  assert.equal(signal.aborted, true);
  const editorCount = fixture.dialogs.length;
  pending.resolve({
    content: [
      {
        type: "text",
        text: JSON.stringify({ actions: [{ action: "reject", item: "fact:pref.0" }] }),
      },
    ],
  });
  await reviewing;
  assert.equal(fixture.dialogs.length, editorCount);
  const persisted = new MemoryStore(fixture.databasePaths[0]!);
  try {
    assert.equal(persisted.getSemantic("pref.0")?.status, "pending");
  } finally {
    persisted.close();
  }
});

test("manual extraction cannot overlap active batch review", async (t) => {
  const pending = deferred<any>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: () => pending.promise,
  });
  await fixture.emit("session_start");
  await confirmInput(fixture, "A confirmed human input.");
  const reviewing = fixture.command("review");
  await flushTasks();
  await fixture.command("learn");
  assert.equal(fixture.calls.length, 1);
  pending.resolve({ content: [{ type: "text", text: JSON.stringify({ actions: [] }) }] });
  await reviewing;
  assert.equal(fixture.calls.length, 1);
});

test("cancelled human batch editor cannot apply stale actions", async (t) => {
  const editor = deferred<string | undefined>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: async () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({ actions: [{ action: "reject", item: "fact:pref.0" }] }),
        },
      ],
    }),
    triageEdit: () => editor.promise,
  });
  await fixture.emit("session_start");
  const reviewing = fixture.command("review");
  await flushTasks();
  assert.equal(fixture.dialogs.length, 1);
  await fixture.command("cancel");
  editor.resolve(fixture.dialogs[0]);
  await reviewing;
  assert.equal(fixture.stores[0]!.getSemantic("pref.0")?.status, "pending");
});

test("concurrent batch reviews serialize model work", async (t) => {
  const pending = deferred<any>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      for (let index = 0; index < 40; index += 1)
        store.addSemantic(`pref.${index}`, `value ${index}`);
    },
    complete: () => pending.promise,
  });
  await fixture.emit("session_start");
  const first = fixture.command("review");
  await flushTasks();
  await fixture.command("review");
  assert.equal(fixture.calls.length, 1);
  pending.resolve({ content: [{ type: "text", text: JSON.stringify({ actions: [] }) }] });
  await first;
});

test("pending hint restores candidates and follows all human review actions", async (t) => {
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => {
      store.addSemantic("pref.editor", "helix");
      store.addSemantic("pref.language", "rust");
      store.addLesson("Verify before publishing");
      store.addLesson("Ask before push");
    },
  });
  await fixture.emit("session_start");
  assertPendingCount(fixture, 4);
  await reviewChoice(fixture, "helix", "accept");
  assertPendingCount(fixture, 3);
  await reviewChoice(fixture, "rust", "reject");
  assertPendingCount(fixture, 2);
  await reviewChoice(fixture, "Verify before publishing", "edit", "Review before publishing");
  assertPendingCount(fixture, 2);
  await reviewChoice(fixture, "Review before publishing", "forget");
  assertPendingCount(fixture, 1);
  await reviewChoice(fixture, "Ask before push", "accept");
  assertPendingCount(fixture, 0);
});

test("only the interactive main TUI is eligible, depth is not an identity", () => {
  for (const mode of ["rpc", "print", "sdk", undefined]) {
    assert.equal(isMainInteractiveContext({ mode, hasUI: true }, {}), false);
  }
  assert.equal(isMainInteractiveContext({ mode: "tui", hasUI: false }, {}), false);
  assert.equal(isMainInteractiveContext({ mode: "tui", hasUI: true }, {}), true);
  assert.equal(hasWorkerIdentity({ PI_SUBAGENT_DEPTH: "3" }), false);
  for (const key of [
    "PI_SUBAGENT_ID",
    "PI_SUBAGENT_NAME",
    "PI_SUBAGENT_ROLE",
    "PI_SUBAGENT_GUIDANCE_V1",
    "PI_HARNESS_CHILD_ID",
    "PI_HARNESS_TASK_ID",
    "PI_HARNESS_GROUP_ID",
    "PI_DEDICATED_GOAL_CHILD",
    "PI_DEDICATED_GOAL_BINDING",
    "PI_TUI_WORKER_ID",
    "PI_TUI_WORKER_MANIFEST",
    "PI_TUI_WORKER_SESSION_ID",
    "PI_TUI_WORKER_TASK_ID",
  ]) {
    assert.equal(hasWorkerIdentity({ [key]: "worker" }), true, key);
    assert.equal(
      isMainInteractiveContext({ mode: "tui", hasUI: true }, { [key]: "worker" }),
      false,
      key,
    );
  }
});

test("ineligible modes never prepare storage or start a model", async (t) => {
  let semanticReads = 0;
  let lessonReads = 0;
  t.mock.method(MemoryStore.prototype, "searchAcceptedSemantic", () => {
    semanticReads++;
    return [];
  });
  t.mock.method(MemoryStore.prototype, "searchAccepted", () => {
    lessonReads++;
    return [];
  });
  const fixture = await runtimeFixture(t);
  for (const mode of ["rpc", "print", "sdk"]) {
    const ctx = { ...fixture.ctx, mode };
    await fixture.emit("session_start", {}, ctx);
    await fixture.emit("input", { source: "interactive", text: "helix" }, ctx);
    await fixture.emit("before_agent_start", { prompt: "helix", messageType: "user" }, ctx);
    await fixture.command("learn", ctx);
    await fixture.search("helix", ctx);
  }
  assert.equal(fixture.prepared(), 0);
  assert.equal(fixture.opened(), 0);
  assert.equal(fixture.calls.length, 0);
  assert.equal(semanticReads, 0);
  assert.equal(lessonReads, 0);
});

test("worker identities block real lifecycle storage, commands and tools", async (t) => {
  let semanticReads = 0;
  let lessonReads = 0;
  t.mock.method(MemoryStore.prototype, "searchAcceptedSemantic", () => {
    semanticReads++;
    return [];
  });
  t.mock.method(MemoryStore.prototype, "searchAccepted", () => {
    lessonReads++;
    return [];
  });
  const fixture = await runtimeFixture(t);
  for (const key of [
    "PI_SUBAGENT_ID",
    "PI_HARNESS_CHILD_ID",
    "PI_HARNESS_TASK_ID",
    "PI_HARNESS_GROUP_ID",
    "PI_DEDICATED_GOAL_CHILD",
    "PI_DEDICATED_GOAL_BINDING",
    "PI_TUI_WORKER_MANIFEST",
  ]) {
    const previous = process.env[key];
    process.env[key] = "worker";
    try {
      await fixture.emit("session_start");
      await confirmInput(fixture, "I prefer helix.");
      await fixture.command("learn");
      await fixture.search("helix");
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  assert.equal(fixture.prepared(), 0);
  assert.equal(fixture.calls.length, 0);
  assert.equal(semanticReads, 0);
  assert.equal(lessonReads, 0);
});

test("disabled settings and failed local guard prevent constructor calls", async (t) => {
  const disabled = await runtimeFixture(t, { enabled: false });
  await disabled.emit("session_start");
  assert.equal(disabled.prepared(), 0);
  assert.equal(disabled.opened(), 0);
  const unsafe = await runtimeFixture(t, { pathError: true });
  await unsafe.emit("session_start");
  assert.equal(unsafe.prepared(), 1);
  assert.equal(unsafe.opened(), 0);
});

test("historical, extension, injected, parent and custom text cannot train", async (t) => {
  const fixture = await runtimeFixture(t);
  fixture.ctx.sessionManager.buildContextEntries = () => [
    { type: "message", message: { role: "user", content: "historical secret" } },
    { type: "custom_message", customType: "parent-notice", content: "parent secret" },
  ];
  await fixture.emit("session_start");
  await fixture.emit("before_agent_start", { prompt: "historical secret", messageType: "user" });
  for (const source of ["extension", "rpc", "injected", "parent", undefined]) {
    await fixture.emit("input", { source, text: `untrusted ${source}` });
    await fixture.emit("before_agent_start", {
      prompt: `untrusted ${source}`,
      messageType: "user",
    });
  }
  await fixture.emit("input", { source: "interactive", text: "custom secret" });
  await fixture.emit("before_agent_start", { prompt: "custom secret", messageType: "custom" });
  await fixture.emit("input", { source: "interactive", text: "unmatched secret" });
  await fixture.emit("before_agent_start", { prompt: "different text", messageType: "user" });
  await fixture.command("learn");
  assert.equal(fixture.calls.length, 0);
  await confirmInput(fixture, "I prefer the helix editor.");
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
  const prompt = JSON.stringify(fixture.calls[0][1]);
  assert.match(prompt, /I prefer the helix editor/);
  assert.doesNotMatch(prompt, /historical secret|parent secret|custom secret|unmatched secret/);
  assert.doesNotMatch(prompt, /untrusted|different text/);
});

test("learned candidates stay invisible until human review accepts them", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer helix and checks before publishing.");
  await fixture.command("learn");
  await flushTasks();
  const store = fixture.stores[0]!;
  assert.equal(store.listSemantic("pending").length, 1);
  assert.equal(store.listLessons("pending").length, 1);
  let semanticResults: Array<{ key: string; value: string }> = [];
  let lessonResults: Array<{ id: string; rule: string }> = [];
  const searchSemantic = store.searchAcceptedSemantic.bind(store);
  const searchLessons = store.searchAccepted.bind(store);
  t.mock.method(store, "searchAcceptedSemantic", (query, limit) => {
    const results = searchSemantic(query, limit);
    semanticResults = results.map(({ key, value }) => ({ key, value }));
    return results;
  });
  t.mock.method(store, "searchAccepted", (query, limit, project) => {
    const results = searchLessons(query, limit, project);
    lessonResults = results.map(({ id, rule }) => ({ id, rule }));
    return results;
  });
  await fixture.search("helix publishing");
  assert.deepEqual(semanticResults, []);
  assert.deepEqual(lessonResults, []);
  assert.equal(await confirmInput(fixture, "helix publishing"), undefined);
  fixture.selections.push((choices: string[]) => choices.find((value) => value.includes("helix")));
  fixture.selections.push("accept");
  await fixture.command("review");
  assert.equal(store.getSemantic("pref.editor")?.status, "accepted");
  await fixture.search("helix");
  assert.deepEqual(semanticResults, [{ key: "pref.editor", value: "helix" }]);
  assert.deepEqual(lessonResults, []);
  const recalled = await confirmInput(fixture, "helix");
  assert.deepEqual(recalled.message.details.semantic, [
    semanticRecallId(store.getSemantic("pref.editor")!),
  ]);
  fixture.selections.push((choices: string[]) => choices[0]);
  fixture.selections.push("reject");
  await fixture.command("review");
  assert.equal(store.listLessons("rejected").length, 1);
  fixture.selections.push((choices: string[]) => choices[0]);
  await fixture.command("forget");
  assert.equal(store.getSemantic("pref.editor"), undefined);
});

test("a successful learning pass posts no notice; the status bar reports the count", async (t) => {
  const extraction = deferred<any>();
  const fixture = await runtimeFixture(t, { complete: () => extraction.promise });
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer helix and checks before publishing.");
  await fixture.command("learn");
  await flushTasks();
  // Only what the finished pass posts matters; starting a manual pass is announced.
  const noticesBefore = fixture.notifications.length;
  extraction.resolve(modelResult());
  await flushTasks();
  const pending = fixture.stores[0]!.countPending();
  assert.ok(pending > 0, "the pass added candidates");
  assert.deepEqual(fixture.notifications.slice(noticesBefore), []);
  assertPendingCount(fixture, pending);
});

test("human edit overrides a high-confidence fact and requires reapproval", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  fixture.stores[0]!.addSemantic("pref.editor", "helix", 0.9);
  fixture.selections.push((choices: string[]) => choices[0]);
  fixture.selections.push("edit");
  fixture.edits.push("neovim");
  await fixture.command("review");
  assert.equal(fixture.dialogs.at(-1), "helix");
  assert.equal(fixture.stores[0]!.getSemantic("pref.editor")?.value, "neovim");
  assert.equal(fixture.stores[0]!.getSemantic("pref.editor")?.status, "pending");
});

test("human acceptance cannot approve an unseen replacement fact during review", async (t) => {
  const action = deferred<any>();
  const fixture = await runtimeFixture(t, {
    seedStore: (store: MemoryStore) => store.addSemantic("pref.editor", "displayed-editor"),
  });
  await fixture.emit("session_start");
  fixture.selections.push((choices: string[]) =>
    choices.find((choice) => choice.includes("displayed-editor")),
  );
  fixture.selections.push(() => action.promise);
  const reviewing = fixture.command("review");
  await flushTasks();
  assert.ok(fixture.dialogs[0].some((choice: string) => choice.includes("displayed-editor")));
  assert.ok(fixture.dialogs[1].includes("accept"));
  fixture.stores[0]!.addSemantic("pref.editor", "helix");
  await flushTasks();
  assert.equal(fixture.stores[0]!.getSemantic("pref.editor")?.value, "helix");
  const notificationsBeforeAcceptance = fixture.notifications.length;
  action.resolve("accept");
  await reviewing;
  assert.equal(fixture.stores[0]!.getSemantic("pref.editor")?.status, "pending");
  await fixture.search("helix");
  assert.equal(await confirmInput(fixture, "helix"), undefined);
  assertPendingCount(fixture, 1);
  assert.ok(
    fixture.notifications
      .slice(notificationsBeforeAcceptance)
      .some((notice) => notice.level === "warning" || notice.level === "error"),
  );
});

test("forget query reaches accepted lessons older than the default page", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  const store = fixture.stores[0]!;
  const target = store.addLesson("older-forget-target").id!;
  assert.ok(target);
  store.setLessonStatus(target, "accepted");
  for (let index = 0; index < 55; index += 1) {
    const id = store.addLesson(`unrelated-filler-${index}`).id!;
    assert.ok(id);
    store.setLessonStatus(id, "accepted");
  }
  const database = new DatabaseSync(fixture.databasePaths[0]!);
  database
    .prepare("UPDATE lessons SET created_at = ? WHERE id = ?")
    .run("2000-01-01 00:00:00", target);
  database.close();
  fixture.selections.push((choices: string[]) =>
    choices.find((choice) => choice.includes("older-forget-target")),
  );
  await fixture.command("forget older-forget-target");
  assert.ok(
    !store
      .listLessons("accepted", undefined, undefined, 1000)
      .some((lesson) => lesson.id === target),
  );
  assert.ok(
    fixture.dialogs.some(
      (choices) =>
        Array.isArray(choices) && choices.some((choice) => choice.includes("older-forget-target")),
    ),
  );
});

for (const stage of ["selection", "action", "edit"]) {
  test(`shutdown invalidates stale review ${stage} dialog`, async (t) => {
    const fixture = await runtimeFixture(t);
    await fixture.emit("session_start");
    fixture.stores[0]!.addSemantic("pref.editor", "helix");
    const pending = deferred<any>();
    let selectedChoice: string | undefined;
    if (stage === "selection") {
      fixture.selections.push((choices: string[]) => {
        selectedChoice = choices[0];
        return pending.promise;
      });
    } else {
      fixture.selections.push((choices: string[]) => choices[0]);
      if (stage === "action") fixture.selections.push(() => pending.promise);
      else {
        fixture.selections.push("edit");
        fixture.ctx.ui.input = () => pending.promise;
      }
    }
    const reviewing = fixture.command("review");
    await flushTasks();
    await fixture.emit("session_shutdown");
    const notices = fixture.notices.length;
    pending.resolve(
      stage === "selection" ? selectedChoice : stage === "action" ? "accept" : "neovim",
    );
    await reviewing;
    assert.equal(fixture.notices.length, notices);
    await fixture.emit("session_start");
    assert.equal(fixture.stores[1]!.listSemantic("accepted").length, 0);
  });
}

for (const lifecycle of ["session_shutdown", "session_start"]) {
  const description = `${lifecycle} cancels inflight model immediately and ignores late results`;
  test(description, { timeout: 2000 }, async (t) => {
    const pending = deferred<any>();
    const activeTimers = new Set<any>();
    const originalSetTimeout = globalThis.setTimeout;
    const originalClearTimeout = globalThis.clearTimeout;
    t.mock.method(globalThis, "setTimeout", (...args: any[]) => {
      const timer = originalSetTimeout(...args);
      if (args[1] >= 45_000) activeTimers.add(timer);
      return timer;
    });
    t.mock.method(globalThis, "clearTimeout", (timer: any) => {
      activeTimers.delete(timer);
      return originalClearTimeout(timer);
    });
    const fixture = await runtimeFixture(t, { complete: () => pending.promise });
    await fixture.emit("session_start");
    await confirmInput(fixture, "I prefer helix.");
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 1);
    const signal = fixture.calls[0][2].signal;
    const started = performance.now();
    await fixture.emit(lifecycle);
    assert.ok(performance.now() - started < 250);
    assert.equal(signal.aborted, true);
    await flushTasks();
    assert.equal(activeTimers.size, 0);
    const notices = fixture.notices.length;
    pending.resolve(modelResult());
    await flushTasks();
    assert.equal(fixture.notices.length, notices);
    const persisted = new MemoryStore(fixture.databasePaths[0]!);
    try {
      assert.equal(persisted.listSemantic("pending").length, 0);
      assert.equal(persisted.listLessons("pending").length, 0);
    } finally {
      persisted.close();
    }
    if (lifecycle === "session_start") {
      assert.equal(fixture.stores[1]!.listSemantic("pending").length, 0);
      await confirmInput(fixture, "I prefer a different editor.");
      await fixture.command("learn");
      await flushTasks();
      assert.equal(fixture.calls.length, 2);
    }
  });
}

test("successful learning consumes confirmed inputs instead of relearning forever", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer verbose summaries.");
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 1);
});

test("learning consumes only its snapshot and retains new inflight human input", async (t) => {
  const pending = deferred<any>();
  let completions = 0;
  const fixture = await runtimeFixture(t, {
    complete: () => {
      completions += 1;
      return completions === 1 ? pending.promise : Promise.resolve(modelResult());
    },
  });
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer verbose summaries.");
  await fixture.command("learn");
  await flushTasks();
  await confirmInput(fixture, "Always ask before publishing.");
  pending.resolve(modelResult());
  await flushTasks();
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 2);
  const secondPrompt = JSON.stringify(fixture.calls[1][1]);
  assert.match(secondPrompt, /Always ask before publishing/);
  assert.doesNotMatch(secondPrompt, /I prefer verbose summaries/);
  await fixture.command("learn");
  await flushTasks();
  assert.equal(fixture.calls.length, 2);
});

test("a tier consolidation model follows the session's provider", async (t) => {
  for (const [provider, expected] of [
    ["claude-bridge", "claude-haiku-5-5"],
    ["openai-codex", "gpt-6-luna"],
  ]) {
    const fixture = await runtimeFixture(t, {
      consolidationModel: "cheap",
      sessionModel: { provider, id: "session-model", api: "test-api" },
    });
    await fixture.emit("session_start");
    await confirmInput(fixture, "I prefer the helix editor.");
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 1);
    assert.deepEqual(
      { provider: fixture.calls[0][0].provider, id: fixture.calls[0][0].id },
      { provider, id: expected },
    );
  }
});

test("learning failure posts an error-level notification", async (t) => {
  const fixture = await runtimeFixture(t, {
    complete: async () => {
      throw new Error("Unavailable physical role model claude-bridge/gpt-6-luna. Request blocked.");
    },
  });
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer the helix editor.");
  await fixture.command("learn");
  await flushTasks();
  assert.ok(fixture.notifications.some((notice) => notice.level === "error"));
});

for (const failure of [
  { stopReason: "error", errorMessage: "Fake provider failure" },
  { stopReason: "aborted" },
  { stopReason: "stop", errorMessage: "Fake provider failure" },
]) {
  const description = `model failure ${JSON.stringify(failure)} preserves inputs for retry`;
  test(description, async (t) => {
    let attempts = 0;
    const fixture = await runtimeFixture(t, {
      complete: async () => {
        attempts += 1;
        return attempts === 1 ? { ...modelResult(), ...failure } : modelResult();
      },
    });
    await fixture.emit("session_start");
    await confirmInput(fixture, "I prefer the helix editor.");
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 1);
    assert.equal(fixture.stores[0]!.listSemantic("pending").length, 0);
    assert.equal(fixture.stores[0]!.listLessons("pending").length, 0);
    assert.ok(
      fixture.notifications.some(
        (notice) => notice.level === "error" || notice.level === "warning",
      ),
    );
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 2);
    assert.match(JSON.stringify(fixture.calls[1][1]), /I prefer the helix editor/);
    assert.equal(fixture.stores[0]!.listSemantic("pending").length, 1);
    await fixture.command("learn");
    await flushTasks();
    assert.equal(fixture.calls.length, 2);
  });
}

test("recall deduplicates active context and returns after compaction removes it", async (t) => {
  const fixture = await runtimeFixture(t);
  let contextEntries: any[] = [];
  fixture.ctx.sessionManager.buildContextEntries = () => contextEntries;
  await fixture.emit("session_start");
  const store = fixture.stores[0]!;
  store.addSemantic("pref.editor", "helix");
  store.setSemanticStatus("pref.editor", "accepted");
  const first = await confirmInput(fixture, "Which editor should I use?");
  assert.deepEqual(first.message.details.semantic, [
    semanticRecallId(store.getSemantic("pref.editor")!),
  ]);
  contextEntries = [{ type: "custom_message", ...first.message }];
  assert.equal(await confirmInput(fixture, "Which editor should I use?"), undefined);
  contextEntries = [];
  await fixture.emit("session_compact", { compactionEntry: {}, fromExtension: false });
  const restored = await confirmInput(fixture, "Which editor should I use?");
  assert.deepEqual(restored.message.details.semantic, [
    semanticRecallId(store.getSemantic("pref.editor")!),
  ]);
  assert.deepEqual(restored.message.details.semantic, first.message.details.semantic);
});

test("shutdown without explicit learning never calls a model", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer helix.");
  await fixture.emit("session_shutdown");
  assert.equal(fixture.calls.length, 0);
});
