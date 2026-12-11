import assert from "node:assert/strict";
import test from "node:test";
import { completedCount } from "./graph.mjs";

test("completion requires the final empty queue, not an intermediate progress count", () => {
  const progress = "606 distinct states found (606 ds/min), 203 states left on queue.\n";
  const success = "Model checking completed. No error has been found.\n";
  const final = "12,578 states generated, 4,266 distinct states found, 0 states left on queue.\n";
  assert.equal(completedCount({ status: 0, output: progress + success + final }), 4266);
  for (const result of [
    { status: 1, output: success + final },
    { status: 0, output: success + progress },
    { status: 0, output: final },
    { status: 0, output: success + final.replace("0 states left", "1 states left") },
    { status: null, output: success + final },
  ])
    assert.throws(() => completedCount(result));
});
