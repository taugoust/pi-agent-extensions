import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ROOT_PROMPT_SOCKET_ENV,
  ROOT_PROMPT_TOKEN_ENV,
  askRootPrompt,
  startRootPromptRelay,
  stopRootPromptRelay,
} from "./root-prompt-relay.ts";

const prompt = { title: "Run rm -rf build?", options: ["Yes", "No"], from: "Build worker" };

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

test("cancelling the subagent's wait withdraws the prompt in the main session", async () => {
  let withdrawn = false;
  const stop = withRelay(
    (_shown, signal) =>
      new Promise((resolve) => {
        signal.addEventListener("abort", () => {
          withdrawn = true;
          resolve(undefined);
        });
      }),
  );
  try {
    const controller = new AbortController();
    const asked = askRootPrompt(prompt, controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    assert.deepEqual(await asked, { kind: "declined" });
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(withdrawn, true);
  } finally {
    stop();
  }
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

test("a new main session removes socket folders left by dead sessions", () => {
  const base = mkdtempSync(join(tmpdir(), "relay-base-"));
  const runtime = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = base;
  delete process.env.PI_SUBAGENT_ID;
  const dead = join(base, "pi-prompt-999999999-abc");
  const alive = join(base, `pi-prompt-${process.ppid}-abc`);
  mkdirSync(dead);
  mkdirSync(alive);
  try {
    startRootPromptRelay(async () => undefined);
    assert.equal(existsSync(dead), false);
    assert.equal(existsSync(alive), true);
  } finally {
    stopRootPromptRelay();
    if (runtime === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = runtime;
    rmSync(base, { recursive: true, force: true });
  }
});
