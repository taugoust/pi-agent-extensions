import assert from "node:assert/strict";
import { test } from "bun:test";
import {
  captureAssistantMetadata,
  formatAssistantMetadataLines,
  formatToolStampLabel,
  isAssistantMetadataData,
  isStampThinkingLevel,
} from "./metadata.js";

const COMPLETE_MESSAGE = {
  role: "assistant",
  api: "anthropic-messages",
  provider: "anthropic",
  model: "requested-model",
  responseModel: "actual-model",
  responseId: "resp-1",
  stopReason: "toolUse",
  usage: {
    input: 100,
    output: 200,
    reasoning: 50,
    cacheRead: 300,
    cacheWrite: 400,
    totalTokens: 1_234,
    cost: { total: 0.018 },
  },
  diagnostics: [
    {
      type: "rate_limit",
      timestamp: 1_000,
      error: {
        name: "Timeout",
        code: "ETIMEDOUT",
        message: "Bearer secret-token must never survive",
        stack: "raw stack must never survive",
      },
      details: { payload: "raw details must never survive" },
    },
    {
      type: "retry",
      timestamp: 2_000,
      error: { name: "HTTPError", code: 429, message: "sk-secret" },
    },
  ],
};

test(
  "assistant metadata capture keeps reported fields and excludes sensitive protocol " + "data",
  () => {
    const metadata = captureAssistantMetadata({
      ...COMPLETE_MESSAGE,
      content: [
        { type: "text", text: "private content", textSignature: "text-secret" },
        { type: "thinking", thinking: "private thought", thinkingSignature: "thinking-secret" },
        {
          type: "toolCall",
          id: "call-1",
          name: "read",
          arguments: { path: "secret" },
          thoughtSignature: "thought-secret",
        },
      ],
    });
    assert.deepEqual(metadata, {
      api: "anthropic-messages",
      provider: "anthropic",
      model: "requested-model",
      responseModel: "actual-model",
      responseId: "resp-1",
      stopReason: "toolUse",
      usage: {
        input: 100,
        output: 200,
        reasoning: 50,
        cacheRead: 300,
        cacheWrite: 400,
        totalTokens: 1_234,
        estimatedCost: 0.018,
      },
      diagnosticCount: 2,
      diagnostics: [
        { type: "rate_limit", errorName: "Timeout", errorCode: "ETIMEDOUT" },
        { type: "retry", errorName: "HTTPError", errorCode: "429" },
      ],
    });
    const persisted = JSON.stringify(metadata);
    for (const excluded of [
      "private content",
      "private thought",
      "text-secret",
      "thinking-secret",
      "thought-secret",
      "secret-token",
      "raw stack",
      "raw details",
      "sk-secret",
    ]) {
      assert.equal(persisted.includes(excluded), false, excluded);
    }
    assert.equal(isAssistantMetadataData(metadata), true);
  },
);

test("assistant metadata captures sanitized, bounded fields", () => {
  const metadata = captureAssistantMetadata({
    ...COMPLETE_MESSAGE,
    api: `openai\u001b[31m\napi`,
    provider: "provider\u009b31m\u202eevil\u2066name\u2069",
    model: "m".repeat(400),
    responseModel: "",
    responseId: "response\u0000id",
    diagnostics: [{ type: "retry\u001b[2J", timestamp: 1, error: { name: "E\nrror" } }],
  });
  assert.ok(metadata);
  assert.equal(JSON.stringify(metadata).includes("\u001b"), false);
  assert.equal(JSON.stringify(metadata).includes("\u009b"), false);
  assert.equal(JSON.stringify(metadata).includes("\u202e"), false);
  assert.equal(JSON.stringify(metadata).includes("\u2066"), false);
  assert.equal(metadata.provider, "provider 31m evil name");
  assert.equal(metadata.model.length, 160);
  assert.equal(metadata.responseModel, undefined);
  assert.equal(metadata.responseId, "response id");
  assert.equal(metadata.diagnostics?.[0]?.errorName, "E rror");
});

test("assistant metadata estimates costs as structured numeric data", () => {
  const metadata = captureAssistantMetadata(COMPLETE_MESSAGE);
  assert.ok(metadata);
  assert.deepEqual(formatAssistantMetadataLines(metadata, "off", false), []);
  const responseId = metadata.responseId!;
  for (const mode of ["compact", "expanded"] as const) {
    assert.equal(
      formatAssistantMetadataLines(metadata, mode, false).join("\n").includes(responseId),
      false,
    );
    assert.equal(
      formatAssistantMetadataLines(metadata, mode, true).join("\n").includes(responseId),
      true,
    );
  }
  const tinyCost = captureAssistantMetadata({
    ...COMPLETE_MESSAGE,
    usage: { ...COMPLETE_MESSAGE.usage, totalTokens: 1_000_000, cost: { total: 0.00001 } },
  });
  assert.equal(tinyCost?.usage.estimatedCost, 0.00001);
  const wholeCost = captureAssistantMetadata({
    ...COMPLETE_MESSAGE,
    usage: { ...COMPLETE_MESSAGE.usage, cost: { total: 1.2 } },
  });
  assert.equal(wholeCost?.usage.estimatedCost, 1.2);
  assert.deepEqual(
    formatAssistantMetadataLines(metadata, "compact", false, undefined, true, {
      estimatedCost: -1,
      costSinceUser: 0.039,
    }),
    [],
  );
  assert.ok(
    formatAssistantMetadataLines(undefined, "off", false, undefined, true, {
      estimatedCost: 0.018,
      costSinceUser: 0.039,
    }).length > 0,
  );
});

