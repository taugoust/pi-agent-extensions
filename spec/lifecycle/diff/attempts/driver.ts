// The parent Pi for the attempts adapter: a real HeadlessForegroundManager and GuidanceBroker
// in their own process, driven over JSON lines on stdin and stdout. Killing this process is a
// real parent crash. Starting it again on the same root is a real parent restart.
//
//   node --experimental-transform-types --import <register hooks.mjs> driver.ts ROOT CWD
//
// Requests are { id, cmd, ...args }. Responses are { id, ok, value } or { id, ok: false, error }.
import { createInterface } from "node:readline";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { HeadlessForegroundManager } from "../../../../subagent/headless-foreground.ts";
import { GuidanceBroker, guidanceTarget } from "../../../../subagent/guidance.ts";
import { callTuiWorker } from "../../../../subagent/tui-worker-client.ts";

const [root, cwd] = process.argv.slice(2);
const owner = "lifecycle-diff-parent";
const notifications: any[] = [];
const guidance: any[] = [];
// Each launch or resume is one foreground tool call. Its result is the completion the parent
// receives for the attempt's first run.
const flights: Record<
  string,
  { state: string; guidance?: boolean; text?: string; error?: string }
> = {};

const broker = new GuidanceBroker(owner, join(root, "g"), (record) => {
  guidance.push(record);
});
await broker.start();
const manager: any = new HeadlessForegroundManager(
  join(root, "m"),
  () => "native",
  () => true,
  16,
  (update) => {
    notifications.push(update);
    return true;
  },
);
manager.activate(owner);

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function children() {
  return [...manager.groups.values()].flatMap((group: any) =>
    group.children.map((child: any) => ({ group, child })),
  );
}

function track(key: string, flight: Promise<any>) {
  flights[key] = { state: "pending" };
  flight.then(
    (value) => {
      flights[key] = {
        state: "resolved",
        guidance: value?.details?.guidance_waiting === true,
        text: value?.content?.[0]?.text?.slice(0, 500),
      };
    },
    (error) => {
      flights[key] = { state: "rejected", error: message(error).slice(0, 500) };
    },
  );
  return flight;
}

// Start a foreground call that only returns when its run ends. Answer as soon as the new
// attempt is recorded, or with the refusal if the call fails first.
async function startFlight(key: string, start: () => Promise<any>, found: () => any) {
  const before = new Set(children().map(({ child }) => child.childId));
  let failure: unknown;
  let done = false;
  track(key, start()).then(
    () => (done = true),
    (error) => {
      failure = error;
      done = true;
    },
  );
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const fresh = children().find(({ child }) => !before.has(child.childId) && found()(child));
    if (fresh) return { jobId: fresh.group.id, childId: fresh.child.childId };
    if (done) {
      if (failure) throw failure;
      return {};
    }
    await pause(25);
  }
  throw new Error("No attempt was recorded within 60 seconds");
}

function view(group: any, child: any) {
  return {
    jobId: group.id,
    cancelled: group.cancelled,
    taskId: child.taskId,
    childId: child.childId,
    attempt: child.attempt,
    directory: child.directory,
    status: child.status,
    started: child.started === true,
    launching: child.launching === true,
    reaped: child.reaped === true,
    workerAlive: child.workerAlive,
    error: child.error,
    report: child.report,
    outcome: child.outcome?.state ?? child.outcome?.task_outcome?.state,
  };
}

const commands: Record<string, (args: any) => Promise<any>> = {
  async launch(args) {
    return await startFlight(
      args.key,
      () =>
        manager.launch(
          { task: "Scripted lifecycle task", acceptance: ["Finish the fixture"] },
          owner,
          cwd,
        ),
      () => () => true,
    );
  },
  async resume(args) {
    return await startFlight(
      args.key,
      () =>
        manager.operation(
          { operation: "resume", task_id: args.taskId, message: "Continue the fixture" },
          owner,
        ),
      () => (child: any) => child.taskId === args.taskId,
    );
  },
  async prompt(args) {
    const result = await manager.operation(
      { operation: "prompt", job_id: args.jobId, message: "Another scripted turn" },
      owner,
    );
    return { text: result?.content?.[0]?.text?.slice(0, 300) };
  },
  async cancel(args) {
    const result = await manager.operation({ operation: "cancel", job_id: args.jobId }, owner);
    return { text: result?.content?.[0]?.text?.slice(0, 300) };
  },
  async reap(args) {
    const result = await manager.operation({ operation: "reap", job_id: args.jobId }, owner);
    return { text: result?.content?.[0]?.text?.slice(0, 300) };
  },
  async refresh() {
    await manager.refresh(owner);
    return {};
  },
  async snapshot() {
    return {
      children: children().map(({ group, child }) => view(group, child)),
      flights,
      notifications: notifications.map((update) => ({
        kind: update.kind,
        id: update.id,
        jobId: update.job_id,
        state: update.state,
        completion: update.completion === true,
      })),
      guidance: broker.list().map((record: any) => ({
        requestId: record.requestId,
        childId: record.childId,
        kind: record.input?.kind,
        status: record.status,
      })),
    };
  },
  // Answer the child's open request the way the parent would. A guidance request gets a
  // coordinator reply. A questionnaire is a human question and gets the top-level answer.
  async answer(args) {
    const record = broker
      .list()
      .find((item: any) => item.childId === args.childId && item.status === "pending");
    if (!record) throw new Error("No pending guidance request");
    if (record.input.kind === "human")
      await broker.askHuman(guidanceTarget(record), async () => ({
        kind: "questionnaire",
        cancelled: false,
        answers: [{ id: "scripted", value: "yes", wasCustom: false }],
      }));
    else
      broker.reply(guidanceTarget(record), randomBytes(8).toString("hex"), {
        kind: "guidance",
        guidance: "Scripted guidance",
      });
    return { kind: record.input.kind };
  },
  // The worker's own exit routine: seal its jobs and exit. The same request the worker sends
  // itself when its owner is gone, and the first half of an explicit reap.
  async seal(args) {
    const group = manager.groups.get(args.jobId);
    const child = group?.children[0];
    const manifest = child && manager.manifest(child);
    if (!manifest) throw new Error("No worker manifest");
    const response = await callTuiWorker(
      manifest,
      { operation: "prepare_reap" },
      { requestId: `diff-seal:${manifest.workerEpoch}`, timeoutMs: 30_000 },
    );
    if (!response.ok) throw new Error(`${response.code}: ${response.message}`);
    return {};
  },
  async shutdown() {
    await manager.shutdown(false);
    await broker.close();
    setTimeout(() => process.exit(0), 10);
    return {};
  },
};

const reply = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const request = JSON.parse(line);
  const run = commands[request.cmd];
  if (!run) {
    reply({ id: request.id, ok: false, error: `Unknown command ${request.cmd}` });
    continue;
  }
  // Commands run concurrently, like tool calls racing in a real session.
  run(request).then(
    (value) => reply({ id: request.id, ok: true, value }),
    (error) => reply({ id: request.id, ok: false, error: message(error) }),
  );
}
