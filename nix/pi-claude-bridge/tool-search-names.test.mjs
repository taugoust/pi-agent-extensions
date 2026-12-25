import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const source = pathToFileURL(resolve(process.env.BRIDGE_TEST_ROOT ?? ".", "src") + "/");
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "./skills.js" && context.parentURL?.startsWith(source.href))
      return { url: new URL("skills.ts", source).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { extractAllToolResults } = await import(new URL("extract-tool-results.ts", source));
const { convertPiMessages } = await import(new URL("convert.ts", source));

// Exercise the real live-delivery and rebuilt-history boundaries without starting Claude.
test("discovered tool names call the same SDK tools as rebuilt calls (#747)", () => {
  const names = ["mcp__actual__get_accounts", "read", "project.lookup"];
  const text =
    "Available from the next call\n" + names.map((name) => `- ${name}: lookup`).join("\n");
  const image = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
  const expectedCalls = convertPiMessages([
    {
      role: "assistant",
      content: names.map((name, i) => ({ type: "toolCall", id: `next-${i}`, name, arguments: {} })),
    },
  ]).anthropicMessages[0].content.map((block) => block.name);
  const advertised = (value) => [...value.matchAll(/^- ([\w.-]+):/gm)].map((match) => match[1]);

  for (const content of [text, [{ type: "text", text }], [{ type: "text", text }, image]]) {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "search", name: "tool_search", arguments: {} }],
      },
      { role: "toolResult", toolName: "tool_search", toolCallId: "search", content },
    ];
    const before = structuredClone(messages);
    const live = extractAllToolResults(messages)[0];
    const rebuilt = convertPiMessages(messages).anthropicMessages[1].content[0];
    assert.deepEqual(advertised(live.content[0].text), expectedCalls);
    const rebuiltText =
      typeof rebuilt.content === "string" ? rebuilt.content : rebuilt.content[0].text;
    assert.deepEqual(advertised(rebuiltText), expectedCalls);
    assert.deepEqual(messages, before);
    if (Array.isArray(content) && content.length === 2) {
      assert.deepEqual(live.content[1], image);
      assert.equal(rebuilt.content[1].type, "image");
    }

    messages[1].toolName = "read";
    assert.equal(extractAllToolResults(messages)[0].content[0].text, text);
    const unchanged = convertPiMessages(messages).anthropicMessages[1].content[0].content;
    assert.equal(typeof unchanged === "string" ? unchanged : unchanged[0].text, text);
  }
});
