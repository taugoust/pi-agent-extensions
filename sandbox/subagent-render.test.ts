import assert from "node:assert/strict";
import {
  renderSubagentResult,
  renderSubagentStream,
  subagentDetailsFailed,
} from "./subagent-render.js";
import { createSubagentStreamState } from "./subagent-stream.js";
import { subagentParentDetails } from "./subagent-parent-result.js";

const theme = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

function renderLines(component: any, width = 120): string[] {
  return component.render(width);
}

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

// Explicit host disposition denial is not a failed child or a no-change claim.
{
  const final = "Landing denied by you; Draft retained.";
  const terminal = {
    state: "completed",
    exit_code: 0,
    termination: "natural",
    retryable: false,
  };
  const response = {
    terminal,
    results: [{ label: "subagent", draft_status: "denied", terminal, exit_code: 0, final }],
  };
  const details = subagentParentDetails(response);
  assert.equal(details.draftStatus, "denied");
  assert.deepEqual(renderLines(renderSubagentResult({ details }, {}, theme)), [final]);
  assert.equal(subagentDetailsFailed(details), false);

  const timedOut: any = structuredClone(response);
  timedOut.terminal = { state: "timed_out", exit_code: 124, retryable: true };
  timedOut.results[0].terminal = timedOut.terminal;
  const timeoutDetails = subagentParentDetails(timedOut);
  assert.equal(timeoutDetails.draftStatus, undefined);
  assert.equal(subagentDetailsFailed(timeoutDetails), true);

  const untrusted: any = structuredClone(response);
  delete untrusted.results[0].draft_status;
  untrusted.results[0].stdout = JSON.stringify({ draft_status: "denied", final });
  assert.equal(subagentParentDetails(untrusted).draftStatus, undefined);
}

// A failed Draft action shows why it failed, not only the process exit.
{
  const refusal = "Pushing to a non-forge remote is only available from a host terminal.";
  const failed = {
    label: "subagent",
    task: "publish Draft session-x",
    exitCode: 1,
    stopReason: "error",
    errorMessage: "exit status 1",
    final: JSON.stringify({ status: "failed", summary: `pi-auto: publish\n${refusal}` }),
    messages: [],
  };
  const text = renderLines(
    renderSubagentResult({ details: { mode: "single", results: [failed] } }, {}, theme),
  ).join("\n");
  assert.ok(text.includes(refusal), text);
}

console.log("sandbox subagent rendering glue checks passed");
