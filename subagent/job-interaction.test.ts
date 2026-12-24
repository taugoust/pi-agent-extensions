import assert from "node:assert/strict";
import { test } from "node:test";
import type { ParentJobBroker } from "../shared/background-job.ts";
import { validInteractionAnswer, validInteractionInput } from "../shared/task-interactions.ts";
import {
  answerBackgroundJob,
  JOB_INTERACTION_RESULT_BYTES,
  requestParentJob,
  type InteractionRequest,
} from "./job-interaction.ts";

const identity = { sessionId: "owner-session", childId: "tmux-child", cwd: "/repo" };

/** A fake Main broker that keeps its jobs in one list, tagged with the child that started them. */
function fakeBroker() {
  const jobs = new Map<string, { childId: string; command: string }>();
  const calls: Array<{ childId: string; action: string }> = [];
  const broker: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute(who, _callId, params) {
      calls.push({ childId: who.childId, action: params.action });
      if (params.action === "start") {
        const id = `job-${String(jobs.size + 1).padStart(24, "0")}`;
        jobs.set(id, { childId: who.childId, command: params.command! });
        return { content: [{ type: "text", text: `started ${id}` }], details: { job_id: id } };
      }
      if (params.action === "status" || params.action === "output")
        return { content: [{ type: "text", text: `${params.action} ${params.job_id}` }] };
      if (params.action === "cancel") return { content: [{ type: "text", text: "cancelled" }] };
      throw new Error("unexpected action");
    },
  };
  const listFor = (childId: string) =>
    [...jobs].filter(([, job]) => job.childId === childId).map(([id]) => id);
  return { broker, calls, listFor };
}

/** The worker's channel to Main: each interaction is answered by Main's answer path. */
function ownerChannel(broker: ParentJobBroker | undefined): InteractionRequest {
  return async (input) => {
    assert.equal(validInteractionInput(input), true);
    const answer = await answerBackgroundJob({ broker, identity, input });
    assert.equal(validInteractionAnswer(input, answer), true);
    return answer;
  };
}

test("tmux worker start, status and output reach the owner and list under the child", async () => {
  const { broker, calls, listFor } = fakeBroker();
  const request = ownerChannel(broker);
  const started = await requestParentJob(request, "call-1", {
    action: "start",
    command: "sleep 30",
  });
  assert.match(
    started.content[0] && (started.content[0] as any).text,
    /started job-000000000000000000000001/,
  );
  const status = await requestParentJob(request, "call-2", {
    action: "status",
    job_id: "job-000000000000000000000001",
  });
  assert.equal((status.content[0] as any).text, "status job-000000000000000000000001");
  const output = await requestParentJob(request, "call-3", {
    action: "output",
    job_id: "job-000000000000000000000001",
    lines: 5,
  });
  assert.equal((output.content[0] as any).text, "output job-000000000000000000000001");
  // Every request reached the owner's broker, tagged with the worker's identity.
  assert.deepEqual(calls, [
    { childId: "tmux-child", action: "start" },
    { childId: "tmux-child", action: "status" },
    { childId: "tmux-child", action: "output" },
  ]);
  // The job shows in the owner's list under the worker, and no other child sees it.
  assert.deepEqual(listFor("tmux-child"), ["job-000000000000000000000001"]);
  assert.deepEqual(listFor("another-child"), []);
});

test("cancel is supported and other actions are refused before dispatch", async () => {
  const { broker, calls } = fakeBroker();
  const request = ownerChannel(broker);
  await requestParentJob(request, "call-4", {
    action: "cancel",
    job_id: "job-000000000000000000000001",
  });
  assert.equal(calls.at(-1)?.action, "cancel");
  await assert.rejects(
    requestParentJob(request, "call-5", { action: "list" }),
    /may only start, status, output or cancel/,
  );
  // Main refuses the same action even if a worker sent it.
  const answer = await answerBackgroundJob({
    broker,
    identity,
    input: { kind: "background_job", toolCallId: "call-6", params: { action: "list" } },
  });
  assert.equal(answer.kind, "background_job");
  assert.match(String((answer as any).error), /may only start, status, output or cancel/);
  assert.equal(
    calls.some((call) => call.action === "list"),
    false,
  );
});

test("an unavailable broker or cancelled request reaches the worker as an error", async () => {
  const input = {
    kind: "background_job" as const,
    toolCallId: "call-7",
    params: { action: "status", job_id: "job-000000000000000000000001" },
  };
  const noBroker = await answerBackgroundJob({ broker: undefined, identity, input });
  assert.equal(validInteractionAnswer(input, noBroker), true);
  await assert.rejects(
    requestParentJob(async () => noBroker, "call-7", input.params),
    /Retry after it is active/,
  );
  const aborted = new AbortController();
  aborted.abort();
  const cancelled = await answerBackgroundJob({
    broker: fakeBroker().broker,
    identity,
    input,
    signal: aborted.signal,
  });
  await assert.rejects(
    requestParentJob(async () => cancelled, "call-7", input.params),
    /Do not relaunch automatically/,
  );
});

test("an oversized job result is replaced by an error that fits the interaction cap", async () => {
  const huge: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute() {
      return { content: [{ type: "text", text: "x".repeat(JOB_INTERACTION_RESULT_BYTES) }] };
    },
  };
  const answer = await answerBackgroundJob({
    broker: huge,
    identity,
    input: {
      kind: "background_job",
      toolCallId: "call-8",
      params: { action: "output", job_id: "job-000000000000000000000001" },
    },
  });
  assert.match(String((answer as any).error), /interaction limit/);
  assert.equal((answer as any).result, undefined);
});
