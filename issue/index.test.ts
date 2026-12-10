import assert from "node:assert/strict";
import test from "node:test";
import issue, { buildIssuePrompt, ISSUE_PROMPT } from "./index.ts";

test("registers the issue command and queues its prompt as a follow-up", async () => {
  let registration: any;
  const messages: Array<{ text: string; options: unknown }> = [];
  const pi = {
    registerCommand(name: string, command: unknown) {
      assert.equal(name, "issue");
      registration = command;
    },
    async sendUserMessage(text: string, options: unknown) {
      messages.push({ text, options });
    },
  } as any;

  issue(pi);
  assert.equal(typeof registration.handler, "function");
  await registration.handler("the editor loses my changes", {});
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /Bug description:\nthe editor loses my changes/);
  assert.deepEqual(messages[0].options, { deliverAs: "followUp" });
});

test("builds a context-only prompt when no description is supplied", () => {
  assert.equal(buildIssuePrompt("  "), ISSUE_PROMPT);
});

test("prompt names every tracker and requires duplicate search, evidence, and approval", () => {
  for (const tracker of [
    "taugoust/pi-agent-extensions",
    "taugoust/paseo",
    "taugoust/paseo-bridge-pi",
    "taugoust/paseo-accounts",
    "sys-config/nix-configuration",
  ]) {
    assert.ok(ISSUE_PROMPT.includes(tracker), `missing tracker ${tracker}`);
  }
  assert.match(ISSUE_PROMPT, /both open and closed issues/);
  assert.match(ISSUE_PROMPT, /file:line/);
  assert.match(ISSUE_PROMPT, /questionnaire tool before filing/);
  assert.match(ISSUE_PROMPT, /file as\nis, edit \(free text\), or cancel/);
  assert.match(ISSUE_PROMPT, /Do not file or comment until I approve/);
});
