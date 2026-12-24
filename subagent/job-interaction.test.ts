import assert from "node:assert/strict";
import { test } from "node:test";
import { jobCompletionUpdate, type ParentJobBroker } from "../shared/background-job.ts";
import { validInteractionAnswer, validInteractionInput } from "../shared/task-interactions.ts";
import {
  answerBackgroundJob,
  cancelBrokeredJobs,
  InteractionAnswers,
  JOB_INTERACTION_RESULT_BYTES,
  pendingJobInteractions,
  requestParentJob,
  sweepBrokeredCompletions,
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

test("adopt is refused before dispatch; other actions reach the owner", async () => {
  const { broker, calls } = fakeBroker();
  const request = ownerChannel(broker);
  await requestParentJob(request, "call-4", {
    action: "cancel",
    job_id: "job-000000000000000000000001",
  });
  assert.equal(calls.at(-1)?.action, "cancel");
  await assert.rejects(
    requestParentJob(request, "call-5", { action: "adopt", pid: 1, log_path: "/x" }),
    /Ask Main to adopt it/,
  );
  // Main refuses the same action even if a worker sent it.
  const answer = await answerBackgroundJob({
    broker,
    identity,
    input: { kind: "background_job", toolCallId: "call-6", params: { action: "adopt", pid: 1 } },
  });
  assert.equal(answer.kind, "background_job");
  assert.match(String((answer as any).error), /Ask Main to adopt it/);
  assert.equal(
    calls.some((call) => call.action === "adopt"),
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

test("a retried respond reuses its stored answer and never starts a second job", async () => {
  let starts = 0;
  const broker: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute(_who, _callId, params) {
      if (params.action === "start") starts += 1;
      return { content: [{ type: "text", text: "started" }] };
    },
  };
  const answers = new InteractionAnswers();
  const input = {
    kind: "background_job" as const,
    toolCallId: "call-9",
    params: { action: "start", command: "sleep 30" },
  };
  const produce = () => answerBackgroundJob({ broker, identity, input });
  // The first respond fails, so Main retries with the same interaction ID.
  await answers.answer("interaction:1", produce);
  await answers.answer("interaction:1", produce);
  assert.equal(starts, 1);
  // Once the worker has the answer, the entry is gone and a new request runs normally.
  answers.forget("interaction:1");
  assert.equal(answers.has("interaction:1"), false);
});

test("a finished brokered job reaches its worker once, and a failed push is retried", async () => {
  const completions = [
    { jobId: "job-000000000000000000000001", state: "completed", message: "exit 0\nNo output." },
  ];
  let marked = 0;
  const broker: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute() {
      return { content: [] };
    },
    async undeliveredCompletions() {
      return completions.filter((item) => item.jobId !== "delivered");
    },
    async markCompletionDelivered() {
      marked += 1;
      completions.length = 0;
    },
  };
  const sent: unknown[] = [];
  let refuse = true;
  const send = async (update: unknown) => {
    if (refuse) throw new Error("worker busy");
    sent.push(update);
  };
  await assert.rejects(sweepBrokeredCompletions({ broker, identity, send }), /worker busy/);
  assert.equal(marked, 0, "a failed push must not mark the job delivered");
  refuse = false;
  assert.equal(await sweepBrokeredCompletions({ broker, identity, send }), 1);
  assert.equal(marked, 1);
  assert.equal(sent.length, 1);
  // A later sweep finds nothing left to announce.
  assert.equal(await sweepBrokeredCompletions({ broker, identity, send }), 0);
});

test("the worker shows a brokered completion the way it shows a local one", () => {
  assert.deepEqual(
    jobCompletionUpdate({
      jobId: "job-000000000000000000000001",
      state: "completed",
      message: "exit 0",
    }),
    {
      kind: "job",
      id: "job-000000000000000000000001",
      state: "completed",
      completion: true,
      message: "exit 0",
    },
  );
});

test("reap cancels the worker's brokered jobs and refuses without a broker", async () => {
  const broker: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute() {
      return { content: [] };
    },
    async cancelChildJobs(who) {
      assert.equal(who.childId, identity.childId);
      return 2;
    },
  };
  assert.equal(await cancelBrokeredJobs({ broker, identity }), 2);
  await assert.rejects(
    cancelBrokeredJobs({ broker: undefined, identity }),
    /Brokered jobs were not cancelled/,
  );
});

test("Main finds a worker's pending job request in its status snapshot", () => {
  const request = { kind: "background_job", action: "start", command: "sleep 1" };
  const status = {
    interactions: [
      { id: "job-1", request },
      { id: "ask-1", request: { kind: "question" } },
    ],
  };
  assert.deepEqual(
    pendingJobInteractions(status).map((item) => item.id),
    ["job-1"],
  );
});

test("a worker's job start carries the worker's pane to Main's broker", async () => {
  const seen: Array<{ action: string; pane?: string }> = [];
  const broker: ParentJobBroker = {
    protocol: 1,
    sessionId: "owner-session",
    async execute(who, _callId, params) {
      seen.push({ action: params.action, pane: who.placement?.paneId });
      return { content: [{ type: "text", text: "ok" }] };
    },
  };
  const placement = async () => ({
    socketPath: "/tmp/tmux.sock",
    sessionId: "$1",
    windowId: "@1",
    paneId: "%7",
    panePid: 42,
    paneStartToken: "42:token",
  });
  for (const params of [
    { action: "start", command: "sleep 1" },
    { action: "status", job_id: "job-000000000000000000000001" },
  ])
    await answerBackgroundJob({
      broker,
      identity,
      placement,
      input: { kind: "background_job", toolCallId: `call-${params.action}`, params },
    });
  assert.deepEqual(seen, [
    { action: "start", pane: "%7" },
    { action: "status", pane: undefined },
  ]);
});
