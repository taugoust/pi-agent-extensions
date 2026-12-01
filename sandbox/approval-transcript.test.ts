import assert from "node:assert/strict";
import { approvalTranscript } from "./approval-transcript.js";

const branch = [
  { type: "message", message: { role: "user", content: "earlier request" } },
  {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "assistant framing marker" },
        { type: "toolCall", name: "read", arguments: { path: "/tmp/a" } },
      ],
    },
  },
  {
    type: "message",
    message: { role: "toolResult", content: [{ type: "text", text: "tool result marker" }] },
  },
  { type: "message", message: { role: "user", content: "newest request" } },
  {
    type: "message",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "assistant prose marker" },
        { type: "toolCall", name: "bash", arguments: { command: "sudo install" } },
      ],
    },
  },
];

{
  const result = approvalTranscript(branch);
  assert.deepEqual(result.recent_user_messages, [
    { text: "earlier request", truncated: false },
    { text: "newest request", truncated: false },
  ]);
  assert.deepEqual(result.recent_tool_calls, [
    { name: "read", arguments: { path: "/tmp/a" }, truncated: false },
    { name: "bash", arguments: { command: "sudo install" }, truncated: false },
  ]);
  const json = JSON.stringify(result);
  for (const hidden of ["assistant framing marker", "assistant prose marker", "tool result marker"])
    assert.equal(json.includes(hidden), false, hidden);
}

{
  const result = approvalTranscript(
    [
      { type: "message", message: { role: "user", content: "old" } },
      { type: "message", message: { role: "user", content: "x".repeat(200) } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              name: "😀".repeat(100),
              arguments: { value: '\\\\\n\\"'.repeat(200) },
            },
          ],
        },
      },
    ],
    { maxMessages: 1, maxToolCalls: 1, maxItemBytes: 64, maxTotalBytes: 512 },
  );
  assert.equal(result.recent_user_messages.length, 1);
  assert.equal(result.recent_user_messages[0]?.truncated, true);
  assert.ok(result.recent_user_messages[0]?.text.endsWith("…"));
  assert.equal(result.recent_tool_calls.length, 1);
  assert.equal(result.recent_tool_calls[0]?.truncated, true);
  assert.ok(result.recent_tool_calls[0]?.name.endsWith("…"));
  assert.ok(Buffer.byteLength(result.recent_tool_calls[0]?.name || "", "utf8") <= 128);
  assert.equal((result.recent_tool_calls[0]?.arguments as any)?.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= 512, true);
}

{
  const task = {
    authored_by: "agent" as const,
    tool: "subagent",
    arguments: { task: "do not omit this constraint " + "🚧".repeat(2000) },
    truncated: false,
  };
  const result = approvalTranscript(
    [{ type: "message", message: { role: "user", content: "Keep the change scoped." } }],
    { subagentTask: task, maxTotalBytes: 180 },
  );
  assert.equal(result.recent_user_messages.length, 1);
  assert.equal(result.recent_user_messages[0]?.text, "Keep the change scoped.");
  assert.ok(
    Buffer.byteLength(JSON.stringify(result), "utf8") <= 180,
    "tight transcript budget is respected with a task present",
  );
  assert.ok(!result.subagent_task || result.subagent_task.truncated);
  assert.throws(() => approvalTranscript([], { maxTotalBytes: 1 }), /maxTotalBytes is too small/);
}

{
  const task = {
    authored_by: "agent" as const,
    tool: "subagent",
    arguments: { task: "do work" },
    truncated: false,
  };
  const result = approvalTranscript(
    [{ type: "message", message: { role: "user", content: "child's own prompt" } }],
    { subagentTask: task, includeUserMessages: false },
  );
  assert.deepEqual(result.subagent_task, task);
  assert.deepEqual(result.recent_user_messages, []);
  assert.equal(approvalTranscript(branch).subagent_task, undefined);
}

{
  const messages = Array.from({ length: 30 }, (_, index) => [
    { type: "message", message: { role: "user", content: `request-${index}` } },
    {
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "bash", arguments: { command: `step-${index}` } }],
      },
    },
  ]).flat();
  const result = approvalTranscript(messages);
  assert.deepEqual(
    result.recent_user_messages.map(({ text }) => text),
    Array.from({ length: 8 }, (_, index) => `request-${index + 22}`),
  );
  assert.deepEqual(
    result.recent_tool_calls.map(({ arguments: args }) => (args as any).command),
    Array.from({ length: 16 }, (_, index) => `step-${index + 14}`),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 24 * 1024);
}

{
  const unavailable = {
    delegated_task: "unavailable" as const,
    tool_history: "unavailable" as const,
  };
  const result = approvalTranscript(branch, {
    toolCallBranch: [],
    subagentContext: unavailable,
  });
  assert.deepEqual(result.subagent_context, unavailable);
  assert.deepEqual(result.recent_tool_calls, []);
  assert.equal(result.subagent_task, undefined);
  assert.equal(result.recent_user_messages.at(-1)?.text, "newest request");
}

console.log("approval transcript filtering and bounds checks passed");
