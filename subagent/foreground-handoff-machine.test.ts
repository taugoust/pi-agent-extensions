import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type State, type Event } from "./foreground-handoff-machine.js";
import { DetachableForegroundExecution } from "./foreground-handoff.js";

type S = State<string, string>;
type E = Event<string, string>;
const ok = { ok: true as const, result: "result" };
const failed = { ok: false as const, error: new Error("execution failed") };
const phases = ["active", "detaching", "detached", "completed"] as const;

function advance(state: S | undefined, event: E) {
  const before = structuredClone(state);
  const result = step(state, event);
  assert.deepEqual(state, before);
  assert.equal(result.accepted, true);
  if (!result.accepted) throw new Error("Unexpected rejection");
  return result;
}

test("start and every unstarted or repeated start rejection", () => {
  assert.deepEqual(advance(undefined, { kind: "start" }), {
    accepted: true,
    state: { phase: "active" },
    effects: [],
  });
  const events: E[] = [
    { kind: "request-detach" },
    { kind: "detach-success", value: "background" },
    { kind: "detach-failure" },
    { kind: "completion", settled: ok },
  ];
  for (const event of events) {
    assert.deepEqual(step(undefined, event), { accepted: false, reason: "not-started" });
  }
  for (const phase of phases) {
    assert.deepEqual(step({ phase }, { kind: "start" }), {
      accepted: false,
      reason: "already-started",
    });
  }
});

test("detach requests adopt, coalesce, replay, or return no value", () => {
  const expected = [
    { kind: "adopt" },
    { kind: "join-detach" },
    { kind: "return-detached", value: "background" },
    { kind: "return-detached", value: undefined },
  ];
  phases.forEach((phase, index) => {
    const result = advance({ phase, detachedValue: "background" }, { kind: "request-detach" });
    assert.equal(result.state.phase, phase === "active" ? "detaching" : phase);
    assert.deepEqual(result.effects, [expected[index]]);
  });
});

test("adoption success and failure and every invalid phase", () => {
  for (const settled of [undefined, ok, failed]) {
    const state: S = { phase: "detaching", settled };
    const success = advance(state, { kind: "detach-success", value: "background" });
    assert.deepEqual(success.state, { ...state, phase: "detached", detachedValue: "background" });
    assert.deepEqual(success.effects, [{ kind: "deliver-detached", value: "background" }]);
    const failure = advance(state, { kind: "detach-failure" });
    assert.deepEqual(failure.state, { ...state, phase: settled ? "completed" : "active" });
    assert.deepEqual(failure.effects, settled ? [{ kind: "deliver-completion", settled }] : []);
  }
  for (const phase of ["active", "detached", "completed"] as const) {
    for (const event of [
      { kind: "detach-success", value: "background" },
      { kind: "detach-failure" },
    ] as E[]) {
      assert.deepEqual(step({ phase }, event), { accepted: false, reason: "not-detaching" });
    }
  }
});

test("completion is withheld during adoption and never redelivered after adoption", () => {
  for (const phase of phases) {
    for (const settled of [ok, failed]) {
      const result = advance({ phase }, { kind: "completion", settled });
      assert.deepEqual(result.state, {
        phase: phase === "active" ? "completed" : phase,
        settled,
      });
      assert.deepEqual(
        result.effects,
        phase === "active" ? [{ kind: "deliver-completion", settled }] : [],
      );
      assert.deepEqual(step(result.state, { kind: "completion", settled }), {
        accepted: false,
        reason: "already-settled",
      });
    }
  }
});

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

test("shell preserves cached attempt behavior after a synchronous adoption throw", async () => {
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
  assert.equal(
    execution.detach(async () => "wrong"),
    attempt,
  );
  assert.equal(execution.detachable, true);
  finish("result");
  assert.deepEqual(await execution.waitForDecision(), { kind: "completed", result: "result" });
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
