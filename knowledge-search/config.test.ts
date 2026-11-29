import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  assertLocalFilesystem,
  DEFAULT_SETTINGS,
  ensureSafeIndexDirectory,
  loadConfig,
} from "./config.js";

describe("knowledge-search settings", () => {
  it("uses Nix-friendly defaults and keyword-only indexing", () => {
    const config = loadConfig({}, { HOME: "/home/test", XDG_STATE_HOME: "/state" });
    assert.deepEqual(config.dirs, []);
    assert.deepEqual(config.fileExtensions, [".md", ".txt"]);
    assert.deepEqual(config.excludeDirs, ["node_modules", ".git", ".obsidian", ".trash"]);
    assert.equal(config.dimensions, 1536);
    assert.equal(config.provider, null);
    assert.match(config.indexDir, /^\/state\/pi\/knowledge-search\/[a-f0-9]{24}$/);
    assert.equal(
      config.indexDir,
      loadConfig({}, { HOME: "/home/test", XDG_STATE_HOME: "/state" }).indexDir,
    );
    assert.equal(config.overview.inject, true);
    assert.equal(
      loadConfig({ directories: ["notes"] }, {}, "/work/project").dirs[0],
      "/work/project/notes",
    );
  });

  it("isolates index state by roots and embedding endpoint without including credentials", () => {
    const env = { XDG_STATE_HOME: "/state", OPENAI_API_KEY: "secret" };
    const base = loadConfig({ directories: ["/notes"] }, env).indexDir;
    assert.notEqual(base, loadConfig({ directories: ["/other"] }, env).indexDir);
    const first = loadConfig(
      {
        directories: ["/notes"],
        embedding: { type: "openai-compatible", baseUrl: "http://localhost:8000" },
      },
      env,
    );
    const same = loadConfig(
      {
        directories: ["/notes"],
        embedding: { type: "openai-compatible", baseUrl: "http://localhost:8000" },
      },
      env,
    );
    const other = loadConfig(
      {
        directories: ["/notes"],
        embedding: { type: "openai-compatible", baseUrl: "http://localhost:9000" },
      },
      env,
    );
    assert.equal(first.indexDir, same.indexDir);
    assert.notEqual(first.indexDir, other.indexDir);
    assert.ok(!first.indexDir.includes("secret"));
  });

  it("validates dimensions, extension and overview settings", () => {
    assert.throws(() => loadConfig({ dimensions: 0 }), /dimensions/);
    assert.throws(() => loadConfig({ extensions: ".md" }), /extensions/);
    assert.throws(
      () => loadConfig({ overview: { ...DEFAULT_SETTINGS.overview, maxDepth: 11 } }),
      /maxDepth/,
    );
  });

  it("resolves an optional OpenAI key by environment variable name only", () => {
    const config = loadConfig(
      {
        embedding: { type: "openai", apiKeyEnv: "SEARCH_KEY" },
      },
      { SEARCH_KEY: "secret" },
    );
    assert.equal(config.provider?.type, "openai");
    assert.equal(config.provider?.type === "openai" ? config.provider.apiKey : "", "secret");
    assert.equal(loadConfig({ embedding: { type: "openai" } }, {}).provider, null);
  });

  it("requires an explicit endpoint for compatible providers", () => {
    assert.throws(() => loadConfig({ embedding: { type: "openai-compatible" } }), /baseUrl/);
    const config = loadConfig({
      embedding: { type: "openai-compatible", baseUrl: "http://127.0.0.1:8000" },
    });
    assert.equal(config.provider?.type, "openai-compatible");
  });

  it("does not create a directory when callers have no sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "knowledge-search-empty-"));
    const target = join(root, "pi", "knowledge-search");
    try {
      const config = loadConfig({ directories: [] }, { XDG_STATE_HOME: root });
      assert.equal(config.dirs.length, 0);
      assert.equal(
        await import("node:fs/promises").then(({ access }) =>
          access(target).then(
            () => true,
            () => false,
          ),
        ),
        false,
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects NFS index storage based on the resolved filesystem type", () => {
    assert.throws(() => assertLocalFilesystem(0x6969, "/nfs/state", "linux"), /is on NFS/);
    assert.throws(() => assertLocalFilesystem(2, "/net/state", "darwin"), /is on NFS/);
    assert.doesNotThrow(() => assertLocalFilesystem(0xef53, "/local/state", "linux"));
  });

  it("creates a local index directory under the requested state home", async () => {
    const root = await mkdtemp(join(tmpdir(), "knowledge-search-state-"));
    const target = join(root, "pi", "knowledge-search");
    try {
      await ensureSafeIndexDirectory(target);
      await mkdir(target, { recursive: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
