import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import test from "node:test";

const workerFile =
  process.env.PI_SESSION_SEARCH_WORKER_FILE ??
  fileURLToPath(new URL("./index-worker.js", import.meta.url));

async function makeSessionFile(directory, id, content) {
  await mkdir(directory, { recursive: true });
  const file = join(directory, `${id}.jsonl`);
  const entries = [
    {
      type: "session",
      version: 3,
      id,
      timestamp: "2026-01-02T03:04:05.000Z",
      cwd: "/isolated/project",
    },
    {
      type: "message",
      id: `${id}-user`,
      parentId: null,
      timestamp: "2026-01-02T03:04:06.000Z",
      message: { role: "user", content },
    },
  ];
  await writeFile(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

function startWorker(indexDir, sessionDir, embedding) {
  const child = spawn("node", [workerFile], { stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: child.stdout });
  let nextId = 0;
  const waiting = new Map();
  lines.on("line", (line) => {
    const reply = JSON.parse(line);
    if (reply.type === "progress") return;
    const resolve = waiting.get(reply.id);
    if (!resolve) return;
    waiting.delete(reply.id);
    if (reply.type === "result") resolve(null, reply.value);
    else resolve(new Error(reply.message));
  });
  child.on("exit", (code) => {
    for (const resolve of waiting.values()) resolve(new Error(`Worker exited: ${code}`));
    waiting.clear();
  });
  return {
    child,
    request(op, args = []) {
      const id = ++nextId;
      const result = new Promise((resolve, reject) => {
        waiting.set(id, (error, value) => (error ? reject(error) : resolve(value)));
      });
      child.stdin.write(
        `${JSON.stringify({
          id,
          op,
          args,
          options: { indexDir, sessionDir, archiveDirs: [], embedding },
        })}\n`,
      );
      return result;
    },
    async stop() {
      try {
        await this.request("close");
      } finally {
        child.kill("SIGTERM");
        lines.close();
        await new Promise((resolve) => child.once("exit", resolve));
      }
    },
  };
}

test("packaged worker loads, indexes, searches, lists, and closes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-worker-"));
  const sessions = join(root, "sessions");
  const indexDir = join(root, "state");
  await makeSessionFile(sessions, "fixture-session", "Debug compiler timeout");
  const worker = startWorker(indexDir, sessions);
  try {
    assert.equal(await worker.request("load"), 0);
    assert.deepEqual(await worker.request("sync"), { added: 1, updated: 0, removed: 0 });
    const hits = await worker.request("search", ["compiler timeout", 10]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, "fixture-session");
    assert.equal((await worker.request("list", [{ limit: 10 }])).length, 1);
    assert.equal((await worker.request("get", ["fixture-session"])).id, "fixture-session");
    assert.equal(await worker.request("size"), 1);
    assert.equal((await stat(indexDir)).mode & 0o777, 0o700);
    assert.equal((await stat(join(indexDir, "sessions-fts.db"))).mode & 0o777, 0o600);
  } finally {
    await worker.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test("concurrent workers serialize FTS writes and deduplicate session ids", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-race-"));
  const sessions = join(root, "sessions");
  const indexDir = join(root, "state");
  await makeSessionFile(sessions, "shared-session", "parallel database migration");
  const first = startWorker(indexDir, sessions);
  const second = startWorker(indexDir, sessions);
  try {
    await Promise.all([first.request("load"), second.request("load")]);
    await Promise.all([first.request("sync"), second.request("sync")]);
    assert.equal(await first.request("size"), 1);
    assert.equal((await first.request("search", ["database migration", 10])).length, 1);
  } finally {
    await Promise.all([first.stop(), second.stop()]);
    await rm(root, { recursive: true, force: true });
  }
});

test("semantic embeddings can return non-keyword matches", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-embeddings-"));
  const sessions = join(root, "sessions");
  const indexDir = join(root, "state");
  await makeSessionFile(sessions, "semantic-session", "blueprint migration");
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body).input;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: input.map((_, index) => ({ index, embedding: [1, 0] })),
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const previousKey = process.env.PI_SESSION_SEARCH_TEST_KEY;
  process.env.PI_SESSION_SEARCH_TEST_KEY = "fixture-key";
  const worker = startWorker(indexDir, sessions, {
    type: "openai-compatible",
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKeyEnv: "PI_SESSION_SEARCH_TEST_KEY",
    model: "fixture-model",
  });
  try {
    await worker.request("load");
    await worker.request("sync");
    const hits = await worker.request("search", ["galaxy engine", 5]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, "semantic-session");
  } finally {
    await worker.stop();
    server.close();
    if (previousKey === undefined) delete process.env.PI_SESSION_SEARCH_TEST_KEY;
    else process.env.PI_SESSION_SEARCH_TEST_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  }
});

test("query-time embedding failures preserve keyword results", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-query-fallback-"));
  const sessions = join(root, "sessions");
  const indexDir = join(root, "state");
  await makeSessionFile(sessions, "keyword-session", "compiler diagnostics");
  let requests = 0;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests++;
    response.writeHead(requests === 1 ? 200 : 503, { "Content-Type": "application/json" });
    response.end(
      JSON.stringify({
        data: JSON.parse(body).input.map((_, index) => ({ index, embedding: [1, 0] })),
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const previousKey = process.env.PI_SESSION_SEARCH_TEST_KEY;
  process.env.PI_SESSION_SEARCH_TEST_KEY = "fixture-key";
  const worker = startWorker(indexDir, sessions, {
    type: "openai-compatible",
    baseUrl: `http://127.0.0.1:${address.port}`,
    apiKeyEnv: "PI_SESSION_SEARCH_TEST_KEY",
    model: "query-failure-fixture",
  });
  try {
    await worker.request("load");
    await worker.request("sync");
    const hits = await worker.request("search", ["compiler", 5]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, "keyword-session");
  } finally {
    await worker.stop();
    server.close();
    if (previousKey === undefined) delete process.env.PI_SESSION_SEARCH_TEST_KEY;
    else process.env.PI_SESSION_SEARCH_TEST_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  }
});

test("unavailable embeddings during indexing fall back to keyword search", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-embedding-fallback-"));
  const sessions = join(root, "sessions");
  const indexDir = join(root, "state");
  await makeSessionFile(sessions, "keyword-session", "compiler diagnostics");
  const previousKey = process.env.PI_SESSION_SEARCH_TEST_KEY;
  process.env.PI_SESSION_SEARCH_TEST_KEY = "fixture-key";
  const worker = startWorker(indexDir, sessions, {
    type: "openai-compatible",
    baseUrl: "http://127.0.0.1:1",
    apiKeyEnv: "PI_SESSION_SEARCH_TEST_KEY",
    model: "unavailable-fixture",
  });
  try {
    await worker.request("load");
    await worker.request("sync");
    const hits = await worker.request("search", ["compiler", 5]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].session.id, "keyword-session");
  } finally {
    await worker.stop();
    if (previousKey === undefined) delete process.env.PI_SESSION_SEARCH_TEST_KEY;
    else process.env.PI_SESSION_SEARCH_TEST_KEY = previousKey;
    await rm(root, { recursive: true, force: true });
  }
});
