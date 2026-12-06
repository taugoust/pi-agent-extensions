import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import idleContext from "../idle-context-warning/index.ts";
import workerExtension from "./tui-worker-extension.ts";
import { TuiWorkerStore } from "./tui-worker-store.ts";
import { awaitTuiWorkerPromptDispatch, callTuiWorker } from "./tui-worker-client.ts";
import type { TuiWorkerManifest } from "../shared/tui-worker-protocol.ts";

async function fixture(options: { admission?: boolean; percent?: number } = {}) {
  const root = await mkdtemp(join(tmpdir(), "worker-cold-resume-"));
  const store = new TuiWorkerStore(root);
  const manifest: TuiWorkerManifest = {
    protocol: 1,
    ownerSessionId: "parent",
    taskId: "task",
    runtimeId: "runtime",
    groupId: `subagent-job-${"a".repeat(24)}`,
    childId: `subagent-child-${"b".repeat(24)}`,
    attempt: 2,
    workerEpoch: "c".repeat(32),
    controlToken: "d".repeat(64),
    controlSocket: join(root, "control.sock"),
    sessionFile: join(root, "session.jsonl"),
    launchMode: "none",
    presentation: "background",
    placement: {
      socketPath: "/tmp/tmux",
      serverEpoch: "1:2",
      sessionId: "$1",
      windowId: "@1",
      paneId: "%1",
      ownershipNonce: "e".repeat(64),
    },
  };
  store.writeManifest(manifest);
  const previous = {
    manifest: process.env.PI_TUI_WORKER_MANIFEST,
    child: process.env.PI_SUBAGENT_ID,
    canonicalNames: process.env.PI_SUBAGENT_CANONICAL_NAMES,
    name: process.env.PI_SUBAGENT_NAME,
  };
  process.env.PI_TUI_WORKER_MANIFEST = store.path("manifest.json");
  process.env.PI_SUBAGENT_ID = manifest.childId;
  delete process.env.PI_SUBAGENT_CANONICAL_NAMES;
  delete process.env.PI_SUBAGENT_NAME;
  const handlers = new Map<string, Function[]>();
  let branch: any[] = [
    {
      id: "old-response",
      parentId: null,
      type: "message",
      message: {
        role: "assistant",
        model: "model",
        timestamp: Date.now() - 120 * 60_000,
        stopReason: "stop",
      },
    },
  ];
  let sends = 0;
  let compactions = 0;
  const ctx = {
    mode: "tui",
    hasUI: false,
    cwd: root,
    model: { provider: "provider", id: "model" },
    isIdle: () => true,
    hasPendingMessages: () => false,
    abort() {},
    shutdown() {},
    getContextUsage: () => ({
      tokens: 70_000,
      contextWindow: 100_000,
      percent: options.percent ?? 70,
    }),
    sessionManager: {
      getSessionFile: () => manifest.sessionFile,
      getSessionId: () => "cold-worker-session",
      getBranch: () => branch,
      getLeafId: () => branch.at(-1)?.id,
    },
    compact({ onComplete }: any) {
      compactions++;
      const entry = {
        id: `compact-${compactions}`,
        parentId: branch.at(-1)?.id,
        type: "compaction",
        summary: "Retained work",
        firstKeptEntryId: "old-response",
        tokensBefore: 70_000,
      };
      branch.push(entry);
      onComplete(entry);
    },
  };
  const pi = {
    events: { on() {}, emit() {} },
    on(name: string, handler: Function) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool() {},
    registerCommand() {},
    appendEntry(customType: string, data: unknown) {
      branch.push({
        id: `metadata-${branch.length}`,
        parentId: branch.at(-1)?.id,
        type: "custom",
        customType,
        data,
      });
    },
    sendMessage() {
      sends++;
    },
  };
  const emit = async (name: string, event = {}) => {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  };
  if (options.admission !== false) {
    idleContext(pi as any, {
      readSettings: () => ({ idleMinutes: 30, contextPercent: 20 }),
    });
  }
  await workerExtension(pi as any);
  await emit("session_start");
  const status = async () => (await callTuiWorker(manifest, { operation: "status" })).data;
  const prompt = (id: string, user = false, enqueueAck = false) =>
    callTuiWorker(
      manifest,
      user
        ? { operation: "user_prompt", message: "Continue retained work" }
        : { operation: "prompt", message: "Continue retained work", mode: "steer" },
      { requestId: id, enqueueAck },
    );
  return {
    manifest,
    store,
    emit,
    prompt,
    status,
    get sends() {
      return sends;
    },
    get compactions() {
      return compactions;
    },
    async decide(choice: "ignore" | "compact" | "cancel") {
      // The control socket is an actual separate request. It must not queue behind admission.
      let pending: any;
      const deadline = Date.now() + 2000;
      do {
        pending = (await status()).idleDecision;
        if (pending) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      } while (Date.now() < deadline);
      assert.ok(pending);
      assert.equal(pending.contextPercent, 70);
      assert.ok(pending.idleMinutes >= 120);
      assert.equal(sends, 0);
      return await callTuiWorker(manifest, {
        operation: "idle_decision",
        decisionRequestId: pending.requestId,
        choice,
      });
    },
    async close() {
      await emit("session_shutdown", { reason: "quit" });
      if (previous.manifest === undefined) delete process.env.PI_TUI_WORKER_MANIFEST;
      else process.env.PI_TUI_WORKER_MANIFEST = previous.manifest;
      if (previous.child === undefined) delete process.env.PI_SUBAGENT_ID;
      else process.env.PI_SUBAGENT_ID = previous.child;
      if (previous.canonicalNames === undefined) delete process.env.PI_SUBAGENT_CANONICAL_NAMES;
      else process.env.PI_SUBAGENT_CANONICAL_NAMES = previous.canonicalNames;
      if (previous.name === undefined) delete process.env.PI_SUBAGENT_NAME;
      else process.env.PI_SUBAGENT_NAME = previous.name;
      await rm(root, { recursive: true, force: true });
    },
  };
}

