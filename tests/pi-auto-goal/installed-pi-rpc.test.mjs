import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { runInNewContext } from "node:vm";
import { join } from "node:path";
import { InstalledPiRpc } from "./installed-pi-rpc.mjs";

function loadMockProvider(env) {
  const source = readFileSync(new URL("./mock-provider.mjs", import.meta.url), "utf8")
    .replace('import { appendFileSync, existsSync, readFileSync } from "node:fs";', "")
    .replace(
      "import { AssistantMessageEventStream, getCurrentSystemPrompt } from " +
        '"@earendil-works/pi-ai";',
      "",
    )
    .replace("export default function mockProvider", "function mockProvider")
    .replace("export { MODEL, PROVIDER };", "");
  class MockStream {
    events = [];
    push(event) {
      this.events.push(event);
    }
    end(message) {
      this.message = message;
    }
  }
  const context = {
    appendFileSync,
    existsSync,
    readFileSync,
    AssistantMessageEventStream: MockStream,
    getCurrentSystemPrompt: () => "",
    process: { env },
    queueMicrotask,
  };
  runInNewContext(`${source}\nglobalThis.mockProvider = mockProvider;`, context);
  return context.mockProvider;
}

async function mockResponse(root, env, script, messages = []) {
  const scriptPath = join(root, "controller.json");
  await writeFile(scriptPath, JSON.stringify(script));
  const provider = loadMockProvider({ ...env, PI_AUTO_GOAL_MOCK_SCRIPT: scriptPath });
  let definition;
  provider({
    registerProvider(_name, config) {
      definition = config;
    },
  });
  const stream = definition.streamSimple(
    { id: "fixture" },
    { systemPrompt: "You are the coordinator for your assigned goal.", messages },
    {},
  );
  await new Promise((resolve) => setImmediate(resolve));
  return stream.message;
}

test("runtime status uses the private Goal manifest, not the worker manifest", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-status-fixture-"));
  try {
    const workerBin = join(root, "record-argv");
    await writeFile(
      workerBin,
      `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.argv.slice(2)));\n`,
      { mode: 0o700 },
    );
    const rpc = Object.create(InstalledPiRpc.prototype);
    Object.assign(rpc, { root, workerBin, receiptStateRoot: join(root, "state") });
    const raw = join(root, "pi-auto-goal-manifest.json");
    rpc.findPiAutoGoalManifest = async () => ({
      manifestPath: join(root, "manifest.json"),
      manifest: { piAutoGoal: { manifestPath: raw } },
    });
    const status = await rpc.goalStatus("child");
    assert.deepEqual(status.status, ["--goal-status", raw]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mock provider routes root guest and nested workers by actual launch markers", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-provider-fixture-"));
  const script = {
    workerResponses: [{ text: "root-guest-response" }],
    nestedWorkerResponses: [{ text: "nested-worker-response" }],
  };
  try {
    const rootGuest = await mockResponse(
      root,
      {
        PI_AUTO_GOAL_WORKER: "1",
        PI_DEDICATED_GOAL_CHILD: "1",
        PI_SUBAGENT_ID: "root-child",
      },
      script,
    );
    assert.equal(rootGuest.content[0].text, "root-guest-response");

    const guestSubagent = await mockResponse(
      root,
      { PI_AUTO_GOAL_WORKER: "1", PI_SUBAGENT_ID: "nested-child" },
      script,
    );
    assert.equal(guestSubagent.content[0].text, "nested-worker-response");

    const nativeCoordinator = await mockResponse(
      root,
      { PI_DEDICATED_GOAL_CHILD: "1", PI_SUBAGENT_ID: "native-child" },
      script,
    );
    assert.equal(nativeCoordinator.content[0].text, "nested-worker-response");

    const defaultGuest = await mockResponse(
      root,
      { PI_AUTO_GOAL_WORKER: "1", PI_DEDICATED_GOAL_CHILD: "1", PI_SUBAGENT_ID: "root-child" },
      {},
    );
    assert.equal(defaultGuest.content[0].name, "bash");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mock provider continues the guest widening-denial fixture response", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-auto-provider-denial-"));
  try {
    const message = await mockResponse(
      root,
      { PI_AUTO_GOAL_WORKER: "1", PI_DEDICATED_GOAL_CHILD: "1", PI_SUBAGENT_ID: "root-child" },
      { workerResponses: [{ verifyDeniedScope: true }] },
      [
        {
          role: "toolResult",
          toolName: "goal_manage",
          isError: true,
          content: [{ type: "text", text: "owned by its authenticated parent" }],
        },
      ],
    );
    assert.equal(message.content[0].name, "bash");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
