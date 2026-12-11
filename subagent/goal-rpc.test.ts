import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { test } from "node:test";
import { requestGoalWorker, serveGoalWorker, type GoalWorkerIdentity } from "./goal-rpc.ts";

test("abort signal closes an unanswered Goal RPC before the caller proceeds", async () => {
  const dir = await mkdtemp(join(tmpdir(), "goal-rpc-abort-"));
  const path = join(dir, "goal.sock");
  const server = createServer((socket) => {
    socket.on("error", () => {});
    socket.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => resolve());
  });
  const identity: GoalWorkerIdentity = {
    sessionId: "s",
    runtimeId: "r",
    taskId: "task",
    childId: "child",
    jobId: "job",
    attempt: 1,
    workerEpoch: "epoch",
  };
  const controller = new AbortController();
  let received = false;
  const accepted = new Promise<void>((resolve) => {
    server.once("connection", (socket) =>
      socket.once("data", () => {
        received = true;
        resolve();
      }),
    );
  });
  const request = requestGoalWorker(
    path,
    { token: "token", identity, request: { operation: "pause" } },
    30_000,
    controller.signal,
  );
  await accepted;
  controller.abort(new Error("force stop requested"));
  await assert.rejects(request, /force stop requested/);
  assert.equal(received, true);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
});

test(
  "independent dedicated child channels fence all execution identities " +
    "and serialize mutations",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-rpc-"));
    const identity: GoalWorkerIdentity = {
      sessionId: "s",
      runtimeId: "r",
      taskId: "t1",
      childId: "c1",
      jobId: "j1",
      attempt: 1,
      workerEpoch: "epoch1",
    };
    const second = { ...identity, taskId: "t2", childId: "c2", jobId: "j2", workerEpoch: "epoch2" };
    const token = "capability-for-isolated-test-only-123456";
    const states = [0, 0];
    let current = true;
    const servers = await Promise.all(
      [identity, second].map((id, i) =>
        serveGoalWorker({
          path: join(dir, `${i}.sock`),
          token,
          identity: id,
          isCurrent: () => current,
          async handle(input) {
            const before = states[i];
            await Promise.resolve();
            states[i] = before + 1;
            return { goal: id.taskId, value: input, revision: states[i] };
          },
        }),
      ),
    );
    try {
      const call = (i: number, id: GoalWorkerIdentity, request: unknown = "snapshot") =>
        requestGoalWorker(join(dir, `${i}.sock`), { token, identity: id, request });
      assert.deepEqual(await call(0, identity), { goal: "t1", value: "snapshot", revision: 1 });
      assert.deepEqual(await call(1, second, "🌍"), { goal: "t2", value: "🌍", revision: 1 });
      for (const key of Object.keys(identity) as Array<keyof GoalWorkerIdentity>) {
        const stale = { ...identity, [key]: key === "attempt" ? 2 : "stale" };
        await assert.rejects(call(0, stale), /Stale goal worker identity/);
      }
      await assert.rejects(call(0, second), /Stale goal worker identity/);
      await assert.rejects(
        requestGoalWorker(join(dir, "0.sock"), { token: "bad", identity, request: {} }),
        /Stale goal worker identity/,
      );
      await Promise.all(Array.from({ length: 10 }, () => call(0, identity)));
      assert.deepEqual(states, [11, 1]);
      current = false;
      await assert.rejects(call(0, identity), /Stale goal worker runtime/);
      assert.deepEqual(states, [11, 1]);
    } finally {
      await Promise.all(servers.map((s) => s.close()));
      await rm(dir, { recursive: true, force: true });
    }
  },
);
