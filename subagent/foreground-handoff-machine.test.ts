import assert from "node:assert/strict";
import { test } from "node:test";
import { DetachableForegroundExecution } from "./foreground-handoff.js";

test("shell coalesces adoption and withholds fast completion", async () => {
  let release!: (value: string) => void;
  const adoption = new Promise<string>((resolve) => {
    release = resolve;
  });
  const execution = new DetachableForegroundExecution<never, string, string>(async () => "result");
  let decided = false;
  void execution.waitForDecision().then(() => {
    decided = true;
  });
  const first = execution.detach(async ({ completion }) => {
    assert.equal(await completion, "result");
    return adoption;
  });
  assert.equal(
    execution.detach(async () => "wrong"),
    first,
  );
  await execution.completion;
  assert.equal(decided, false);
  release("background");
  assert.equal(await first, "background");
  assert.deepEqual(await execution.waitForDecision(), { kind: "detached", value: "background" });
  assert.equal(await execution.detach(async () => "wrong"), "background");
});

test("shell retries adoption after a synchronous adoption throw", async () => {
  let finish!: (value: string) => void;
  const execution = new DetachableForegroundExecution<never, string, string>(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const attempt = execution.detach(() => {
    throw new Error("adoption failed");
  });
  await assert.rejects(attempt);
  assert.equal(execution.detachable, true);
  assert.equal(await execution.detach(async () => "recovered"), "recovered");
  assert.equal(execution.detachable, false);
  finish("result");
  assert.deepEqual(await execution.waitForDecision(), { kind: "detached", value: "recovered" });
});

test("shell delivers withheld completion after adoption failure", async () => {
  for (const failRun of [false, true]) {
    const error = new Error("run failed");
    const execution = new DetachableForegroundExecution<never, string, string>(async () => {
      if (failRun) throw error;
      return "result";
    });
    const decision = execution.waitForDecision();
    const decisionCheck = failRun
      ? assert.rejects(decision, (reason) => reason === error)
      : decision.then((value) => assert.deepEqual(value, { kind: "completed", result: "result" }));
    await assert.rejects(
      execution.detach(async ({ completion }) => {
        await completion.catch(() => undefined);
        throw new Error("adoption failed");
      }),
    );
    await decisionCheck;
    assert.equal(execution.detachable, false);
    assert.equal(await execution.detach(async () => "wrong"), undefined);
  }
});
