import assert from "node:assert/strict";
import { test } from "node:test";
import { nativeResultReport } from "./result-report.ts";
import { extractToolPresentation } from "../shared/tool-presentation.ts";

const resultArtifactModule = process.env.PAE_RESULT_ARTIFACT_MODULE ?? "./result-artifact.ts";
const { extractRetainedSubagentReports } = await import(resultArtifactModule);

const options = {
  reportText: "Worker report prose.",
  jobId: "subagent-job-" + "a".repeat(24),
  childId: "subagent-child-" + "b".repeat(24),
  taskId: "subagent-task-" + "c".repeat(24),
  attempt: 2,
  state: "completed",
};
const raw = {
  sessionFile: "/private/session",
  leafId: "private-leaf",
  assistant: {
    role: "assistant",
    content: [{ type: "text", text: options.reportText, textSignature: "private-signature" }],
    stopReason: "stop",
  },
};

test(
  "normal and diagnostic report prose excludes private envelope, preserves resumed " + "identity",
  () => {
    assert.equal(nativeResultReport(raw, options), options.reportText);
    const text = nativeResultReport(raw, {
      ...options,
      diagnostics: true,
      retained: true,
      verification: { status: "unavailable", secret: "hidden" },
    });
    assert.ok(text.startsWith(options.reportText));
    assert.notEqual(
      text,
      nativeResultReport(raw, {
        ...options,
        diagnostics: true,
        retained: false,
        verification: { status: "unavailable", secret: "hidden" },
      }),
    );
    assert.doesNotMatch(
      text,
      /\/private\/session|private-signature|sessionFile|textSignature|leafId|hidden/,
    );
  },
);

test("absent report and errors are prose, arbitrary diagnostic objects are not stringified", () => {
  assert.doesNotMatch(
    nativeResultReport(
      { assistant: { stopReason: { raw: "secret" } } },
      { ...options, diagnostics: true },
    ),
    /secret|\[object Object\]/,
  );
});

test("failed reports retain bounded sanitized stderr causes without changing successes", () => {
  const cause = "AgentSH subagent cannot reach its supervisor";
  const secret = "private-regression-token";
  for (const shape of [
    { errorMessage: "This operation was aborted" },
    {
      messages: [
        { role: "assistant", content: [{ type: "text", text: "This operation was aborted" }] },
      ],
    },
    { final: "This operation was aborted" },
  ]) {
    const [report] = extractRetainedSubagentReports({
      details: {
        results: [
          {
            exitCode: 1,
            stopReason: "aborted",
            ...shape,
            stderr:
              `Error: ${cause}\nError: socket disconnected\napi_key=${secret}\n` +
              Array.from({ length: 20 }, (_, index) => `    at failureFrame${index}`).join("\n"),
          },
        ],
      },
    });
    const lines = report.text.split("\n");
    assert.ok(lines.includes(cause));
    assert.ok(lines.includes("socket disconnected"));
    assert.ok(lines.includes("at failureFrame19"));
    assert.ok(!lines.some((line) => /^Error:/.test(line)));
    assert.doesNotMatch(report.text, /private-regression-token/);
  }
  const answer = "The requested successful worker answer.";
  const [success] = extractRetainedSubagentReports({
    details: {
      results: [{ exitCode: 0, stopReason: "stop", final: answer, stderr: "Unrelated warning" }],
    },
  });
  assert.equal(success.text, answer);
  for (const errorMessage of ["", "stale prior error"]) {
    const [running] = extractRetainedSubagentReports({
      details: {
        results: [
          {
            exitCode: -1,
            backgroundState: "running",
            errorMessage,
            stderr: `Error: ${cause}`,
          },
        ],
      },
    });
    assert.ok(!running.text.includes(cause));
    const [staleSuccess] = extractRetainedSubagentReports({
      details: {
        results: [
          {
            exitCode: 0,
            stopReason: "stop",
            final: answer,
            errorMessage,
            stderr: `Error: ${cause}`,
          },
        ],
      },
    });
    assert.equal(staleSuccess.text, answer);
  }
  const [large] = extractRetainedSubagentReports({
    details: {
      results: [
        {
          exitCode: 1,
          errorMessage: "This operation was aborted",
          stderr: "irrelevant diagnostic line\n".repeat(50000) + cause,
        },
      ],
    },
  });
  assert.ok(large.text.includes(cause));
  assert.ok(Buffer.byteLength(large.text) < 48 * 1024);
  const [truncated] = extractRetainedSubagentReports({
    details: {
      results: [
        {
          exitCode: 1,
          final: "The visible report is incomplete.",
          final_truncated: true,
          final_total_bytes: 4096,
          stderr: `Error: ${cause}`,
        },
      ],
    },
  });
  assert.equal(truncated.complete, false);
  assert.ok(truncated.totalBytes > Buffer.byteLength(truncated.text));
});

test("typed result projection preserves human pages and paging details without raw report", () => {
  const text = nativeResultReport(raw, { ...options, diagnostics: true });
  const pages: string[] = [];
  for (let offset = 0; offset < text.length; offset += 40) {
    const page = text.slice(offset, offset + 40);
    pages.push(page);
    const projected: any = extractToolPresentation("subagent", {
      content: [{ type: "text", text: page }],
      details: {
        tui_subagent: true,
        backend: "native",
        operation: "result",
        job_id: options.jobId,
        child_id: options.childId,
        offset,
        next_offset: Math.min(text.length, offset + 40),
        complete: offset + 40 >= text.length,
      },
    });
    assert.ok(projected);
    assert.equal(projected.result.content[0].text, page);
  }
  assert.equal(pages.join(""), text);
});

test("a child with no visible result reports the one stderr line naming the cause", () => {
  const stderr = [
    "pi-auto: configured persistent AgentSH nethelper is unavailable; using a temporary helper",
    "pi-auto: Starting MicroVM Draft · /repo",
    "read config: open /etc/agentsh/config.yaml: no such file or directory",
    "pi-auto-worker: pi-auto did not return an exact Draft identity",
  ].join("\n");
  const report = (final: string) =>
    extractRetainedSubagentReports({
      results: [{ label: "draft", final, failed: true, exitCode: 1, stderr }],
    })[0].text;
  assert.equal(
    report("child output contained no visible result"),
    "read config: open /etc/agentsh/config.yaml: no such file or directory",
  );
  // Other failures keep their text and the full stderr.
  assert.ok(report("Worker failed").includes("did not return an exact Draft identity"));
});
