import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEmbedder } from "./embedder.js";

describe("OpenAI-compatible embedding requests", () => {
  it("targets one /v1/embeddings path and sends the configured request", async () => {
    const originalFetch = globalThis.fetch;
    const seen: { url: string; init?: RequestInit }[] = [];
    globalThis.fetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
      seen.push({ url: String(input), init });
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.25, 0.75] }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const embedder = createEmbedder(
        {
          type: "openai-compatible",
          baseUrl: "http://127.0.0.1:8080/v1/",
          apiKey: "test-key",
          model: "local-embedder",
        },
        2,
      );
      assert.deepEqual(await embedder.embedBatch(["local test input"]), [[0.25, 0.75]]);
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, "http://127.0.0.1:8080/v1/embeddings");
      assert.equal(seen[0].init?.method, "POST");
      assert.equal(new Headers(seen[0].init?.headers).get("authorization"), "Bearer test-key");
      assert.deepEqual(JSON.parse(String(seen[0].init?.body)), {
        input: ["local test input"],
        model: "local-embedder",
        dimensions: 2,
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("accepts a server root and preserves keyword-only failure fallback", async () => {
    const originalFetch = globalThis.fetch;
    const originalError = console.error;
    const seen: string[] = [];
    globalThis.fetch = (async (input: URL | RequestInfo) => {
      seen.push(String(input));
      return new Response("provider unavailable", { status: 503 });
    }) as typeof fetch;
    console.error = () => {};
    try {
      const embedder = createEmbedder(
        {
          type: "openai-compatible",
          baseUrl: "http://127.0.0.1:8080/",
          model: "local-embedder",
        },
        8,
      );
      assert.deepEqual(await embedder.embedBatch(["one", "two"]), [null, null]);
      assert.deepEqual(seen, ["http://127.0.0.1:8080/v1/embeddings"]);
    } finally {
      globalThis.fetch = originalFetch;
      console.error = originalError;
    }
  });
});
