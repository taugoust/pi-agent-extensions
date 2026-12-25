import assert from "node:assert/strict";
import { DEFAULT_MAX_LINES } from "@mariozechner/pi-coding-agent";
import {
  contentFromReadResult,
  renderSandboxEditToolCall,
  renderSandboxEditToolResult,
  textFromResult,
} from "./tool-result-presentation.js";

// Supervised responses retain their existing text-field precedence, including
// filtering empty/non-text content parts before joining them.
{
  assert.equal(textFromResult("direct", "fallback"), "direct");
  assert.equal(textFromResult({ text: "text field", content: "content field" }), "text field");
  assert.equal(textFromResult({ content: "content field" }), "content field");
  assert.equal(
    textFromResult({ content: [{ text: "first" }, { text: "" }, {}, { text: "second" }] }),
    "first\nsecond",
  );
  assert.equal(textFromResult(undefined, "fallback"), "fallback");
}

// Existing content arrays and image envelopes pass through without being
// converted to text.
{
  const content = [{ type: "text", text: "already shaped" }];
  assert.equal(contentFromReadResult({ content }), content);
  assert.deepEqual(contentFromReadResult({ base64: "aGVsbG8=", mimeType: "image/png" }), [
    {
      type: "image",
      source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
    },
  ]);
}

// Exercise remote paging and local-bound conversions without asserting their generated notices.
{
  const remotePage = contentFromReadResult({
    text: "alpha\nbeta",
    truncated: true,
    start_line: 4,
    end_line: 5,
    next_offset: 6,
  });
  assert.ok(remotePage[0].text.startsWith("alpha\nbeta"));
  contentFromReadResult({ text: "alpha\nbeta", truncated: true });
  const sourceLines = Array.from({ length: DEFAULT_MAX_LINES + 1 }, (_, index) => `line-${index}`);
  const [boundedPage] = contentFromReadResult({ text: sourceLines.join("\n") });
  assert.ok(boundedPage.text.startsWith("line-0\nline-1\n"));
  assert.equal(boundedPage.text.includes(`line-${DEFAULT_MAX_LINES}`), false);
  contentFromReadResult({
    text: "partial line",
    truncated: true,
    byte_truncated: true,
    next_offset: 0,
    max_bytes: 123,
  });
}

const theme = {
  fg(color: string, text: string) {
    return `<fg:${color}>${text}</fg:${color}>`;
  },
  bg(color: string, text: string) {
    return `<bg:${color}>${text}</bg:${color}>`;
  },
  bold(text: string) {
    return `<bold>${text}</bold>`;
  },
};

// Without shared self-shell state, result text is shown above a diff. Error
// presentation takes precedence over diff presentation in either shell mode.
{
  const standaloneText = "Edited standalone.ts";
  const standaloneDiff = "@@\n-old\n+new";
  const standalone = renderSandboxEditToolResult(
    {
      content: [{ type: "text", text: standaloneText }],
      details: { diff: standaloneDiff },
    },
    {},
    theme,
    { args: { path: "standalone.ts" } },
  );
  const standaloneOutput = standalone.render(120).join("\n");
  assert(standaloneOutput.includes(standaloneText));
  for (const rawDiffLine of standaloneDiff.split("\n"))
    assert(standaloneOutput.includes(rawDiffLine));

  const rawError = "edit failed";
  const ignoredDiff = "ignored diff";
  const failed = renderSandboxEditToolResult(
    {
      content: [{ type: "text", text: rawError }],
      details: { diff: ignoredDiff },
    },
    {},
    theme,
    { args: { path: "standalone.ts" }, isError: true },
  );
  const failedOutput = failed.render(120).join("\n");
  assert(failedOutput.includes(rawError));
  assert(!failedOutput.includes(ignoredDiff));

  const state: any = {};
  const call = renderSandboxEditToolCall({ path: "failed.ts" }, theme, { state });
  const sharedError = "shared edit failed";
  renderSandboxEditToolResult(
    {
      content: [{ type: "text", text: sharedError }],
      details: { diff: "ignored shared diff" },
    },
    {},
    theme,
    { args: { path: "failed.ts" }, state, isError: true },
  );
  assert(state.output.includes(sharedError));
  assert.equal(state.isError, true);
  call.render(120);
}

console.log("sandbox tool result presentation checks passed");
