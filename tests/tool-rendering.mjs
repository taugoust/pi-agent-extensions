// Run: node tests/tool-rendering.mjs <source-root> <stock-pi-package-root>
// Offline, real Pi ToolExecutionComponent composition (not renderer text alone).
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";
const source = resolve(process.argv[2] ?? ".");
const sdk = resolve(process.argv[3] ?? "node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
const alias = {
  "@earendil-works/pi-coding-agent": join(sdk, "dist/index.js"),
  "@sinclair/typebox": join(sdk, "node_modules/typebox/build/index.mjs"),
};
for (const name of ["pi-ai", "pi-tui", "pi-agent-core"])
  alias[`@earendil-works/${name}`] = join(
    sdk,
    `node_modules/@earendil-works/${name}/dist/${name === "pi-ai" ? "compat" : "index"}.js`,
  );
for (const [key, value] of Object.entries(alias))
  if (key.startsWith("@earendil-works/"))
    alias[key.replace("@earendil-works/", "@mariozechner/")] = value;
alias.typebox = join(sdk, "node_modules/typebox/build/index.mjs");
const jiti = createJiti(import.meta.url, { alias });
const { ToolExecutionComponent } = await import(
  pathToFileURL(join(sdk, "dist/modes/interactive/components/tool-execution.js"))
);
const { initTheme } = await import(
  pathToFileURL(join(sdk, "dist/modes/interactive/theme/theme.js"))
);
initTheme("dark");
const { formatFooterStatus, formatStatus } = await jiti.import(
  join(source, "workflows/goal/runtime.ts"),
);
assert.equal(formatFooterStatus(undefined, null), undefined);
assert.equal(formatStatus(undefined), undefined);
assert.equal(formatStatus({ status: "complete" }, null), undefined);
function load(module) {
  let tool;
  const pi = {
    registerTool(t) {
      if (t.name === module.replace("-", "_")) tool = t;
    },
    on() {},
    registerCommand() {},
    registerShortcut() {},
    registerFlag() {},
    events: new EventEmitter(),
    getFlag() {},
    appendEntry() {},
  };
  return jiti.import(join(source, module, "index.ts")).then(async (m) => {
    await m.default(pi);
    assert.ok(tool, `registered ${module}`);
    return tool;
  });
}
const job = await load("background-job");
const name = "Repeated output fixture";
for (const action of ["output", "reap"])
  for (const partial of [false, true])
    for (const width of [64, 120]) {
      const content =
        action === "reap"
          ? "Job reaped"
          : "same intentional line\nsame intentional line\nUnicode 日本語 ✓";
      const result = {
        content: [{ type: "text", text: content }],
        details: { action, job_id: "job-" + "1".repeat(24), name, status: "completed" },
      };
      const c = new ToolExecutionComponent(
        "background_job",
        "fixture",
        { action },
        {},
        job,
        { requestRender() {} },
        source,
      );
      if (partial)
        c.updateResult({ content: [{ type: "text", text: "partial" }], details: {} }, true);
      c.updateResult(result, false);
      for (let repaint = 0; repaint < 3; repaint++) {
        c.render(width);
        c.setExpanded(repaint % 2 === 0);
        c.invalidate();
      }
      assert.equal(result.content[0].text, content, "model content unchanged");
    }
await load("subagent");
for (const file of [
  "subagent/result-report.test.ts",
  "subagent/legacy-result-report.test.ts",
  "background-job/yield.test.mjs",
])
  await jiti.import(join(source, file));
const { installGuidance } = await jiti.import(join(source, "subagent/guidance-extension.ts"));
let guidance;
installGuidance(
  {
    registerTool(tool) {
      if (tool.name === "guidance") guidance = tool;
    },
    on() {},
  },
  "/tmp/guidance-rendering-test",
  () => {},
);
const guidanceTheme = { fg: (_color, text) => text, bold: (text) => text };
const routing = {
  ownerSessionId: "PRIVATE_SESSION",
  ownerRuntimeEpoch: "PRIVATE_OWNER_EPOCH",
  workerEpoch: "PRIVATE_WORKER_EPOCH",
  workerRuntimeEpoch: "PRIVATE_RUNTIME_EPOCH",
  requestId: "PRIVATE_REQUEST_ID",
  revision: 3,
  handle: "guidance-000000000000000000000000",
};
const guidanceCases = [
  {
    operation: "list",
    value: {
      operation: "list",
      records: [
        {
          worker: "Worker child-p1",
          status: "pending",
          question: "Which branch?",
          context: "Check compatibility.",
        },
        { worker: "Worker child-a2", status: "answered", question: "Which helper?" },
      ],
      total: 3,
      nextOffset: 2,
    },
  },
  ...["reply", "escalate", "human"].map((operation) => ({
    operation,
    value: { operation, question: "Which branch?", answer: "Use main.", status: "answered" },
  })),
];
for (const { operation, value } of guidanceCases) {
  const result = {
    content: [{ type: "text", text: JSON.stringify({ ...routing, ...value }) }],
    details: { coordinatorGuidance: true, guidance_presentation: value },
  };
  const rendered = guidance
    .renderResult(result, { expanded: true }, guidanceTheme)
    .render(120)
    .join("\n");
  for (const privateField of Object.keys(routing))
    assert.ok(!rendered.includes(privateField), `${operation} exposed private routing data`);
  for (const privateValue of Object.values(routing).filter((value) => typeof value === "string"))
    assert.ok(!rendered.includes(privateValue), `${operation} exposed private routing data`);
  assert.ok(result.content[0].text.includes("PRIVATE_OWNER_EPOCH"));
  assert.ok(result.content[0].text.includes(routing.handle));
}
const { extractToolPresentation } = await jiti.import(join(source, "shared/tool-presentation.ts"));
const paseoGuidance = extractToolPresentation("guidance", {
  content: [{ type: "text", text: JSON.stringify({ ...routing, prompt: "Which branch?" }) }],
  details: {
    coordinatorGuidance: true,
    guidance_presentation: {
      operation: "list",
      records: [{ worker: "Worker child-p1", status: "pending", question: "Which branch?" }],
    },
  },
});
assert.equal(
  paseoGuidance.result.details.guidance_presentation.records[0].question,
  "Which branch?",
);
for (const privateField of Object.keys(routing))
  assert.ok(
    !JSON.stringify(paseoGuidance.result.details).includes(privateField),
    `Paseo presentation exposed ${privateField}`,
  );
console.log("PASS real Pi composition and structured presentation contracts");
