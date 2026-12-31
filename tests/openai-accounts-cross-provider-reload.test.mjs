// A worker whose model is on another provider than its parent's routing profile must survive a
// reload, while a same-provider worker keeps following the parent's account (#1374, #413).
// Run with the Pi SDK aliases from nix/workflows-sdk-resolver.mjs, as the
// openai-accounts-runtime check does.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  AgentSessionRuntime,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import accountsExtension, {
  AccountStore,
  InMemoryAccountStorageBackend,
} from "../openai-accounts/accounts.ts";
import { createBuiltinProviderAdapters } from "../openai-accounts/oauth.ts";
import {
  prepareSessionRoutingRequest,
  readSessionRoutingProfile,
  routingProfilePath,
  SESSION_ROUTING_FILE_ENV,
  SESSION_ROUTING_OWNER_ENV,
  writeSessionRoutingProfile,
} from "../shared/session-routing.ts";

const CODEX = "openai-codex";
const BRIDGE = "fixture-bridge";
const CODEX_MODEL = "gpt-6-astra";
const BRIDGE_MODEL = "bridge-role";
const BASE_URL = "https://chatgpt.com/backend-api";
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost };

function codexToken(account) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    sub: "sdk-user",
    "https://api.openai.com/auth": { chatgpt_account_id: account },
  };
  return `${encode({ alg: "none" })}.${encode(claims)}.fixture`;
}

const ALPHA = codexToken("sdk-alpha");
const SDK_DEFAULT = codexToken("sdk-default");
const VIRTUAL_MODEL = "fixture-router";

async function harness(t) {
  const root = await mkdtemp(join(tmpdir(), "pae-cross-provider-reload-"));
  const saved = Object.fromEntries(
    [
      "PI_CODING_AGENT_DIR",
      "PI_SUPERVISED_SESSION_DIR",
      SESSION_ROUTING_FILE_ENV,
      SESSION_ROUTING_OWNER_ENV,
    ].map((key) => [key, process.env[key]]),
  );
  const oldFetch = globalThis.fetch;
  process.env.PI_CODING_AGENT_DIR = root;
  for (const key of Object.keys(saved).slice(1)) delete process.env[key];
  globalThis.fetch = async () => {
    throw new Error("Live HTTP is forbidden in this test");
  };
  const owners = [];
  t.after(async () => {
    for (const owner of owners.reverse()) await owner.dispose();
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const store = new AccountStore(new InMemoryAccountStorageBackend());
  await store.updateProvider(CODEX, (state) => ({
    ...state,
    active: "alpha",
    accounts: {
      alpha: {
        type: "oauth",
        access: ALPHA,
        refresh: "fixture-alpha-refresh",
        expires: Date.now() + 86_400_000,
        accountId: "sdk-alpha",
      },
    },
  }));
  const authPath = join(root, "auth.json");
  await writeFile(
    authPath,
    JSON.stringify({
      [CODEX]: {
        type: "oauth",
        access: SDK_DEFAULT,
        refresh: "fixture-refresh",
        expires: Date.now() + 86_400_000,
        accountId: "sdk-default",
      },
    }),
    { mode: 0o600 },
  );

  const calls = [];
  const fixtureProvider = (provider, api, model) => ({
    name: `Fixture ${provider}`,
    api,
    baseUrl: BASE_URL,
    apiKey: provider === BRIDGE ? "fixture-bridge-key" : undefined,
    models: [
      {
        id: model,
        name: `Fixture ${model}`,
        api,
        baseUrl: BASE_URL,
        input: ["text"],
        contextWindow: 32_000,
        maxTokens: 4096,
        cost,
      },
    ],
    streamSimple(requested, _context, options = {}) {
      const stream = createAssistantMessageEventStream();
      const base = { role: "assistant", api: requested.api, provider, model: requested.id };
      queueMicrotask(async () => {
        try {
          await options.onPayload?.({ model: requested.id }, requested);
          calls.push({ provider, model: requested.id, apiKey: options.apiKey });
          stream.end({
            ...base,
            content: [{ type: "text", text: "fixture answer" }],
            stopReason: "stop",
            timestamp: Date.now(),
            usage,
          });
        } catch (error) {
          stream.end({
            ...base,
            content: [],
            stopReason: "error",
            timestamp: Date.now(),
            usage,
            errorMessage: error instanceof Error ? error.message : "blocked",
          });
        }
      });
      return stream;
    },
  });
  const codexProvider = fixtureProvider(CODEX, "openai-codex-responses", CODEX_MODEL);
  const bridgeProvider = fixtureProvider(BRIDGE, "fixture-bridge-api", BRIDGE_MODEL);

  const launch = async (sessionDir, provider, modelId) => {
    await mkdir(sessionDir, { recursive: true });
    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath: null,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });
    const settings = SettingsManager.inMemory({
      defaultProvider: provider,
      defaultModel: modelId,
      compaction: { enabled: false },
      retry: { enabled: false },
    });
    // Like the CLI, the physical providers exist before session events are bound.
    runtime.registerProvider(CODEX, codexProvider);
    runtime.registerProvider(BRIDGE, bridgeProvider);
    const loader = new DefaultResourceLoader({
      cwd: sessionDir,
      agentDir: root,
      settingsManager: settings,
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi) => {
          pi.registerProvider(CODEX, codexProvider);
          pi.registerProvider(BRIDGE, bridgeProvider);
          pi.registerVirtualModel({
            provider: CODEX,
            id: VIRTUAL_MODEL,
            name: "Fixture router",
            route: (_request, ctx) => ({
              model: ctx.modelRegistry.find(CODEX, CODEX_MODEL),
              thinkingLevel: "off",
            }),
          });
          accountsExtension(pi, { store, providers: createBuiltinProviderAdapters() });
        },
      ],
    });
    await loader.reload();
    const { session } = await createAgentSession({
      cwd: sessionDir,
      agentDir: root,
      modelRuntime: runtime,
      settingsManager: settings,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(sessionDir),
      noTools: "builtin",
    });
    await session.setModel(runtime.getModel(provider, modelId));
    const owner = new AgentSessionRuntime(
      session,
      {
        cwd: sessionDir,
        agentDir: root,
        modelRuntime: runtime,
        settingsManager: settings,
        resourceLoader: loader,
        diagnostics: [],
      },
      async () => {
        throw new Error("Unexpected session replacement");
      },
    );
    owners.push(owner);
    const errors = [];
    await session.bindExtensions({ onError: (error) => errors.push(error) });
    return {
      session,
      runtime,
      errors,
      async select(nextProvider, nextModel) {
        await session.setModel(runtime.getModel(nextProvider, nextModel));
        assert.equal(session.model.provider, nextProvider);
      },
      async reload() {
        await session.reload();
      },
      async ask() {
        const before = calls.length;
        await session.prompt("Answer with the fixture.");
        return calls.slice(before);
      },
    };
  };

  const inheritFrom = (parent) => {
    const id = parent.session.sessionManager.getSessionId();
    process.env[SESSION_ROUTING_FILE_ENV] = routingProfilePath(root, id);
    process.env[SESSION_ROUTING_OWNER_ENV] = id;
  };
  const parentProfile = (parent) => {
    const id = parent.session.sessionManager.getSessionId();
    return readSessionRoutingProfile(routingProfilePath(root, id), id);
  };
  const parentProvider = (parent) => parentProfile(parent).providerId;
  const rewriteParentProfile = (parent, changes) => {
    const id = parent.session.sessionManager.getSessionId();
    const current = parentProfile(parent);
    writeSessionRoutingProfile(routingProfilePath(root, id), {
      ...current,
      ...changes,
      revision: current.revision + 1,
    });
  };
  return { root, store, launch, inheritFrom, parentProvider, rewriteParentProfile };
}

