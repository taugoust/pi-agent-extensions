import assert from "node:assert/strict";
import { test } from "node:test";

import {
  ROOT_PROMPT_SOCKET_ENV,
  ROOT_PROMPT_TOKEN_ENV,
  askRootPrompt,
  startRootPromptRelay,
  stopRootPromptRelay,
  handoffRootPromptRelay,
} from "./root-prompt-relay.ts";

const prompt = { title: "Run rm -rf build?", options: ["Yes", "No"], from: "Build worker" };

test("reload transfers the live relay without replaying a waiting question", async () => {
  const replacement: typeof import("./root-prompt-relay.ts") = await import(
    `${import.meta.url.replace(/\.test\.(ts|js)$/, ".$1")}?replacement`
  );
  const shown = Promise.withResolvers<void>();
  const choice = Promise.withResolvers<string>();
  const owner = {};
  let originalQuestions = 0,
    replacementQuestions = 0;
  const stop = withRelay(async () => {
    originalQuestions++;
    shown.resolve();
    return await choice.promise;
  });
  try {
    const waiting = askRootPrompt(prompt);
    await shown.promise;
    handoffRootPromptRelay(owner);
    await replacement.rebindRootPromptRelay(owner, async () => {
      replacementQuestions++;
      return "No";
    });
    stop();
    choice.resolve("Yes");
    assert.deepEqual(await waiting, { kind: "answered", choice: "Yes" });
    assert.deepEqual(await replacement.askRootPrompt(prompt), { kind: "answered", choice: "No" });
    assert.deepEqual([originalQuestions, replacementQuestions], [1, 1]);
  } finally {
    stop();
    replacement.stopRootPromptRelay();
  }
});

function withRelay(presenter: Parameters<typeof startRootPromptRelay>[0]) {
  delete process.env.PI_SUBAGENT_ID;
  startRootPromptRelay(presenter);
  return () => stopRootPromptRelay();
}

test("a subagent's prompt reaches the main session and gets the user's answer", async () => {
  const seen: unknown[] = [];
  const stop = withRelay(async (shown) => {
    seen.push(shown);
    return "Yes";
  });
  try {
    assert.deepEqual(await askRootPrompt(prompt), { kind: "answered", choice: "Yes" });
    assert.deepEqual(seen, [prompt]);
  } finally {
    stop();
  }
});

test("an answer that isn't one of the options counts as declined", async () => {
  const stop = withRelay(async () => "Maybe");
  try {
    assert.deepEqual(await askRootPrompt(prompt), { kind: "declined" });
  } finally {
    stop();
  }
});

test("a wrong token gets no prompt shown", async () => {
  let shown = false;
  const stop = withRelay(async () => {
    shown = true;
    return "Yes";
  });
  const token = process.env[ROOT_PROMPT_TOKEN_ENV];
  process.env[ROOT_PROMPT_TOKEN_ENV] = "0".repeat(64);
  try {
    assert.notEqual((await askRootPrompt(prompt)).kind, "answered");
    assert.equal(shown, false);
  } finally {
    process.env[ROOT_PROMPT_TOKEN_ENV] = token;
    stop();
  }
});

test("without a relay the prompt is unavailable", async () => {
  delete process.env[ROOT_PROMPT_SOCKET_ENV];
  delete process.env[ROOT_PROMPT_TOKEN_ENV];
  assert.deepEqual(await askRootPrompt(prompt), { kind: "unavailable" });
});

test("a subagent process never starts its own relay", () => {
  process.env.PI_SUBAGENT_ID = "child";
  delete process.env[ROOT_PROMPT_SOCKET_ENV];
  try {
    startRootPromptRelay(async () => "Yes");
    assert.equal(process.env[ROOT_PROMPT_SOCKET_ENV], undefined);
  } finally {
    delete process.env.PI_SUBAGENT_ID;
  }
});