for (const choice of ["ignore", "compact", "cancel"] as const) {
  test(`cold resumed worker asks before dispatch and applies ${choice}`, async () => {
    const f = await fixture();
    try {
      const requestId = `resume-${choice}`;
      const queued = await f.prompt(requestId, false, true);
      assert.equal(queued.receipt, "queued");
      assert.equal((await f.decide(choice)).ok, true);
      const receipt = await awaitTuiWorkerPromptDispatch(f.manifest, queued);
      assert.equal(receipt.ok, choice !== "cancel");
      assert.equal(f.sends, choice === "cancel" ? 0 : 1);
      assert.equal(f.compactions, choice === "compact" ? 1 : 0);
      assert.deepEqual(await f.prompt(requestId, false, true), receipt);
      if (choice === "cancel") {
        assert.equal(receipt.receipt, "failed");
        assert.deepEqual(f.store.readState().receipts[`model:${requestId}`].response, receipt);
        assert.equal((await f.status()).active, false);
      }
    } finally {
      await f.close();
    }
  });
}

const explicitCompactionTest =
  "explicit resume compaction skips the idle question even above its context threshold";
test(explicitCompactionTest, async () => {
  const f = await fixture();
  try {
    assert.equal((await callTuiWorker(f.manifest, { operation: "compact" })).ok, true);
    assert.equal((await f.prompt("already-compacted")).ok, true);
    assert.equal(f.sends, 1);
    assert.equal(f.compactions, 1);
    assert.equal((await f.status()).idleDecision, undefined);
  } finally {
    await f.close();
  }
});

for (const options of [{ admission: false }, { percent: 19 }]) {
  test(`cold worker runs without a decision when ${JSON.stringify(options)}`, async () => {
    const f = await fixture(options);
    try {
      assert.equal((await f.prompt("no-admission-needed")).ok, true);
      assert.equal(f.sends, 1);
      assert.equal((await f.status()).idleDecision, undefined);
    } finally {
      await f.close();
    }
  });
}

test("explicit compaction does not exempt a later turn from idle admission", async () => {
  const f = await fixture();
  try {
    assert.equal((await callTuiWorker(f.manifest, { operation: "compact" })).ok, true);
    await f.emit("agent_start");
    await f.emit("agent_settled");
    const prompt = f.prompt("later-cold-turn");
    assert.equal((await f.decide("cancel")).ok, true);
    assert.equal((await prompt).ok, false);
    assert.equal(f.sends, 0);
  } finally {
    await f.close();
  }
});

test("direct user prompts to a cold worker also wait for the parent", async () => {
  const f = await fixture();
  try {
    const prompt = f.prompt("user-cold", true);
    assert.equal((await f.decide("ignore")).ok, true);
    assert.equal((await prompt).ok, true);
    assert.equal(f.sends, 1);
  } finally {
    await f.close();
  }
});
