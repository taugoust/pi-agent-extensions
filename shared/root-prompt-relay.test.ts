import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { test } from "node:test";

import {
  ROOT_PROMPT_SOCKET_ENV,
  ROOT_PROMPT_TOKEN_ENV,
  askRootPrompt,
  rootPromptEnvironment,
  startRootPromptRelay,
  stopRootPromptRelay,
  handoffRootPromptRelay,
} from "./root-prompt-relay.ts";

const prompt = { title: "Run rm -rf build?", options: ["Yes", "No"], from: "Build worker" };

function freshRelay(name: string): Promise<typeof import("./root-prompt-relay.ts")> {
  return import(`${import.meta.url.replace(/\.test\.(ts|js)$/, ".$1")}?${name}`);
}
function withRelay(presenter: Parameters<typeof startRootPromptRelay>[1]) {
  delete process.env.PI_SUBAGENT_ID;
  const owner = {};
  startRootPromptRelay(owner, presenter);
  return { owner, stop: () => stopRootPromptRelay(owner) };
}

test("reload transfers the live relay without replaying a waiting question", async () => {
  const replacement = await freshRelay("replacement");
  const shown = Promise.withResolvers<void>();
  const choice = Promise.withResolvers<string>();
  let originalQuestions = 0,
    replacementQuestions = 0;
  const { owner, stop } = withRelay(async () => {
    originalQuestions++;
    shown.resolve();
    return await choice.promise;
  });
  try {
    const waiting = askRootPrompt(owner, prompt);
    await shown.promise;
    handoffRootPromptRelay(owner);
    await replacement.rebindRootPromptRelay(owner, async () => {
      replacementQuestions++;
      return "No";
    });
    stop();
    choice.resolve("Yes");
    assert.deepEqual(await waiting, { kind: "answered", choice: "Yes" });
    assert.deepEqual(await replacement.askRootPrompt(owner, prompt), {
      kind: "answered",
      choice: "No",
    });
    assert.deepEqual([originalQuestions, replacementQuestions], [1, 1]);
  } finally {
    stop();
    replacement.stopRootPromptRelay(owner);
  }
});

test("SDK owners keep separate relay environments through reload and quit", async () => {
  const replacement = await freshRelay("owners");
  const a = withRelay(async () => "Yes");
  const b = withRelay(async () => "No");
  const environmentA = rootPromptEnvironment(a.owner);
  const environmentB = rootPromptEnvironment(b.owner);
  try {
    assert.notEqual(environmentA[ROOT_PROMPT_SOCKET_ENV], environmentB[ROOT_PROMPT_SOCKET_ENV]);
    assert.deepEqual(rootPromptEnvironment({}), {});
    assert.deepEqual(await askRootPrompt(a.owner, prompt), { kind: "answered", choice: "Yes" });
    assert.deepEqual(await askRootPrompt(b.owner, prompt), { kind: "answered", choice: "No" });
    handoffRootPromptRelay(a.owner);
    await replacement.rebindRootPromptRelay(a.owner, async () => "Yes");
    a.stop();
    assert.deepEqual(replacement.rootPromptEnvironment(a.owner), environmentA);
    assert.deepEqual(rootPromptEnvironment(b.owner), environmentB);
    assert.deepEqual(await replacement.askRootPrompt(a.owner, prompt), {
      kind: "answered",
      choice: "Yes",
    });
    replacement.stopRootPromptRelay(a.owner);
    assert.deepEqual(await askRootPrompt(b.owner, prompt), { kind: "answered", choice: "No" });
    assert.deepEqual(await replacement.askRootPrompt(a.owner, prompt), { kind: "unavailable" });
  } finally {
    a.stop();
    b.stop();
    replacement.stopRootPromptRelay(a.owner);
  }
});

test("child relay capability stays bound to its SDK owner across reload", async (t) => {
  const parent = withRelay(async () => "Yes");
  const other = withRelay(async () => "No");
  const environment = rootPromptEnvironment(parent.owner);
  t.after(() => {
    parent.stop();
    other.stop();
    delete process.env.PI_SUBAGENT_ID;
    delete process.env[ROOT_PROMPT_SOCKET_ENV];
    delete process.env[ROOT_PROMPT_TOKEN_ENV];
  });
  Object.assign(process.env, environment);
  process.env.PI_SUBAGENT_ID = "child";
  const child = await freshRelay("child");
  const owner = {};
  const noChildUi = async () => assert.fail("A child must not own the user interface");
  Object.assign(process.env, rootPromptEnvironment(other.owner));
  child.startRootPromptRelay(owner, noChildUi);
  t.after(() => child.stopRootPromptRelay(owner));
  assert.deepEqual(child.rootPromptEnvironment(owner), environment);
  assert.deepEqual(child.rootPromptEnvironment({}), {});
  child.handoffRootPromptRelay(owner);
  const replacement = await freshRelay("child-reload");
  await replacement.rebindRootPromptRelay(owner, noChildUi);
  t.after(() => replacement.stopRootPromptRelay(owner));
  child.stopRootPromptRelay(owner);
  assert.deepEqual(replacement.rootPromptEnvironment(owner), environment);
  assert.deepEqual(await replacement.askRootPrompt(owner, prompt), {
    kind: "answered",
    choice: "Yes",
  });
  replacement.stopRootPromptRelay(owner);
  assert.deepEqual(await askRootPrompt(parent.owner, prompt), { kind: "answered", choice: "Yes" });
});

test("a subagent's prompt reaches the main session and gets the user's answer", async () => {
  const seen: unknown[] = [];
  const { owner, stop } = withRelay(async (shown) => {
    seen.push(shown);
    return "Yes";
  });
  try {
    assert.deepEqual(await askRootPrompt(owner, prompt), { kind: "answered", choice: "Yes" });
    assert.deepEqual(seen, [prompt]);
  } finally {
    stop();
  }
});

test("an answer that isn't one of the options counts as declined", async () => {
  const { owner, stop } = withRelay(async () => "Maybe");
  try {
    assert.deepEqual(await askRootPrompt(owner, prompt), { kind: "declined" });
  } finally {
    stop();
  }
});

test("a wrong token gets no prompt shown", async () => {
  let shown = false;
  const { owner, stop } = withRelay(async () => {
    shown = true;
    return "Yes";
  });
  try {
    const environment = rootPromptEnvironment(owner);
    const socket = createConnection(environment[ROOT_PROMPT_SOCKET_ENV]);
    socket.end(`${JSON.stringify({ token: "0".repeat(64), prompt })}\n`);
    await once(socket, "close");
    assert.equal(shown, false);
  } finally {
    stop();
  }
});

test("without a relay the prompt is unavailable", async () => {
  assert.deepEqual(rootPromptEnvironment({}), {});
  assert.deepEqual(await askRootPrompt({}, prompt), { kind: "unavailable" });
});
