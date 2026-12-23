// Deterministic, network-forbidden stock Pi/Node integration. No live sessions.
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { registerHooks } from "node:module";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
assert.match(process.version, /^v24\./);
const sdkDist = dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
assert.equal(JSON.parse(readFileSync(join(sdkDist, "../package.json"), "utf8")).version, "1.4.0");
const root = pathToFileURL(join(import.meta.dirname, "..") + "/").href;
const aiUrl = pathToFileURL(
  join(sdkDist, "../node_modules/@earendil-works/pi-ai/dist/index.js"),
).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-ai") return { url: aiUrl, shortCircuit: true };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith(root)
    ) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (!existsSync(new URL(specifier, context.parentURL)) && existsSync(source))
        return { url: source.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    return next(
      url,
      url.endsWith(".json") && url.startsWith(root)
        ? { ...context, importAttributes: { ...context.importAttributes, type: "json" } }
        : context,
    );
  },
});
const { AssistantMessageEventStream } = await import(aiUrl);
const { default: idle, REMOTE_PREFLIGHT_KEY } = await import("./index.ts");
const { installQuietState, QUIET_STATE_RECEIPT_CUSTOM_TYPE } =
  await import("../shared/quiet-state.ts");
const { admitHarnessWake } = await import("../shared/idle-admission.ts");
const test = (name, fn) => nodeTest(name, { timeout: 10000 }, fn);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
async function advanceGuidanceTimer(timer) {
  if (timer.cancelled) return;
  timer.fired = true;
  await timer.callback();
}
async function until(predicate) {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return;
    await tick();
  }
  throw Error("condition not reached");
}
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
function response(provider = "probe", tokens = 3000) {
  return {
    role: "assistant",
    provider,
    model: "model",
    api: "openai-completions",
    content: [{ type: "text", text: "Synthetic result" }],
    stopReason: "stop",
    timestamp: Date.now(),
    usage: { input: tokens, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: tokens + 1, cost },
  };
}
async function fixture(options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "idle-stock-"));
  const originalFetch = globalThis.fetch,
    previousWorker = process.env.PI_SUBAGENT_ID,
    previousAgent = process.env.AGENTSH_SUBAGENT_ID;
  delete process.env.PI_SUBAGENT_ID;
  delete process.env.AGENTSH_SUBAGENT_ID;
  if (options.worker) process.env.PI_SUBAGENT_ID = "test-child";
  let network = 0;
  globalThis.fetch = async () => {
    network++;
    throw Error("NETWORK FORBIDDEN");
  };
  const stats = {
    physical: 0,
    summary: 0,
    messages: [],
    requestUsers: [],
    hooks: [],
    modelSelections: [],
    shutdowns: 0,
    errors: [],
  };
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 128 },
    retry: { enabled: false },
    cacheWarming: "off",
  });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(dir, "models"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  let ctx, quiet;
  const extension = (pi) => {
    for (const provider of ["probe", "small"])
      pi.registerProvider(provider, {
        api: "openai-completions",
        apiKey: "fake",
        baseUrl: "https://invalid.invalid",
        models: ["model", "small-model"].map((id) => ({
          id,
          name: `${provider}/${id}`,
          reasoning: true,
          input: ["text"],
          cost,
          contextWindow: 10000,
          maxTokens: 1000,
        })),
        streamSimple(model, transcript, streamOptions) {
          stats[model.id === "small-model" ? "summary" : "physical"]++;
          if (model.id === "small-model") options.duringSummary?.(ctx, manager, stats);
          if (model.id !== "small-model")
            stats.requestUsers.push(
              transcript.messages
                .filter((message) => message.role === "user")
                .map((message) => message.content),
            );
          const stream = new AssistantMessageEventStream();
          queueMicrotask(async () => {
            try {
              await streamOptions?.onPayload?.({ messages: transcript.messages }, model);
              const output =
                model.id === "model" && options.physical
                  ? await options.physical(stats.physical)
                  : model.id === "small-model" && options.summary
                    ? await options.summary(stats.summary)
                    : response(provider);
              stream.push({ type: "done", reason: "stop", message: output });
            } catch (error) {
              stream.push({
                type: "error",
                reason: "error",
                error: { ...response(provider), stopReason: "error", errorMessage: String(error) },
              });
            } finally {
              stream.end();
            }
          });
          return stream;
        },
      });
    options.beforeIdle?.(pi);
    idle(pi, {
      readSettings: () => ({
        idleMinutes: 1,
        contextPercent: 20,
        cheapCompactionModel: "probe/small-model:off",
      }),
    });
    // Synthetic job completions have no real job store. Authorize claiming exactly them.
    quiet = installQuietState(pi, 1, async () => "send");
    pi.on("session_start", (_event, context) => {
      ctx = context;
    });
    pi.on("session_shutdown", () => stats.shutdowns++);
    pi.on("message_end", (event) => stats.messages.push(event.message));
    pi.on("model_select", (event) => stats.modelSelections.push(event));
    options.register?.(pi);
  };
  const manager = SessionManager.create(dir, join(dir, "sessions"));
  manager.appendMessage({
    role: "user",
    content: "Earlier request ".repeat(1000),
    timestamp: Date.now() - 120001,
  });
  manager.appendMessage({ ...response(), timestamp: Date.now() - 120000 });
  manager.appendMessage({
    role: "user",
    content: "Recent request ".repeat(40),
    timestamp: Date.now() - 119999,
  });
  manager.appendMessage({ ...response(), timestamp: Date.now() - 119998 });
  manager.appendModelChange("probe", "model");
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [extension],
  });
  await loader.reload();
  const model = modelRuntime.getModel("probe", "model");
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model,
    sessionManager: manager,
    settingsManager: settings,
    resourceLoader: loader,
    noTools: "builtin",
  });
  await session.bindExtensions({ mode: "rpc", onError: (error) => stats.errors.push(error) });
  // Extension registrations become available through the bound runtime. Select
  // only synthetic catalog models; no provider defaults or host credentials.
  await session.setModel(modelRuntime.getModel("probe", "model"));
  return {
    dir,
    session,
    get ctx() {
      return ctx;
    },
    manager,
    stats,
    get quiet() {
      return quiet;
    },
    get capability() {
      return globalThis[REMOTE_PREFLIGHT_KEY];
    },
    async close() {
      let cleanupError;
      const cleanup = async (action) => {
        try {
          await action();
        } catch (error) {
          cleanupError ??= error;
        }
      };
      await cleanup(() => session.abort());
      const shutdownErrors = stats.errors.length;
      await cleanup(() =>
        session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" }),
      );
      await cleanup(() =>
        assert.equal(
          stats.errors.length,
          shutdownErrors,
          "session_shutdown handlers must not report errors",
        ),
      );
      await cleanup(() => session.dispose());
      await cleanup(() => modelRuntime.dispose?.());
      globalThis.fetch = originalFetch;
      if (previousWorker === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = previousWorker;
      if (previousAgent === undefined) delete process.env.AGENTSH_SUBAGENT_ID;
      else process.env.AGENTSH_SUBAGENT_ID = previousAgent;
      delete globalThis.__piIdleContextParentV1;
      await cleanup(() => rmSync(dir, { recursive: true, force: true }));
      await cleanup(() => assert.equal(network, 0));
      if (cleanupError) throw cleanupError;
    },
  };
}

