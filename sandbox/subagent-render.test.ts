import assert from "node:assert/strict";
import {
  formatSubagentUsage,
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

assert.equal(formatSubagentUsage({}), "");

const streamState = createSubagentStreamState({
  label: "stream",
  prefix: "[stream started]\n",
  liveText: "working",
  rawText: "raw diagnostic\n",
  toolStatus: "[running read]",
  usage: { turns: 1, input: 3 },
  model: "registry/small",
});
const renderedStream = renderSubagentStream(streamState);
for (const rawPart of [
  streamState.prefix.trimEnd(),
  streamState.liveText,
  streamState.rawText.trim(),
])
  assert(renderedStream.includes(rawPart));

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

assert.deepEqual(
  renderLines(
    renderSubagentResult({ content: [{ type: "text", text: "plain fallback" }] }, {}, theme),
  ),
  ["plain fallback"],
);

console.log("sandbox subagent rendering glue checks passed");
