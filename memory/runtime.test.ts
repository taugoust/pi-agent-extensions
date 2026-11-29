import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import memoryExtension, { hasWorkerIdentity, isMainInteractiveContext } from "./index.ts";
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
  let opened = 0;
  let prepared = 0;
  const pi = {
    on: (event: string, handler: Function) => events.set(event, handler),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerTool: (tool: any) => tools.set(tool.name, tool),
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
        consolidationModel: "openai-codex/gpt-6-luna",
        lessonInjection: "selective",
      }),
      openDatabase: async () => {
        prepared += 1;
        if (options.pathError) throw new Error("unsafe storage");
        const path = join(root, `memory-${opened}.db`);
        const store = new MemoryStore(path);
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
    sessionManager: { buildContextEntries: () => [] },
    modelRegistry: {
      find: (provider: string, id: string) => ({ provider, id }),
      hasConfiguredAuth: () => true,
      getApiKey: async () => "fake-test-key",
      complete,
    },
    ui: {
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
    },
  };
  const emit = (event: string, data: any = {}, context = ctx) => events.get(event)?.(data, context);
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
    opened: () => opened,
    prepared: () => prepared,
  };
}

async function confirmInput(fixture: any, text: string) {
  await fixture.emit("input", { text, source: "interactive" });
  return fixture.emit("before_agent_start", { prompt: text, messageType: "user" });
}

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
});

test("worker identities block real lifecycle storage, commands and tools", async (t) => {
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
      assert.doesNotMatch(await fixture.search("helix"), /pref.editor: helix/);
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }
  assert.equal(fixture.prepared(), 0);
  assert.equal(fixture.calls.length, 0);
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
  assert.doesNotMatch(await fixture.search("helix publishing"), /pref.editor: helix/);
  assert.equal(await confirmInput(fixture, "helix publishing"), undefined);
  fixture.selections.push((choices: string[]) => choices.find((value) => value.includes("helix")));
  fixture.selections.push("accept");
  await fixture.command("review");
  assert.equal(store.getSemantic("pref.editor")?.status, "accepted");
  assert.match(await fixture.search("helix"), /helix/);
  const recalled = await confirmInput(fixture, "helix");
  assert.match(recalled.message.content, /helix/);
  fixture.selections.push((choices: string[]) => choices[0]);
  fixture.selections.push("reject");
  await fixture.command("review");
  assert.equal(store.listLessons("rejected").length, 1);
  fixture.selections.push((choices: string[]) => choices[0]);
  await fixture.command("forget");
  assert.equal(store.getSemantic("pref.editor"), undefined);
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
  assert.match(first.message.content, /helix/);
  contextEntries = [{ type: "custom_message", ...first.message }];
  assert.equal(await confirmInput(fixture, "Which editor should I use?"), undefined);
  contextEntries = [];
  await fixture.emit("session_compact", { compactionEntry: {}, fromExtension: false });
  const restored = await confirmInput(fixture, "Which editor should I use?");
  assert.match(restored.message.content, /helix/);
  assert.deepEqual(restored.message.details.semantic, first.message.details.semantic);
});

test("shutdown without explicit learning never calls a model", async (t) => {
  const fixture = await runtimeFixture(t);
  await fixture.emit("session_start");
  await confirmInput(fixture, "I prefer helix.");
  await fixture.emit("session_shutdown");
  assert.equal(fixture.calls.length, 0);
});
