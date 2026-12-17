import assert from "node:assert/strict";
import {
  formatSubagentUsage,
  renderSubagentCall,
  renderSubagentResult,
  renderSubagentStream,
  subagentDetailsFailed,
} from "./subagent-render.js";
import { createSubagentStreamState } from "./subagent-stream.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function renderLines(component: any, width = 120): string[] {
  return component.render(width);
}

{
  renderLines(renderSubagentCall({ action: "approve", draft_id: "draft-1" }, theme));
  renderLines(renderSubagentCall({ chain: [{}, {}, {}] }, theme));
  renderLines(renderSubagentCall({ tasks: [{}, {}] }, theme));
  renderLines(renderSubagentCall({ task: "x".repeat(71) }, theme));
}

{
  formatSubagentUsage(
    {
      turns: 2,
      input: 1_500,
      output: 10_000,
      cacheRead: 999,
      cacheWrite: 1_000_000,
      cost: 0.125,
      contextTokens: 2_500,
      contextWindow: 10_000,
    },
    "registry/large",
  );
  formatSubagentUsage({ contextTokens: 1_234 });
  assert.equal(formatSubagentUsage({}), "");
}

{
  const state = createSubagentStreamState({
    label: "stream",
    prefix: "[stream started]\n",
    liveText: "working",
    rawText: "raw diagnostic\n",
    toolStatus: "[running read]",
    usage: { turns: 1, input: 3 },
    model: "registry/small",
  });
  renderSubagentStream(state);
}

{
  assert.equal(
    subagentDetailsFailed({
      terminal: { state: "completed", exit_code: 0, termination: "natural", retryable: false },
      results: [{ exitCode: -1, stopReason: "running" }],
    }),
    false,
  );
  assert.equal(
    subagentDetailsFailed({
      terminal: { state: "completed", exit_code: 0, termination: "natural", retryable: false },
      results: [
        {
          exitCode: 1,
          stopReason: "error",
          terminal: {
            state: "failed",
            failure_kind: "model",
            exit_code: 1,
            termination: "natural",
            retryable: false,
          },
        },
      ],
    }),
    true,
  );
  assert.equal(subagentDetailsFailed({ error: "parent failure", results: [] }), true);
}

const singleResult = {
  content: [{ type: "text", text: "parent answer" }],
  details: {
    mode: "single",
    results: [
      {
        label: "child",
        task: "inspect rendering",
        exitCode: 0,
        stopReason: "completed",
        terminal: { state: "completed", exitCode: 0, termination: "natural", retryable: false },
        final: "answer",
        model: "registry/small",
        tools: ["read"],
        cwd: "/workspace",
        messages: [
          {
            role: "assistant",
            content: [
              { type: "text", text: "answer" },
              {
                type: "toolCall",
                name: "read",
                arguments: { path: "/tmp/example.ts", offset: 2, limit: 3 },
              },
            ],
          },
        ],
        completedTools: [
          {
            name: "read",
            args: { path: "/tmp/example.ts" },
            isError: false,
            resultPreview: "preview",
          },
        ],
        usage: { turns: 1, input: 10, output: 5 },
        fullResultPath: "/artifacts/child.md",
      },
    ],
  },
};

{
  renderLines(renderSubagentResult(singleResult, { expanded: false }, theme));
  renderLines(renderSubagentResult(singleResult, { expanded: true }, theme));
}

{
  const parallel = {
    content: [{ type: "text", text: "parallel parent" }],
    details: {
      mode: "parallel",
      results: [
        {
          label: "one",
          exitCode: 0,
          stopReason: "completed",
          terminal: { state: "completed", exitCode: 0, termination: "natural", retryable: false },
          final: "first answer",
          messages: [],
          usage: { turns: 1, input: 3, output: 2 },
        },
        {
          label: "two",
          task: "failing task",
          exitCode: 1,
          stopReason: "error",
          terminal: {
            state: "failed",
            failureKind: "model",
            exitCode: 1,
            termination: "natural",
            retryable: false,
            message: "provider failed",
          },
          errorMessage: "provider failed",
          stderrTail: "last stderr",
          artifactError: "artifact unavailable",
          messages: [],
          usage: { turns: 2, input: 4, output: 1 },
        },
      ],
    },
  };
  renderLines(renderSubagentResult(parallel, { expanded: false }, theme));
}

{
  assert.deepEqual(
    renderLines(
      renderSubagentResult({ content: [{ type: "text", text: "plain fallback" }] }, {}, theme),
    ),
    ["plain fallback"],
  );
  renderLines(renderSubagentResult({ content: [] }, {}, theme));
}

console.log("sandbox subagent rendering glue checks passed");
