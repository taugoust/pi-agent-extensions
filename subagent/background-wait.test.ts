import assert from "node:assert/strict";

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";

import path from "node:path";

import {
  backgroundChildProgress,
  backgroundChildStatus,
  decorateChildResultIdentities,
  getFinalOutput,
  applyNativeAssistantDelta,
  validateBackgroundOperation,
  resolveSubagentProfiles,
} from "./index.js";

const jobId = "subagent-job-0123456789abcdef01234567";
const childId = "subagent-child-0123456789abcdef01234567";
const taskId = "subagent-task-0123456789abcdef01234567";
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "resume", task_id: taskId, message: "continue" }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: taskId, cwd: "/other" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: taskId, compact: "false" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "resume", task_id: "../session" }),
  Error,
);
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "tasks", limit: 20 }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "cancel", child_id: childId }));
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "cancel", job_id: jobId, child_id: childId }),
);
assert.throws(() => validateBackgroundOperation({ operation: "cancel", child_id: "bad" }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "verify", job_id: jobId }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "verify", child_id: childId }));
assert.throws(() => validateBackgroundOperation({ operation: "verify" }), Error);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "reap",
    job_id: jobId,
    force: true,
    reason: "retain failed checks",
  }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "reap", job_id: jobId, force: false }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "reap", job_id: jobId, cleanup_worktree: true }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "reap",
    job_id: jobId,
    cleanup_worktree: false,
    force: true,
    reason: "preserve",
  }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, cleanup_worktree: "true" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ task: "not reap", cleanup_worktree: true }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, force: "false" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "reap", job_id: jobId, force: true }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({ operation: "reap", job_id: jobId, force: false, reason: "no" }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({ operation: "status", job_id: jobId, force: true, reason: "no" }),
  Error,
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "profiles", agentScope: "user" }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "profiles", task: "unexpected" }),
  Error,
);
assert.throws(
  () => validateBackgroundOperation({ operation: "profiles", agentScope: "untrusted" }),
  Error,
);
assert.throws(() => validateBackgroundOperation({ operation: "list", agent: "scout" }), Error);
assert.throws(() => validateBackgroundOperation({ operation: "wait_everything" }), Error);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "prompt", child_id: childId, message: "continue" }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "prompt",
    child_id: childId,
    message: "continue",
    control_mode: "interrupt",
  }),
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "prompt",
    child_id: childId,
    message: "continue",
    job_id: jobId,
  }),
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      job_id: "../group",
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      task: "replacement",
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      unexpected: true,
    }),
  { name: "Error" },
);
// Exact reported resume misuse: consequential launch fields must not be ignored
// or interpreted as a fresh launch. The advertised correction is message.
const resumeMisuse = {
  operation: "resume",
  task_id: taskId,
  model: "provider/model:high",
  background: true,
  task: "Continue validation",
};
assert.throws(() => validateBackgroundOperation(resumeMisuse), { name: "Error" });
for (const override of [
  { agent: "scout" },
  { agentScope: "user" },
  { model: "provider/model:high" },
  { background: false },
  { task: "continue" },
  { job_id: jobId },
  { wait_for_response: true },
]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "resume", task_id: taskId, ...override }),
    Error,
  );
}
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "resume", task_id: taskId }));
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "resume",
    task_id: taskId,
    message: "Continue validation",
    compact: false,
  }),
);
assert.throws(
  () => validateBackgroundOperation({ operation: "prompt", child_id: childId, message: "" }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      control_mode: "later",
    }),
  Error,
);
assert.doesNotThrow(() =>
  validateBackgroundOperation({ operation: "result", job_id: jobId, child_id: childId }),
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "result",
      job_id: jobId,
      child: 1,
      child_id: childId,
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      wait_for_response: "false",
    }),
  Error,
);
assert.throws(
  () =>
    validateBackgroundOperation({ operation: "status", job_id: jobId, wait_for_response: false }),
  Error,
);
assert.throws(() => validateBackgroundOperation({ operation: 42 }), Error);
assert.throws(
  () =>
    validateBackgroundOperation({
      operation: "prompt",
      child_id: childId,
      message: "continue",
      control_mode: 1,
    }),
  Error,
);
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "list", limit: 50 }));
for (const limit of [0, 51, 1.5, "5", Number.NaN]) {
  assert.throws(() => validateBackgroundOperation({ operation: "list", limit }), Error);
}
assert.doesNotThrow(() =>
  validateBackgroundOperation({
    operation: "result",
    job_id: jobId,
    child: 8,
    offset: Number.MAX_SAFE_INTEGER,
    limit: 48 * 1024,
  }),
);
for (const child of [0, 9, 1.5, "1"]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, child }),
    Error,
  );
}
for (const offset of [-1, 1.5, "0", Number.POSITIVE_INFINITY]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, offset }),
    Error,
  );
}
for (const limit of [3, 48 * 1024 + 1, 4.5, "4"]) {
  assert.throws(
    () => validateBackgroundOperation({ operation: "result", job_id: jobId, limit }),
    Error,
  );
}

