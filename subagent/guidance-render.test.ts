import assert from "node:assert/strict";
import { test } from "node:test";
import { registerHooks } from "node:module";

// Same loader mapping as guidance-handle.test.ts. Pi packages resolve through the installed SDK.
registerHooks({
  load(url, context, next) {
    return next(
      url,
      url.endsWith(".json") ? { ...context, importAttributes: { type: "json" } } : context,
    );
  },
  resolve(specifier, context, next) {
    if (specifier.startsWith("@mariozechner/"))
      return next(specifier.replace("@mariozechner/", "@earendil-works/"), {
        ...context,
        parentURL: import.meta.resolve("@earendil-works/pi-coding-agent"),
      });
    if (specifier === "@sinclair/typebox") return next("@earendil-works/pi-ai", context);
    try {
      return next(specifier, context);
    } catch (error) {
      if (specifier.endsWith(".js") && (specifier.startsWith(".") || specifier.startsWith("/")))
        return next(specifier.slice(0, -3) + ".ts", context);
      throw error;
    }
  },
});

const { installGuidance } = await import("./guidance-extension.ts");

function guidanceTool() {
  let tool: any;
  const pi: any = {
    registerTool(registered: any) {
      if (registered.name === "guidance") tool = registered;
    },
    on() {},
  };
  installGuidance(pi, "/tmp/guidance-render-test", () => {});
  assert.ok(tool, "guidance tool registered");
  return tool;
}

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const answer = Array.from({ length: 60 }, (_, index) => `+ changed line ${index + 1}`).join("\n");
const routing = { handle: "guidance-000000000000000000000000", revision: 3 };

function replyResult() {
  return {
    content: [{ type: "text", text: JSON.stringify({ ...routing, answer }) }],
    details: {
      coordinatorGuidance: true,
      guidance_presentation: {
        operation: "reply",
        question: "Which branch?",
        answer,
        status: "answered",
      },
    },
  };
}

test("collapsed guidance reply is one line and expanding shows the full answer", () => {
  const tool = guidanceTool();
  const result = replyResult();
  const payload = structuredClone(result);

  const collapsed = tool.renderResult(result, { expanded: false }, theme).render(120);
  assert.equal(collapsed.length, 1, "collapsed reply fits on one line");
  assert.ok(collapsed[0].includes("changed line 1"), "collapsed view starts with the answer");
  assert.ok(!collapsed[0].includes("changed line 60"), "collapsed view hides the full answer");

  const expanded = tool.renderResult(result, { expanded: true }, theme).render(120).join("\n");
  assert.ok(expanded.includes("changed line 60"), "expanded view shows the full answer");

  // Rendering is display only. The model content and details that the worker receives stay as-is.
  assert.deepEqual(result, payload);
});