const errorText = (errors) => errors.map((error) => error?.error ?? error?.message ?? error);

test(
  "a worker that selects a model on another provider keeps it across reload",
  { timeout: 30_000 },
  async (t) => {
    const h = await harness(t);
    const parent = await h.launch(h.root, CODEX, CODEX_MODEL);
    assert.deepEqual(parent.errors, []);
    assert.equal(h.parentProvider(parent), CODEX);
    h.inheritFrom(parent);

    const worker = await h.launch(join(h.root, "worker"), CODEX, CODEX_MODEL);
    assert.deepEqual(errorText(worker.errors), [], "a same-provider worker launches");
    const inherited = await worker.ask();
    assert.deepEqual(
      inherited.map((call) => [call.provider, call.apiKey]),
      [[CODEX, ALPHA]],
      "a same-provider worker uses the parent's account",
    );

    await worker.select(BRIDGE, BRIDGE_MODEL);
    assert.deepEqual(
      (await worker.ask()).map((call) => call.provider),
      [BRIDGE],
      "the selected cross-provider model works before reload",
    );

    await worker.reload();
    assert.deepEqual(errorText(worker.errors), [], "reload keeps the worker alive");
    assert.equal(worker.session.model.provider, BRIDGE);
    assert.equal(worker.session.model.id, BRIDGE_MODEL);
    assert.deepEqual(
      (await worker.ask()).map((call) => [call.provider, call.model]),
      [[BRIDGE, BRIDGE_MODEL]],
      "after reload the worker still uses the model it was given",
    );
  },
);