assert.doesNotThrow(() => validateBackgroundOperation({ operation: "yield" }));
assert.doesNotThrow(() => validateBackgroundOperation({ operation: "yield", job_id: jobId }));
assert.throws(() => validateBackgroundOperation({ operation: "yield", job_id: "../group" }), Error);
for (const operation of ["wait", "wait_group", "wait_any", "wait_all"]) {
  assert.throws(() => validateBackgroundOperation({ operation }), Error);
}
assert.throws(() => validateBackgroundOperation({ operation: "yield", wait_ms: 10 }), Error);

assert.equal(
  getFinalOutput([
    {
      role: "assistant",
      content: [
        { type: "text", text: "first " },
        { type: "thinking", thinking: "hidden" },
        { type: "text", text: "second" },
      ],
    } as any,
  ]),
  "first second",
  "final assistant output dropped a later text block",
);

const partial: any = { role: "assistant", content: [] };
for (const delta of [
  { type: "thinking_start", contentIndex: 0 },
  { type: "thinking_delta", contentIndex: 0, delta: "not displayed" },
  { type: "text_start", contentIndex: 1 },
  { type: "text_delta", contentIndex: 1, delta: "hello" },
  { type: "text_delta", contentIndex: 1, delta: " world" },
  { type: "toolcall_start", contentIndex: 3, id: "tool", toolName: "read" },
]) {
  applyNativeAssistantDelta(partial, delta);
  assert.doesNotThrow(() => getFinalOutput([partial]));
  assert(partial.content.every((part: any) => part && typeof part.type === "string"));
}
assert.equal(getFinalOutput([partial]), "hello world");
assert.equal(
  getFinalOutput([
    { role: "assistant", content: [undefined, null, { type: "text", text: "retained" }] } as any,
  ]),
  "retained",
);
for (const contentIndex of [-1, 1.5, 1000000000]) {
  assert.throws(
    () => applyNativeAssistantDelta(partial, { type: "text_delta", contentIndex }),
    Error,
  );
}

assert.equal(backgroundChildStatus({ exitCode: -1, backgroundState: "pending" }), "pending");
assert.equal(backgroundChildStatus({ exitCode: -1, backgroundState: "running" }), "running");
assert.equal(
  backgroundChildStatus({ exitCode: -1, stopReason: "aborted", backgroundState: "running" }),
  "running",
);
assert.equal(
  backgroundChildStatus({ terminal: { state: "failed" }, exitCode: 0, stopReason: "completed" }),
  "failed",
);
assert.equal(
  backgroundChildStatus({ terminal: { state: "completed" }, exitCode: 1, stopReason: "error" }),
  "completed",
);
assert.equal(backgroundChildStatus({ exitCode: 130, stopReason: "aborted" }), "cancelled");
assert.equal(backgroundChildStatus({ exitCode: 0, stopReason: "completed" }), "completed");
assert.equal(backgroundChildStatus({ exitCode: 1, stopReason: "error" }), "failed");
assert.deepEqual(
  backgroundChildProgress(
    {
      results: [
        { label: "task 2", exitCode: 0 },
        { label: "task 1", exitCode: -1 },
      ],
    },
    [{ label: "task 1" }, { label: "task 2" }],
  ).map((child) => [child.child, child.label, child.status]),
  [
    [2, "task 2", "completed"],
    [1, "task 1", "running"],
  ],
);
const preIdentityProgress = backgroundChildProgress(
  { results: [{ child: 1, label: "subagent", exitCode: -1 }] },
  [{ label: "subagent" }],
);
assert.equal(
  Object.hasOwn(preIdentityProgress[0], "childId"),
  false,
  "pre-identity progress fabricated a child identity",
);

