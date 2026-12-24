import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classifyAgentSHStartup } from "../shared/agentsh-mode.js";
import { DEFAULT_SETTINGS, loadConfig } from "./config.js";
import { registerKnowledgeSearchExtension } from "./index.js";

type Tool = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{
    content: { type: string; text: string }[];
    details?: Record<string, unknown>;
  }>;
};

type FakePi = {
  handlers: Map<string, (...args: any[]) => Promise<unknown>>;
  tools: Map<string, Tool>;
  commands: Map<string, { handler: (...args: any[]) => Promise<void> }>;
  messages: unknown[];
};

function makePi(): FakePi {
  const fake: FakePi = {
    handlers: new Map(),
    tools: new Map(),
    commands: new Map(),
    messages: [],
  };
  const api = {
    on(event: string, handler: (...args: any[]) => Promise<unknown>) {
      fake.handlers.set(event, handler);
      return () => fake.handlers.delete(event);
    },
    registerTool(tool: Tool) {
      fake.tools.set(tool.name, tool);
    },
    registerCommand(name: string, command: { handler: (...args: any[]) => Promise<void> }) {
      fake.commands.set(name, command);
    },
    sendMessage(message: unknown) {
      fake.messages.push(message);
    },
  };
  return Object.assign(fake, { api });
}

function fakeContext(cwd: string, messages: unknown[] = []) {
  return {
    cwd,
    hasUI: false,
    sessionManager: {
      getEntries: () =>
        messages.map((message) => ({
          type: "custom_message",
          customType: (message as { customType?: string }).customType,
        })),
    },
    ui: { notify() {}, setStatus() {} },
  };
}

function settings(directories: string[]): Record<string, unknown> {
  return {
    ...DEFAULT_SETTINGS,
    directories,
    overview: { ...DEFAULT_SETTINGS.overview, inject: false },
  };
}

async function register(pi: FakePi, setting: Record<string, unknown>) {
  const api = (pi as FakePi & { api: unknown }).api as ExtensionAPI;
  registerKnowledgeSearchExtension(api, { readSettings: () => setting });
}

async function start(pi: FakePi, cwd: string): Promise<void> {
  await pi.handlers.get("session_start")?.({ reason: "startup" }, fakeContext(cwd));
}