test(
  "a worker survives reload after its parent moves to another provider",
  { timeout: 30_000 },
  async (t) => {
    const h = await harness(t);
    const parent = await h.launch(h.root, BRIDGE, BRIDGE_MODEL);
    assert.deepEqual(parent.errors, []);
    assert.equal(h.parentProvider(parent), BRIDGE);
    h.inheritFrom(parent);

    const worker = await h.launch(join(h.root, "worker"), BRIDGE, BRIDGE_MODEL);
    assert.deepEqual(errorText(worker.errors), [], "a same-provider worker launches");

    await parent.select(CODEX, CODEX_MODEL);
    assert.equal(h.parentProvider(parent), CODEX, "the parent's profile now names Codex");

    await worker.reload();
    assert.deepEqual(errorText(worker.errors), [], "reload keeps the worker alive");
    assert.equal(worker.session.model.provider, BRIDGE);
    assert.deepEqual(
      (await worker.ask()).map((call) => [call.provider, call.model]),
      [[BRIDGE, BRIDGE_MODEL]],
      "the worker keeps its own model and never moves to the parent's provider",
    );

    // A worker on the parent's new provider still follows the parent's account across reload.
    const codexWorker = await h.launch(join(h.root, "codex-worker"), CODEX, CODEX_MODEL);
    assert.deepEqual(errorText(codexWorker.errors), []);
    await codexWorker.reload();
    assert.deepEqual(errorText(codexWorker.errors), []);
    assert.deepEqual(
      (await codexWorker.ask()).map((call) => [call.provider, call.apiKey]),
      [[CODEX, ALPHA]],
      "a same-provider worker keeps the parent's account after reload",
    );
  },
);

test(
  "a running worker leaves the parent's account when the parent moves, as a reload does",
  { timeout: 30_000 },
  async (t) => {
    const h = await harness(t);
    const parent = await h.launch(h.root, CODEX, CODEX_MODEL);
    assert.deepEqual(parent.errors, []);
    assert.equal(h.parentProvider(parent), CODEX);
    // The worker's own login is the default one, so the two accounts are distinguishable.
    await h.store.updateProvider(CODEX, (state) => ({ ...state, active: null }));
    h.inheritFrom(parent);

    const worker = await h.launch(join(h.root, "worker"), CODEX, CODEX_MODEL);
    assert.deepEqual(errorText(worker.errors), []);
    const keys = async () => (await worker.ask()).map((call) => [call.provider, call.apiKey]);
    assert.deepEqual(await keys(), [[CODEX, ALPHA]], "the worker follows the parent's account");

    await parent.select(BRIDGE, BRIDGE_MODEL);
    assert.equal(h.parentProvider(parent), BRIDGE);
    const running = await keys();
    await worker.reload();
    assert.deepEqual(errorText(worker.errors), []);
    const reloaded = await keys();
    assert.deepEqual(reloaded, [[CODEX, SDK_DEFAULT]], "a reloaded worker uses its own login");
    assert.deepEqual(running, reloaded, "a running worker uses the same account as a reload");
  },
);

test(
  "an inherited worker without a usable role model fails closed",
  { timeout: 30_000 },
  async (t) => {
    const h = await harness(t);
    const parent = await h.launch(h.root, CODEX, CODEX_MODEL);
    assert.deepEqual(parent.errors, []);
    h.inheritFrom(parent);
    const worker = await h.launch(join(h.root, "worker"), CODEX, CODEX_MODEL);
    assert.deepEqual(errorText(worker.errors), []);
    const ctx = { sessionManager: worker.session.sessionManager };
    assert.equal((await prepareSessionRoutingRequest(ctx))?.providerId, CODEX);

    // A virtual model names no physical role, so the parent's account has nowhere to apply.
    await worker.select(CODEX, VIRTUAL_MODEL);
    await assert.rejects(prepareSessionRoutingRequest(ctx));
    await worker.select(CODEX, CODEX_MODEL);
    assert.equal((await prepareSessionRoutingRequest(ctx))?.providerId, CODEX);

    // A profile that names an account on a provider without named accounts is invalid, even
    // when the worker's own model is on another provider.
    h.rewriteParentProfile(parent, { providerId: BRIDGE, accountId: "alpha" });
    await assert.rejects(prepareSessionRoutingRequest(ctx));
    h.rewriteParentProfile(parent, { providerId: BRIDGE, accountId: null });
    assert.equal((await prepareSessionRoutingRequest(ctx))?.providerId, BRIDGE);
  },
);

test(
  "a parent's profile follows a switch to a provider without named accounts",
  { timeout: 30_000 },
  async (t) => {
    const h = await harness(t);
    const parent = await h.launch(h.root, CODEX, CODEX_MODEL);
    assert.deepEqual(parent.errors, []);
    assert.equal(h.parentProvider(parent), CODEX);
    await parent.select(BRIDGE, BRIDGE_MODEL);
    assert.equal(h.parentProvider(parent), BRIDGE, "the profile names the provider in use");
    await parent.reload();
    assert.deepEqual(errorText(parent.errors), []);
    assert.equal(h.parentProvider(parent), BRIDGE, "reload publishes the same provider");
  },
);
