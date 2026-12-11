import test from "node:test";
import assert from "node:assert/strict";
import { buildSideThreadSystemPrompt } from "./candidate/prompt-wrapper.mjs";

// Faithful fixture of claude-bridge PromptCaptures.resolveOrDerive's exact-or-embedded rule.
function resolveOrDerive(prompt, captures) {
  if (captures.has(prompt)) return true;
  return [...captures].some((captured) => prompt.includes(captured));
}

test("claude-bridge accepts btw prompts only when the captured session prompt is embedded", () => {
  const captured = "Session policy\n\nTools available\nNo hidden changes";
  const captures = new Set([captured]);
  const oldPrompt = "You answer quick side questions for a coding-agent user.";
  const wrappedPrompt = buildSideThreadSystemPrompt("claude-bridge", captured);

  assert.equal(resolveOrDerive(oldPrompt, captures), false);
  assert.equal(resolveOrDerive(wrappedPrompt, captures), true);
  assert.ok(wrappedPrompt.indexOf(captured) > wrappedPrompt.indexOf("You answer"));
});

test("claude-bridge without a captured session prompt gives the #639 workaround", () => {
  assert.throws(() => buildSideThreadSystemPrompt("claude-bridge"), /pi-agent-extensions#639/);
});
