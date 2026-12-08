import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  step,
  type Action,
  type Stage,
  type State,
  type Transport,
} from "./launch-commit-machine.ts";
import { LaunchCommitProtocol } from "./launch-commit.ts";

const stages: Stage[] = [
  "reserved",
  "locked",
  "sessionPrepared",
  "intentSaved",
  "processCreated",
  "manifestSaved",
  "nameClaimed",
  "gateReleased",
];
const actions = stages.slice(1) as Action[];
for (const transport of ["tmux", "headless"] as Transport[]) {
  const ordered: Stage[] =
    transport === "tmux"
      ? stages
      : [
          "reserved",
          "locked",
          "sessionPrepared",
          "processCreated",
          "manifestSaved",
          "nameClaimed",
          "intentSaved",
          "gateReleased",
        ];
  for (const [index, stage] of ordered.entries()) {
    test(`${transport} ${stage} authorizes only the next I/O and waits for its result`, () => {
      const state: State = { transport, stage };
      for (const target of actions) {
        assert.equal(step(state, { type: "completed", stage: target }).ok, false);
        const result = step(state, { type: "authorize", stage: target });
        assert.equal(result.ok, target === ordered[index + 1]);
        if (result.ok) {
          assert.deepEqual(result.state, { ...state, pending: target });
          for (const competing of actions) {
            assert.equal(step(result.state, { type: "authorize", stage: competing }).ok, false);
            const completed = step(result.state, { type: "completed", stage: competing });
            assert.equal(completed.ok, competing === target);
            if (completed.ok) assert.deepEqual(completed.state, { transport, stage: target });
          }
          const failed = step(result.state, { type: "failed" });
          assert.ok(failed.ok);
          assert.deepEqual(failed.state, { ...state, failed: true });
        } else {
          // The same adapter used by both real launchers must reject before I/O.
          const protocol = new LaunchCommitProtocol(transport);
          for (const prior of ordered.slice(1, index + 1) as Action[]) {
            protocol.authorize(prior);
            protocol.completed(prior);
          }
          let effects = 0;
          assert.throws(() => {
            protocol.authorize(target);
            effects++;
          });
          assert.equal(effects, 0);
        }
        assert.deepEqual(state, { transport, stage });
      }
      const failed = step(state, { type: "failed" });
      assert.ok(failed.ok);
      assert.deepEqual(failed.state, { ...state, failed: true });
      for (const target of actions) {
        assert.equal(step(failed.state, { type: "authorize", stage: target }).ok, false);
        assert.equal(step(failed.state, { type: "completed", stage: target }).ok, false);
      }
      assert.equal(step(failed.state, { type: "failed" }).ok, false);
    });
  }
}
test("adapter reports failures and never authorizes another launch stage", () => {
  const protocol = new LaunchCommitProtocol("tmux");
  protocol.authorize("locked");
  protocol.failed();
  assert.throws(() => protocol.completed("locked"));
  assert.throws(() => protocol.authorize("locked"));
});
