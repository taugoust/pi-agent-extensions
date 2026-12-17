import assert from "node:assert/strict";
import test from "node:test";
import issue from "./index.ts";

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
  assert.ok(messages[0].text.endsWith("the editor loses my changes"));
  assert.deepEqual(messages[0].options, { deliverAs: "followUp" });
});