const ordinalChildren = [
  { child: 1, childId: "subagent-child-111111111111111111111111", label: "worker", task: "same" },
  { child: 2, childId: "subagent-child-222222222222222222222222", label: "worker", task: "same" },
];
const ordinalDetails: any = decorateChildResultIdentities(
  {
    results: [
      { index: 1, label: "worker", task: "same" },
      { index: 0, label: "worker", task: "same" },
    ],
  },
  ordinalChildren,
);
assert.deepEqual(
  ordinalDetails.results.map((result: any) => [result.child, result.child_id]),
  [
    [2, ordinalChildren[1].childId],
    [1, ordinalChildren[0].childId],
  ],
);
assert.throws(
  () =>
    decorateChildResultIdentities(
      {
        results: [
          { label: "worker", task: "same" },
          { label: "worker", task: "same" },
        ],
      },
      ordinalChildren,
      true,
    ),
  Error,
);
assert.throws(
  () =>
    decorateChildResultIdentities({ results: [{ child: 1 }, { child: 1 }] }, ordinalChildren, true),
  Error,
);
assert.throws(
  () => decorateChildResultIdentities({ results: [{ index: null }] }, ordinalChildren, true),
  Error,
);
assert.throws(
  () =>
    decorateChildResultIdentities(
      {
        results: [{ child: 2, child_id: ordinalChildren[0].childId }],
      },
      ordinalChildren,
      true,
    ),
  Error,
);

async function profileContractCheck() {
  const root = await mkdtemp(path.join(os.tmpdir(), "subagent-profile-contract-"));
  try {
    const agents = path.join(root, "agents");
    await mkdir(agents);
    await writeFile(
      path.join(agents, "fixture.md"),
      "---\nname: fixture\ndescription: Contract fixture\nmodel: fixture-model\nthinking: high\n" +
        "tools: read, bash\ncleanupWorktreesOnReap: true\n---\nPROFILE_INSTRUCTIONS\n",
    );
    const ctx = { cwd: root, isProjectTrusted: () => false };
    const task = {
      agent: "fixture",
      task: "Inspect",
      acceptance: ["Concrete acceptance"],
      systemPrompt: "EXPLICIT_EXTRA",
      tools: ["read"],
    };
    for (const kind of ["tasks", "chain"]) {
      const resolved = await resolveSubagentProfiles(
        { [kind]: [task], agentScope: "user", background: true },
        ctx,
        root,
      );
      assert.equal(
        "agentScope" in resolved,
        false,
        "profile scope must not leak to backend adapters",
      );
      const item = resolved[kind][0];
      assert.equal("agent" in item, false);
      assert.equal("agentScope" in item, false);
      assert.equal(item.model, "fixture-model:high");
      assert.deepEqual(item.tools, ["read"]);
      assert.match(item.systemPrompt, /PROFILE_INSTRUCTIONS[\s\S]*EXPLICIT_EXTRA/);
      assert.equal(item.cleanupWorktreesOnReap, true);
      assert.deepEqual(
        item.acceptance,
        task.acceptance,
        "profiles do not supply or replace acceptance",
      );
    }
    await assert.rejects(
      resolveSubagentProfiles({ tasks: [task], agent: "fixture" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ task: "Plain", agentScope: "user" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ ...task, agentScope: "project" }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles({ action: "review", agent: "fixture" }, ctx, root),
      Error,
    );
    assert.equal(
      (await resolveSubagentProfiles({ task: "Plain" }, ctx, root)).cleanupWorktreesOnReap,
      false,
    );
    assert.equal(
      (await resolveSubagentProfiles({ agent: "coordinator", task: "Coordinate" }, ctx, root))
        .cleanupWorktreesOnReap,
      true,
    );
    await assert.rejects(
      resolveSubagentProfiles({ task: "forged", cleanupWorktreesOnReap: true }, ctx, root),
      Error,
    );
    await assert.rejects(
      resolveSubagentProfiles(
        { tasks: [{ task: "forged", cleanupWorktreesOnReap: true }] },
        ctx,
        root,
      ),
      Error,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
await profileContractCheck();

console.log("background subagent yield API checks passed");