test(
  "root RPC submission is consumed and remains pending without UI; Ignore releases exactly " +
    "once",
  async () => {
    const f = await fixture();
    try {
      await f.session.prompt("request", { source: "rpc" });
      await until(() => f.capability.pending);
      assert.equal(f.stats.physical, 0);
      assert.equal(f.capability.pending.state, "pending");
      const id = f.capability.pending.id;
      await f.session.prompt(`/idle-context ignore ${id}`, { source: "rpc" });
      await until(() => f.stats.physical === 1);
      await f.session.waitForIdle();
      assert.equal(f.capability.decide(id, "ignore"), false);
      assert.equal(f.stats.physical, 1);
    } finally {
      await f.close();
    }
  },
);
test("Cancel drops submitted input without a model request", async () => {
  const f = await fixture();
  try {
    await f.session.prompt("cancelled", { source: "rpc" });
    await until(() => f.capability.pending);
    f.capability.decide(f.capability.pending.id, "cancel");
    await until(() => !f.capability.pending);
    assert.equal(f.stats.physical, 0);
  } finally {
    await f.close();
  }
});
test(
  "explicit Compact persists native cheap summary before one ordinary-model " + "request",
  async () => {
    const f = await fixture();
    try {
      await f.session.prompt("after summary", { source: "rpc" });
      await until(() => f.capability.pending);
      f.capability.decide(f.capability.pending.id, "compact");
      await until(() => f.stats.physical === 1).catch((error) => {
        throw new Error(
          `${error.message}: ` +
            `${JSON.stringify({
              stats: f.stats,
              pending: f.capability.pending,
              branch: f.manager.getBranch().map((e) => ({
                type: e.type,
                id: e.id,
                parentId: e.parentId,
                customType: e.customType,
                data: e.data,
                details: e.details,
              })),
            })}`,
        );
      });
      await f.session.waitForIdle();
      const compaction = f.manager.getBranch().findLast((e) => e.type === "compaction");
      assert.equal(compaction.details.idleContextNativeCompaction, 1);
      assert.ok(compaction.details.idleContextExplicitAttempt);
      assert.equal(f.stats.summary, 1);
      assert.equal(f.session.model.provider, "probe");
      assert.equal(
        f.stats.requestUsers
          .flat()
          .filter((content) => JSON.stringify(content).includes("after summary")).length,
        1,
        "the original intercepted text must reach an ordinary model request exactly once after " +
          "compaction",
      );
    } finally {
      await f.close();
    }
  },
);
test(
  "bridge preflight Compact preserves notification entries and original prompt exactly " + "once",
  async () => {
    const f = await fixture({
      duringSummary: (_ctx, manager) =>
        manager.appendCustomMessageEntry(
          "harness-state",
          "Background work finished during compaction.",
          true,
        ),
    });
    try {
      const preflight = f.capability.check();
      await until(() => f.capability.pending);
      f.capability.decide(f.capability.pending.id, "compact");
      assert.equal(await preflight, "continue");
      const compaction = f.manager.getBranch().findLast((entry) => entry.type === "compaction");
      assert.ok(
        compaction,
        "preflight must finish compacting before the bridge submits its original payload",
      );
      const notification = f.manager
        .getBranch()
        .findLast(
          (entry) => entry.type === "custom_message" && entry.customType === "harness-state",
        );
      assert.ok(notification, "the asynchronous notification must remain on the active branch");
      assert.equal(
        compaction.parentId,
        notification.id,
        "Pi appends the valid summary after the notification added during summary generation",
      );
      const prompt = "bridge preflight original";
      await f.session.prompt(prompt, { source: "extension" });
      await until(() => f.stats.physical === 1);
      await f.session.waitForIdle();
      const delivered = f.stats.requestUsers
        .flat()
        .filter((content) => JSON.stringify(content).includes(prompt));
      assert.equal(
        delivered.length,
        1,
        "the exact original prompt reaches one ordinary model request",
      );
      assert.ok(
        JSON.stringify(delivered[0]).includes(prompt),
        "the original prompt text reaches the model unchanged",
      );
      const original = f.manager
        .getBranch()
        .findLast(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "user" &&
            JSON.stringify(entry.message.content).includes(prompt),
        );
      const activeBranch = f.manager.getBranch();
      assert.ok(
        activeBranch.findIndex((entry) => entry.id === compaction.id) <
          activeBranch.findIndex((entry) => entry.id === original.id),
        "original message follows the compaction in the active branch",
      );
      assert.equal(f.stats.physical, 1);
    } finally {
      await f.close();
    }
  },
);
test("bridge-owned compact result is accepted with either hook registration order", async () => {
  const bridgeHook = (pi) =>
    pi.on("session_before_compact", (event) => ({
      compaction: {
        summary: "Bridge-owned idle summary",
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        usage: response().usage,
        details: { bridgeSummary: true },
      },
    }));
  for (const bridgeRunsLast of [false, true]) {
    const f = await fixture(bridgeRunsLast ? { register: bridgeHook } : { beforeIdle: bridgeHook });
    try {
      const preflight = f.capability.check();
      await until(() => f.capability.pending);
      f.capability.decide(f.capability.pending.id, "compact");
      assert.equal(await preflight, "continue");
      const compaction = f.manager.getBranch().findLast((entry) => entry.type === "compaction");
      const branch = f.manager.getBranch();
      const compactIndex = branch.findIndex((entry) => entry.id === compaction?.id);
      assert.ok(compaction);
      assert.equal(compaction.fromHook, true);
      assert.equal(branch[compactIndex - 1].id, compaction.parentId);
      assert.ok(branch.some((entry) => entry.id === compaction.firstKeptEntryId));
      assert.equal(compaction.summary === "Bridge-owned idle summary", bridgeRunsLast);
      if (bridgeRunsLast) assert.equal(compaction.details.idleContextExplicitAttempt, undefined);
      else assert.equal(typeof compaction.details.idleContextExplicitAttempt, "string");
      assert.equal(f.stats.summary, 1, "both registered handlers may prepare a summary");
    } finally {
      await f.close();
    }
  }
});
test("user cancellation during compaction is not retained as a failed prompt", async () => {
  let f;
  f = await fixture({
    duringSummary: () => {
      const pending = f.capability.pending;
      if (pending?.state === "compacting") f.capability.decide(pending.id, "cancel");
    },
  });
  try {
    await f.session.prompt("cancel this held prompt", { source: "rpc" });
    await until(() => f.capability.pending);
    f.capability.decide(f.capability.pending.id, "compact");
    await until(() =>
      f.manager
        .getBranch()
        .some(
          (entry) =>
            entry.customType === "idle-context-submission" && entry.data.state === "cancelled",
        ),
    );
    const records = f.manager
      .getBranch()
      .filter((entry) => entry.customType === "idle-context-submission");
    assert.equal(records.at(-1).data.text, "cancel this held prompt");
    assert.equal(
      records.some((entry) => entry.data.state === "failed"),
      false,
    );
    assert.equal(f.stats.physical, 0);
  } finally {
    await f.close();
  }
});
test("remote preflight errors reject and retain the exact original payload", async () => {
  const rejectCompaction = (pi) => pi.on("session_before_compact", () => ({ cancel: true }));
  const f = await fixture({ register: rejectCompaction });
  try {
    const preflight = f.capability.check();
    await until(() => f.capability.pending);
    f.capability.decide(f.capability.pending.id, "compact");
    await assert.rejects(preflight);
    const payload = {
      text: "remote payload after rejection",
      images: [{ type: "image", data: "exact-image", mimeType: "image/png" }],
      streamingBehavior: "followUp",
    };
    assert.equal(f.capability.retainPrompt(payload, "compaction rejected"), true);
    const record = f.manager
      .getBranch()
      .findLast((entry) => entry.customType === "idle-context-submission").data;
    assert.equal(record.state, "failed");
    assert.equal(record.text, payload.text);
    assert.deepEqual(record.images, payload.images);
    assert.equal(record.streamingBehavior, "followUp");
    assert.equal(f.stats.physical, 0);
  } finally {
    await f.close();
  }
});
test("terminal held prompt survives a Pi compaction rejection", async () => {
  const rejectCompaction = (pi) => pi.on("session_before_compact", () => ({ cancel: true }));
  const f = await fixture({ register: rejectCompaction });
  try {
    await f.session.prompt("terminal prompt after rejection", { source: "rpc" });
    await until(() => f.capability.pending);
    f.capability.decide(f.capability.pending.id, "compact");
    await until(() =>
      f.manager
        .getBranch()
        .some(
          (entry) =>
            entry.customType === "idle-context-submission" && entry.data.state === "failed",
        ),
    );
    const record = f.manager
      .getBranch()
      .findLast((entry) => entry.customType === "idle-context-submission").data;
    assert.equal(record.text, "terminal prompt after rejection");
    assert.equal(record.state, "failed");
    assert.equal(f.stats.physical, 0);
  } finally {
    await f.close();
  }
});
test(
  "a real branch switch during summary generation still cancels the original bridge " + "prompt",
  async () => {
    let oldLeaf;
    const f = await fixture({
      duringSummary: (_ctx, manager) => {
        oldLeaf = manager.getLeafId();
        manager.branch(manager.getBranch()[0].id);
      },
    });
    try {
      const preflight = f.capability.check();
      await until(() => f.capability.pending);
      f.capability.decide(f.capability.pending.id, "compact");
      assert.equal(
        await preflight,
        "cancel",
        "the captured leaf no longer belongs to the selected branch",
      );
      assert.notDeepEqual(f.manager.getLeafId(), oldLeaf);
      assert.equal(f.stats.summary, 1, "Pi performed the summary operation");
      assert.equal(f.stats.physical, 0, "a prompt must not dispatch on a switched branch");
    } finally {
      await f.close();
    }
  },
);
test(
  "trusted completion wake auto-compacts and dispatches once without a " + "questionnaire",
  async () => {
    const f = await fixture();
    try {
      const update = { kind: "job", id: "done", completion: true };
      assert.equal(f.quiet.enqueue(f.ctx, update), true);
      assert.equal(f.quiet.enqueue(f.ctx, update), true);
      await until(() => f.stats.physical === 1);
      await f.session.waitForIdle();
      const messages = f.manager
        .getBranch()
        .filter((e) => e.type === "custom_message" && e.customType === "harness-state");
      assert.equal(f.stats.summary, 1);
      assert.equal(f.capability.pending, undefined);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].details.updates.length, 1);
    } finally {
      await f.close();
    }
  },
);
test("Goal contract after compaction preserves pending guidance", async () => {
  const f = await fixture({
    register: (pi) => {
      pi.on("session_compact", () => {
        f.manager.appendCustomMessageEntry(
          "goal-contract",
          "Goal contract refreshed after compaction.",
          false,
        );
        f.manager.appendCustomEntry("harness-state-receipt", { state: "queued" });
        f.manager.appendCustomEntry("goal-state", { goal: { id: "metadata-only" } });
      });
    },
  });
  try {
    f.quiet.enqueue(f.ctx, {
      kind: "notification",
      id: "metadata-guidance",
      child_id: "subagent-child-" + "9".repeat(24),
      requires_guidance: true,
      message: "Deliver after metadata compaction",
    });
    await until(() =>
      f.manager
        .getBranch()
        .some(
          (entry) =>
            (entry.type === "custom" &&
              entry.customType === QUIET_STATE_RECEIPT_CUSTOM_TYPE &&
              entry.data?.key === "notification:metadata-guidance" &&
              entry.data.state === "consumed") ||
            (entry.type === "custom_message" &&
              entry.customType === "harness-state" &&
              entry.details?.updates?.some((update) => update.id === "metadata-guidance")),
        ),
    );
    await f.session.waitForIdle();
    const branch = f.manager.getBranch();
    const messages = branch.filter(
      (entry) => entry.type === "custom_message" && entry.customType === "harness-state",
    );
    assert.equal(f.stats.summary, 1);
    assert.equal(messages.length, 1, "pending guidance must be delivered, not consumed");
    assert.equal(messages[0].details.updates[0].id, "metadata-guidance");
  } finally {
    await f.close();
  }
});
test("validated subagent guidance auto-compacts without a questionnaire", async () => {
  const f = await fixture();
  try {
    f.quiet.enqueue(f.ctx, {
      kind: "notification",
      id: "guidance",
      child_id: "subagent-child-" + "7".repeat(24),
      requires_guidance: true,
      message: "Need a parent decision",
    });
    await until(() => f.stats.physical === 1);
    await f.session.waitForIdle();
    const messages = f.manager
      .getBranch()
      .filter((e) => e.type === "custom_message" && e.customType === "harness-state");
    assert.equal(f.stats.summary, 1);
    assert.equal(f.capability.pending, undefined);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].details.updates[0].message, "Need a parent decision");
  } finally {
    await f.close();
  }
});
test("validated job guidance auto-compacts without a questionnaire", async () => {
  const f = await fixture();
  try {
    f.quiet.enqueue(f.ctx, {
      kind: "job",
      id: "job-" + "8".repeat(24),
      job_id: "job-" + "8".repeat(24),
      requires_guidance: true,
      message: "Job needs a decision",
    });
    await until(() => f.stats.physical === 1);
    await f.session.waitForIdle();
    const messages = f.manager
      .getBranch()
      .filter((e) => e.type === "custom_message" && e.customType === "harness-state");
    assert.equal(f.stats.summary, 1);
    assert.equal(f.capability.pending, undefined);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].details.updates[0].message, "Job needs a decision");
  } finally {
    await f.close();
  }
});
test(
  "routing-relevant selection change does not discard queued autonomous " + "completion",
  async () => {
    const f = await fixture();
    try {
      f.quiet.enqueue(f.ctx, { kind: "job", id: "rethink", completion: true });
      f.session.setThinkingLevel("low");
      await until(() => f.stats.physical === 1);
      await f.session.waitForIdle();
      assert.equal(f.capability.pending, undefined);
      assert.equal(
        f.manager
          .getBranch()
          .filter((e) => e.type === "custom_message" && e.customType === "harness-state").length,
        1,
      );
    } finally {
      await f.close();
    }
  },
);
test("failed autonomous compaction is not retried until something changes", async () => {
  let failing = true;
  const f = await fixture({
    summary: () => {
      if (failing) throw Error("Failed to authenticate");
      return response("probe");
    },
  });
  try {
    f.quiet.enqueue(f.ctx, { kind: "job", id: "expired-login", completion: true });
    await until(() => f.stats.summary === 1);
    // The completion timer polls every second. Three polls must not compact again.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(f.stats.summary, 1, "failed compaction was retried automatically");
    assert.equal(f.stats.physical, 0);
    failing = false;
    f.session.setThinkingLevel("low");
    await until(() => f.stats.physical === 1);
    await f.session.waitForIdle();
    assert.equal(f.stats.summary, 2);
    const wakes = f.manager
      .getBranch()
      .filter((e) => e.type === "custom_message" && e.customType === "harness-state");
    assert.equal(wakes.length, 1, "held completion was lost or duplicated");
  } finally {
    await f.close();
  }
});
test(
  "owning-parent worker decisions never open worker UI; missing parent stays " + "pending",
  async () => {
    const f = await fixture({ worker: true });
    try {
      const pending = f.capability.check();
      await until(() => f.capability.pending);
      assert.equal(f.capability.pending.state, "pending");
      f.capability.decide(f.capability.pending.id, "cancel");
      assert.equal(await pending, "cancel");
      let requested;
      globalThis.__piIdleContextParentV1 = {
        request: async (details) => {
          requested = details;
          return "ignore";
        },
      };
      assert.equal(await f.capability.check(), "continue");
      assert.equal(requested.model, "probe/model");
      assert.equal(f.stats.physical, 0);
    } finally {
      await f.close();
    }
  },
);
test("fixture shutdown clears an armed guidance timer before disposing its context", async () => {
  const f = await fixture();
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let guidanceTimer;
  let enqueueError;
  globalThis.setTimeout = (callback, delay, ...args) => {
    if (delay !== 1) return originalSetTimeout(callback, delay, ...args);
    guidanceTimer = {
      handle: {},
      callback: () => callback(...args),
      delay,
      cancelled: false,
      fired: false,
    };
    return guidanceTimer.handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle === guidanceTimer?.handle) {
      guidanceTimer.cancelled = true;
      return;
    }
    originalClearTimeout(handle);
  };
  try {
    f.quiet.enqueue(f.ctx, {
      kind: "notification",
      id: "shutdown-guidance",
      child_id: "subagent-child-" + "0".repeat(24),
      requires_guidance: true,
      message: "Remain queued until fixture shutdown",
    });
  } catch (error) {
    enqueueError = error;
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  let shutdownError;
  try {
    await f.close();
  } catch (error) {
    shutdownError = error;
  } finally {
    globalThis.clearTimeout = originalClearTimeout;
  }
  if (enqueueError) throw enqueueError;
  if (shutdownError) throw shutdownError;
  assert.ok(guidanceTimer, "enqueue must arm the quiet-state guidance timer");
  assert.equal(guidanceTimer.delay, 1);
  await advanceGuidanceTimer(guidanceTimer);
  assert.equal(guidanceTimer.cancelled, true, "session_shutdown must clear the timer");
  assert.equal(f.stats.shutdowns, 1);
  assert.equal(guidanceTimer.fired, false, "the callback must stay cancelled after advancing time");
});
test(
  "idle-decision control wake auto-compacts after an active user decision is " + "cancelled",
  async () => {
    const f = await fixture();
    try {
      // A control notification queues behind an existing user decision, then
      // proceeds autonomously once that user decision is cancelled.
      const root = f.capability.check();
      await until(() => f.capability.pending);
      f.quiet.enqueue(f.ctx, {
        kind: "notification",
        id: "idle-help",
        child_id: "subagent-child-" + "1".repeat(24),
        requires_guidance: true,
        admission_control: {
          kind: "idle-decision",
          request_id: "idle:" + "2".repeat(32),
          worker_epoch: "3".repeat(32),
        },
        message: "resolve child idle decision",
      });
      f.capability.decide(f.capability.pending.id, "cancel");
      assert.equal(await root, "cancel");
      await until(() => f.stats.physical >= 1);
      await f.session.waitForIdle();
      const sent = f.manager
        .getBranch()
        .find((e) => e.type === "custom_message" && e.customType === "harness-state");
      assert.deepEqual(
        sent.details.updates.map((u) => u.id),
        ["idle-help"],
      );
      assert.equal(f.capability.pending, undefined);
    } finally {
      await f.close();
    }
    assert.equal(
      f.stats.shutdowns,
      1,
      "fixture teardown must emit session_shutdown before dispose",
    );
  },
);
test(
  "resolved child idle-control requests stay suppressed even when old polling arrives after " +
    "resolution or reload",
  async () => {
    const f = await fixture();
    try {
      const child_id = "subagent-child-" + "4".repeat(24),
        request_id = "idle:" + "5".repeat(32),
        worker_epoch = "6".repeat(32);
      f.quiet.enqueue(f.ctx, {
        kind: "notification",
        id: "resolved-first",
        child_id,
        admission_control: { kind: "idle-decision-resolved", request_id, worker_epoch },
      });
      f.quiet.enqueue(f.ctx, {
        kind: "notification",
        id: "late-control",
        child_id,
        requires_guidance: true,
        admission_control: { kind: "idle-decision", request_id, worker_epoch },
      });
      await tick();
      assert.equal(f.stats.physical, 0);
      assert.equal(f.capability.pending, undefined);
      await f.session.reload();
      f.quiet.enqueue(f.ctx, {
        kind: "notification",
        id: "late-control",
        child_id,
        requires_guidance: true,
        admission_control: { kind: "idle-decision", request_id, worker_epoch },
      });
      await tick();
      assert.equal(f.stats.physical, 0);
    } finally {
      await f.close();
    }
  },
);
test("result read before autonomous wake admission suppresses the stale completion", async () => {
  const f = await fixture();
  try {
    f.quiet.enqueue(f.ctx, { kind: "job", id: "read-first", completion: true });
    f.quiet.consume(f.ctx, "job", "read-first");
    await tick();
    assert.equal(f.capability.pending, undefined);
    assert.equal(f.stats.physical, 0);
  } finally {
    await f.close();
  }
});
test("reload restores durable pending submission but never reuses approval", async () => {
  const f = await fixture();
  try {
    await f.session.prompt("survive reload", { source: "rpc" });
    await until(() => f.capability.pending);
    const previous = f.capability,
      oldId = previous.pending.id;
    await f.session.reload();
    await until(() => f.capability.pending).catch((error) => {
      throw new Error(
        `${error.message}: ${JSON.stringify({
          ready: f.capability?.ready,
          pending: f.capability?.pending,
          model: f.session.model,
          usage: f.ctx.getContextUsage(),
          records: f.manager.getBranch().filter((e) => e.type === "custom"),
        })}`,
      );
    });
    assert.notEqual(f.capability, previous);
    assert.notEqual(f.capability.pending.id, oldId);
    assert.equal(previous.decide(oldId, "ignore"), false);
    assert.equal(f.stats.physical, 0);
    f.capability.decide(f.capability.pending.id, "ignore");
    await until(() => f.stats.physical === 1);
    await f.session.waitForIdle();
    const records = f.manager
      .getBranch()
      .filter((e) => e.type === "custom" && e.customType === "idle-context-submission");
    assert.equal(records.at(-1).data.state, "released");
  } finally {
    await f.close();
  }
});
test("reload after autonomous completion delivery does not duplicate the wake", async () => {
  const f = await fixture();
  try {
    f.quiet.enqueue(f.ctx, { kind: "job", id: "reload-job", completion: true });
    await until(() => f.stats.physical === 1);
    await f.session.waitForIdle();
    await f.session.reload();
    await tick();
    assert.equal(f.stats.physical, 1);
  } finally {
    await f.close();
  }
});
test("busy completion stays queued and auto-compacts only after settlement", async () => {
  let release;
  const held = new Promise((resolve) => (release = resolve));
  const f = await fixture({
    physical: async (count) => {
      if (count === 1) await held;
      return { ...response(), timestamp: Date.now() - 120000 };
    },
  });
  try {
    const active = f.session.prompt("synthetic in-flight turn", { source: "extension" });
    await until(() => f.stats.physical === 1);
    f.quiet.enqueue(f.ctx, { kind: "job", id: "busy-job", completion: true });
    await tick();
    assert.equal(f.capability.pending, undefined);
    assert.equal(f.stats.physical, 1);
    release();
    await active;
    await until(() => f.stats.physical === 2);
    await f.session.waitForIdle();
    assert.equal(f.capability.pending, undefined);
  } finally {
    release();
    await f.close();
  }
});
test(
  "shutdown revokes a pending decision; no stale approval or fake dispatch " + "survives",
  async () => {
    const f = await fixture();
    try {
      const controller = new AbortController();
      const pending = admitHarnessWake(f.ctx, controller.signal);
      await until(() => f.capability.pending);
      const id = f.capability.pending.id;
      controller.abort();
      assert.equal(await pending, "cancel");
      assert.equal(f.capability.decide(id, "ignore"), false);
      assert.equal(f.stats.physical, 0);
    } finally {
      await f.close();
    }
  },
);