describe("knowledge-search extension lifecycle", () => {
  it("indexes configured text, searches keywords and reads a note", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-tools-"));
    const vault = path.join(root, "vault");
    const state = path.join(root, "state");
    await fs.mkdir(vault);
    await fs.writeFile(
      path.join(vault, "retrieval.md"),
      "# Retrieval Notes\n\nKeyword indexing preserves exact search terms for local notes.\n",
    );
    await fs.writeFile(
      path.join(vault, "retired.md"),
      "# Retired Note\n\nThis note will be removed during explicit reindex.\n",
    );
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    const pi = makePi();
    try {
      await register(pi, settings([vault]));
      await start(pi, root);
      const search = await pi.tools.get("knowledge_search")!.execute("search", {
        query: "keyword indexing exact search",
      });
      assert.match(search.content[0].text, /retrieval\.md/);
      assert.match(search.content[0].text, /Keyword indexing preserves/);
      const read = await pi.tools.get("kb_read")!.execute("read", { name: "retrieval" });
      assert.match(read.content[0].text, /Retrieval Notes/);
      assert.equal(read.details?.resolvedPath, path.join(vault, "retrieval.md"));
      assert.deepEqual(pi.messages, []);
      let messageCount = pi.messages.length;
      await pi.commands.get("knowledge-overview")!.handler("", fakeContext(root, pi.messages));
      assert.equal(pi.messages.length, messageCount + 1);
      messageCount = pi.messages.length;
      await pi.commands.get("knowledge-overview")!.handler("", fakeContext(root, pi.messages));
      assert.equal(pi.messages.length, messageCount + 1);
      await fs.writeFile(
        path.join(vault, "retrieval.md"),
        "# Refreshed Retrieval\n\nUpdated exact terms are searchable after refresh.\n",
      );
      await fs.writeFile(
        path.join(vault, "added.txt"),
        "New durable retrieval guide for local text files.\n",
      );
      await fs.rm(path.join(vault, "retired.md"));
      await pi.commands.get("knowledge-reindex")!.handler("", fakeContext(root));
      const refreshed = await pi.tools.get("knowledge_search")!.execute("search", {
        query: "updated exact terms",
      });
      assert.match(refreshed.content[0].text, /Refreshed Retrieval/);
      const retired = await pi.tools.get("kb_read")!.execute("read", { name: "retired" });
      assert.equal(retired.details?.resolvedPath, undefined);
      const added = await pi.tools.get("kb_read")!.execute("read", { name: "added.txt" });
      assert.equal(added.details?.resolvedPath, path.join(vault, "added.txt"));
      const oldText = await pi.tools.get("knowledge_search")!.execute("old", {
        query: "preserves",
      });
      assert.equal(oldText.details?.resultCount ?? 0, 0);
      const indexDir = loadConfig(settings([vault]), { XDG_STATE_HOME: state }, root).indexDir;
      assert.ok(await fs.stat(path.join(indexDir, "kb-fts.db")));
    } finally {
      await pi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not create index state or scan when directories are empty", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-empty-"));
    const state = path.join(root, "state");
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    const pi = makePi();
    try {
      await register(pi, settings([]));
      await start(pi, root);
      const result = await pi.tools
        .get("knowledge_search")!
        .execute("search", { query: "anything" });
      assert.deepEqual(result.details, {});
      await assert.rejects(fs.stat(path.join(state, "pi", "knowledge-search")), { code: "ENOENT" });
    } finally {
      await pi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed without creating native indexes in full AgentSH mode", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-agentsh-"));
    const vault = path.join(root, "vault");
    const state = path.join(root, "state");
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    await fs.mkdir(vault);
    const pi = makePi();
    try {
      registerKnowledgeSearchExtension((pi as FakePi & { api: unknown }).api as ExtensionAPI, {
        readSettings: () => settings([vault]),
        startup: classifyAgentSHStartup({ PI_SUPERVISED: "1" }),
      });
      await start(pi, root);
      const result = await pi.tools.get("knowledge_search")!.execute("search", {
        query: "must not read source files",
      });
      assert.deepEqual(result.details, {});
      await assert.rejects(fs.stat(path.join(state, "pi", "knowledge-search")), { code: "ENOENT" });
    } finally {
      await pi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("tells the user once why indexing is off in full AgentSH mode", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-notice-"));
    const vault = path.join(root, "vault");
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = path.join(root, "state");
    await fs.mkdir(vault);
    const notices: { message: string; level: string }[] = [];
    const ctx = {
      ...fakeContext(root),
      hasUI: true,
      ui: {
        notify: (message: string, level: string) => notices.push({ message, level }),
        setStatus() {},
      },
    };
    const pi = makePi();
    try {
      registerKnowledgeSearchExtension((pi as FakePi & { api: unknown }).api as ExtensionAPI, {
        readSettings: () => settings([vault]),
        startup: classifyAgentSHStartup({ PI_SUPERVISED: "1" }),
      });
      await pi.handlers.get("session_start")?.({ reason: "startup" }, ctx);
      assert.equal(notices.length, 1);
      assert.equal(notices[0]?.level, "warning");
    } finally {
      await pi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent initialization and synchronization", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-race-"));
    const vault = path.join(root, "vault");
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = path.join(root, "state");
    await fs.mkdir(vault);
    await fs.writeFile(
      path.join(vault, "one.txt"),
      "Concurrent keyword search is safe and serialized.",
    );
    const pi = makePi();
    try {
      await register(pi, settings([vault]));
      await start(pi, root);
      const tool = pi.tools.get("knowledge_search")!;
      const results = await Promise.all([
        tool.execute("first", { query: "concurrent keyword" }),
        tool.execute("second", { query: "concurrent search" }),
      ]);
      assert.ok(results.every((result) => /one\.txt/.test(result.content[0].text)));
    } finally {
      await pi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("does not emit a stale startup overview after shutdown", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "knowledge-search-shutdown-"));
    const vault = path.join(root, "vault");
    const state = path.join(root, "state");
    const priorState = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = state;
    await fs.mkdir(vault);
    await fs.writeFile(
      path.join(vault, "existing.md"),
      "Existing note content is indexed before reload.\n",
    );
    const firstPi = makePi();
    const overviewPi = makePi();
    try {
      await register(firstPi, settings([vault]));
      await start(firstPi, root);
      await firstPi.tools.get("knowledge_search")!.execute("search", {
        query: "existing indexed note",
      });
      await firstPi.handlers.get("session_shutdown")?.({}, fakeContext(root));

      const indexDir = loadConfig(settings([vault]), { XDG_STATE_HOME: state }, root).indexDir;
      assert.ok(await fs.stat(path.join(indexDir, "index.json")));
      const configured = {
        ...DEFAULT_SETTINGS,
        directories: [vault],
        overview: { ...DEFAULT_SETTINGS.overview, inject: true },
      };
      await register(overviewPi, configured);
      await start(overviewPi, root);
      await overviewPi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      assert.deepEqual(overviewPi.messages, []);
    } finally {
      await firstPi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      await overviewPi.handlers.get("session_shutdown")?.({}, fakeContext(root));
      if (priorState === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = priorState;
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
