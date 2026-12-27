import test from "node:test";
import assert from "node:assert/strict";
import { step, type State } from "./quiet-state-ack-machine.ts";
import type { Item } from "./quiet-state-machine.ts";

function item(key: string, revision = `r-${key}`): Item {
  return {
    key,
    revision,
    bytes: 10,
    queuedAt: 0,
    data: { kind: "job", id: key, completion: true },
  };
}
function state(pending: Item[] = []): State {
  return { pending: new Map(pending.map((value) => [value.key, value])) };
}

test("producer callback retirement is selected only for an acknowledged key", () => {
  assert.deepEqual(
    step(state(), { type: "ack-producer-acknowledged", key: "k", callbackKeys: ["k"] }).effects,
    [{ type: "invoke-producer", key: "k" }],
  );
  assert.deepEqual(
    step(state(), { type: "ack-producer-acknowledged", key: "k", callbackKeys: [] }).effects,
    [],
  );
});

test("journal proof requires matching obligation key and full-payload revision", () => {
  const pending = item("notice", "full-payload-revision");
  const prior = state([pending]);
  assert.deepEqual(
    step(prior, {
      type: "ack-logged-dispatches",
      loggedItems: [
        { ...pending, revision: "different-payload" },
        { ...pending, key: "other" },
        pending,
        { ...pending, revision: "later-other-payload" },
      ],
    }).loggedDispatches,
    [pending],
  );
});

test("older wake selection preserves pending work until its consumer settles it", () => {
  const old = item("wake", "old");
  const newest = item("wake", "new");
  const prior = state([old]);
  const consumed = step(prior, {
    type: "ack-consume-older-wakes",
    latest: new Map([[JSON.stringify(["job", "wake", "wake"]), newest]]),
  });
  assert.deepEqual(consumed.items, [old]);
  assert.equal(prior.pending.has(old.key), true);
});
