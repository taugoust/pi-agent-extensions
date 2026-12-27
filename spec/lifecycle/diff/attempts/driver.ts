// A native parent controller driven over JSON lines. Restarting it reads the same records.
import { createInterface } from "node:readline";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { TuiNativeManager } from "../../../../subagent/tui-native.ts";
import { GuidanceBroker, guidanceTarget } from "../../../../subagent/guidance.ts";
import { callTuiWorker } from "../../../../subagent/tui-worker-client.ts";

const [root, cwd] = process.argv.slice(2);
const owner = "lifecycle-diff-parent";
const notifications: any[] = [];
const broker = new GuidanceBroker(owner, join(root, "g"));
await broker.start();
const manager: any = new TuiNativeManager(
  join(root, "m"),
  () => "native",
  () => true,
  16,
);
manager.activate(owner, (update: any) => {
  notifications.push(update);
  return true;
});
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function children() {
  return [...manager.groups.values()].flatMap((group: any) =>
    group.children.map((child: any) => ({ group, child })),
  );
}

function started(result: any) {
  return { jobId: result.details.job_id, childId: result.details.group.children[0].child_id };
}

async function view(group: any, child: any) {
  const manifest = manager.manifest(child);
  return {
    jobId: group.id,
    taskId: child.taskId,
    childId: child.childId,
    attempt: child.attempt,
    directory: child.directory,
    status: child.state,
    started: child.started,
    reaped: child.reaped === true,
    workerAlive: manifest ? !(await manager.tmux.inspect(manifest)).dead : false,
    error: child.error,
    report: child.report,
    outcome: child.lastOutcome?.state,
  };
}

async function workerOperation(jobId: string, operation: "cancel" | "prepare_reap") {
  const group = manager.groups.get(jobId);
  const manifest = manager.manifest(group.children[0]);
  const response = await callTuiWorker(manifest, { operation }, { timeoutMs: 30_000 });
  if (!response.ok) throw new Error(`${response.code}: ${response.message}`);
  return {};
}

const commands: Record<string, (args: any) => Promise<any>> = {
  async launch() {
    return started(
      await manager.launch(
        {
          task: "Scripted lifecycle task",
          acceptance: ["Finish the fixture"],
          background: true,
        },
        owner,
        cwd,
      ),
    );
  },
  async resume(args) {
    return started(
      await manager.operation(
        {
          operation: "resume",
          task_id: args.taskId,
          message: "Continue the fixture",
          background: true,
        },
        owner,
      ),
    );
  },
  async prompt(args) {
    await manager.operation(
      {
        operation: "prompt",
        child_id: manager.groups.get(args.jobId).children[0].childId,
        message: "Another scripted turn",
      },
      owner,
    );
    return {};
  },
  async cancel(args) {
    return await workerOperation(args.jobId, "cancel");
  },
  async reap(args) {
    await manager.operation({ operation: "reap", job_id: args.jobId }, owner);
    return {};
  },
  async refresh() {
    await manager.refresh(owner);
    return {};
  },
  async snapshot() {
    manager.loadRetainedGroups(owner);
    return {
      children: await Promise.all(children().map(({ group, child }) => view(group, child))),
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
      await broker.reply(guidanceTarget(record), randomBytes(8).toString("hex"), {
        kind: "guidance",
        guidance: "Scripted guidance",
      });
    return { kind: record.input.kind };
  },
  async seal(args) {
    return await workerOperation(args.jobId, "prepare_reap");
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
  run(request).then(
    (value) => reply({ id: request.id, ok: true, value }),
    (error) => reply({ id: request.id, ok: false, error: message(error) }),
  );
}