test("assistant metadata preserves valid Thinking levels and stop-reason values", () => {
  for (const thinkingLevel of [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ] as const) {
    assert.equal(isStampThinkingLevel(thinkingLevel), true);
  }
  assert.equal(isStampThinkingLevel("ultra"), false);

  for (const stopReason of ["length", "error", "aborted"] as const) {
    const metadata = captureAssistantMetadata({ ...COMPLETE_MESSAGE, stopReason });
    assert.ok(metadata);
    assert.equal(metadata.stopReason, stopReason);
  }
  for (const stopReason of ["stop", "toolUse"] as const) {
    const metadata = captureAssistantMetadata({ ...COMPLETE_MESSAGE, stopReason });
    assert.ok(metadata);
    assert.equal(metadata.stopReason, stopReason);
  }

  const expanded = captureAssistantMetadata({ ...COMPLETE_MESSAGE, stopReason: "error" });
  assert.ok(expanded);
  assert.equal(expanded.stopReason, "error");
  assert.deepEqual(formatAssistantMetadataLines(expanded, "compact", false, "ultra" as never), []);
});

test("assistant metadata preserves missing provider values instead of estimating them", () => {
  const metadata = captureAssistantMetadata({
    role: "assistant",
    api: "custom-api",
    provider: "custom-provider",
    model: "custom-model",
    stopReason: "stop",
    usage: {
      input: 0,
      output: Number.NaN,
      cacheRead: -1,
      cacheWrite: 0,
      totalTokens: undefined,
      cost: {},
    },
  });
  assert.deepEqual(metadata, {
    api: "custom-api",
    provider: "custom-provider",
    model: "custom-model",
    stopReason: "stop",
    usage: { input: 0, cacheWrite: 0 },
  });
  assert.equal(captureAssistantMetadata({ ...COMPLETE_MESSAGE, provider: "" }), undefined);
  assert.equal(captureAssistantMetadata({ ...COMPLETE_MESSAGE, stopReason: "unknown" }), undefined);
});

test("assistant metadata bounds diagnostic summaries while retaining the reported count", () => {
  const metadata = captureAssistantMetadata({
    ...COMPLETE_MESSAGE,
    diagnostics: Array.from({ length: 7 }, (_value, index) => ({
      type: `diagnostic-${index}`,
      timestamp: index,
      error: { name: `Error${index}`, code: index },
    })),
  });
  assert.ok(metadata);
  assert.equal(metadata.diagnosticCount, 7);
  assert.equal(metadata.diagnostics?.length, 5);
});

test("assistant metadata capture bounds work across malformed diagnostic collections", () => {
  let inspected = 0;
  const diagnostics = new Proxy(new Array(1_000), {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/u.test(property)) {
        inspected += 1;
        if (inspected > 32) throw new Error("diagnostic inspection exceeded its bound");
        return undefined;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  const metadata = captureAssistantMetadata({ ...COMPLETE_MESSAGE, diagnostics });
  assert.ok(metadata);
  assert.equal(metadata.diagnosticCount, 1_000);
  assert.equal(metadata.diagnostics, undefined);
  assert.equal(inspected, 32);
});

test(
  "assistant metadata validator rejects unknown, malformed, and oversized persisted " + "data",
  () => {
    const metadata = captureAssistantMetadata(COMPLETE_MESSAGE);
    assert.ok(metadata);
    for (const value of [
      { ...metadata, future: true },
      { ...metadata, usage: { ...metadata.usage, totalTokens: -1 } },
      {
        ...metadata,
        diagnostics: [
          ...(metadata.diagnostics ?? []),
          { type: "x" },
          { type: "y" },
          { type: "z" },
          { type: "overflow" },
        ],
      },
      { ...metadata, diagnosticCount: 1 },
      { ...metadata, responseId: "x".repeat(161) },
    ]) {
      assert.equal(isAssistantMetadataData(value), false);
    }
  },
);

test("tool stamp preserves duration encoding and rejects unsafe metadata", () => {
  assert.equal(formatToolStampLabel("read", 1_250, "success")?.includes("1.3s"), true);
  const sanitized = formatToolStampLabel("bash\u001b[31m", 1, "error");
  assert.equal(sanitized?.includes("<0.1s"), true);
  assert.equal(/[\u0000-\u001f\u007f-\u009f]/u.test(sanitized ?? ""), false);
  assert.equal(formatToolStampLabel("", 100, "success"), undefined);
  assert.equal(formatToolStampLabel("read", -1, "success"), undefined);
  assert.equal(formatToolStampLabel("read", 100, "cancelled" as never), undefined);
});
