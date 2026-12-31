import assert from "node:assert/strict";
import { registerKnownSecretValues } from "../shared/redact-command.ts";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  validateTaskOutcome,
  validateAcceptance,
  requireAcceptance,
  writeTaskOutcome,
  readTaskOutcome,
  outcomeSummary,
  normalizeOutcomeReport,
  MAX_TASK_OUTCOME_BYTES,
} from "./outcome.js";
const complete = {
  version: 1,
  state: "delivered",
  summary: "Implemented and tested",
  acceptance: [{ criterion: "test passes", status: "passed", evidence: "test.log" }],
  artifacts: [{ path: "test.log" }],
  remaining: [],
};
assert.equal(validateTaskOutcome(complete, ["test passes"]).state, "delivered");
{
  const secret = "outcome/+credential=123";
  registerKnownSecretValues([secret]);
  const input = {
    ...complete,
    state: "partial",
    summary: secret,
    remaining: [secret],
    next_action: secret,
    acceptance: [{ ...complete.acceptance[0], evidence: encodeURIComponent(secret) }],
  };
  const masked = validateTaskOutcome(input, ["test passes"]);
  assert.deepEqual(
    [masked.summary, masked.acceptance[0].evidence, masked.remaining[0], masked.next_action],
    ["***", "***", "***", "***"],
  );
  assert.deepEqual(masked.artifacts, input.artifacts);
  assert.equal(input.summary, secret);
}
const assignedCriteria = [
  "already matched criterion",
  "original criterion",
  "second original criterion",
];
const rewordedOutcome = {
  ...complete,
  acceptance: [
    { criterion: "already matched criterion", status: "passed", evidence: "test.log" },
    { criterion: "shortened criterion", status: "passed", evidence: "test.log" },
  ],
};
assert.throws(() => validateTaskOutcome(rewordedOutcome, assignedCriteria), Error);
for (const status of ["failed", "not_run"])
  assert.throws(() =>
    validateTaskOutcome(
      {
        ...complete,
        acceptance: [{ criterion: "original criterion", status, evidence: "test.log" }],
      },
      ["original criterion"],
    ),
  );
assert.throws(() => validateTaskOutcome({ ...complete, remaining: ["unfinished"] }), Error);
assert.throws(() => validateTaskOutcome({ ...complete, acceptance: [] }));
// Reworded, numbered or loosely matching criteria count as the assigned ones.
const passed = (criterion: string) => ({ criterion, status: "passed", evidence: "test.log" });
const assignedTwo = ["`todo/task.py` exposes Task", "tests pass with exit 0"];
const recorded = (acceptance: unknown[]) =>
  validateTaskOutcome({ ...complete, acceptance }, assignedTwo).acceptance.map(
    (entry) => entry.criterion,
  );
assert.deepEqual(recorded([passed("1"), passed("#2")]), assignedTwo);
assert.deepEqual(recorded([passed("todo/task.py exposes task."), passed("2")]), assignedTwo);
assert.deepEqual(recorded([passed("Task model is exposed"), passed("Suite passes")]), assignedTwo);
assert.deepEqual(recorded([passed("2"), passed("Task is exposed")]), [...assignedTwo].reverse());
assert.throws(() => recorded([passed("Task model is exposed")]), Error);
assert.throws(() => recorded([passed("1"), passed("1")]));
assert.throws(() => validateTaskOutcome({ ...complete, state: "partial" }), Error);
assert.throws(() => validateTaskOutcome({ ...complete, extra: true }), Error);
assert.throws(() => validateAcceptance([42]), Error);
assert.equal(outcomeSummary(1, undefined).state, "unreported");
for (const missing of [undefined, []]) assert.throws(() => requireAcceptance(missing), Error);
assert.deepEqual(validateAcceptance(undefined), [], "legacy criteria remain readable");
assert.deepEqual(requireAcceptance(["Test the requested behavior"]), [
  "Test the requested behavior",
]);
assert.throws(() => requireAcceptance(["same", " same "]), Error);
assert.throws(() => requireAcceptance(["  "]), Error);
const partial = {
  ...complete,
  state: "partial",
  remaining: ["Run final tests"],
  next_action: "Run tests",
  continuation: "routine",
};
assert.equal(validateTaskOutcome(partial).continuation, "routine");
for (const state of ["partial", "checkpointed"])
  assert.equal(
    validateTaskOutcome(
      {
        ...complete,
        state,
        acceptance: [{ criterion: "reworded criterion", status: "not_run" }],
        remaining: ["Continue validation"],
        next_action: "Continue validation",
      },
      ["original criterion"],
    ).state,
    state,
  );
assert.throws(() => validateTaskOutcome({ ...partial, state: "delivered" }));
// A continuation on any other outcome is dropped, not refused.
for (const state of ["blocked", "checkpointed"])
  assert.equal(Object.hasOwn(validateTaskOutcome({ ...partial, state }), "continuation"), false);
assert.throws(() => validateTaskOutcome({ ...partial, remaining: [] }), Error);
assert.throws(
  () => validateTaskOutcome({ ...partial, acceptance: [{ criterion: "test", status: "failed" }] }),
  Error,
);
assert.throws(() => validateTaskOutcome({ ...partial, continuation: "guess" }), Error);
const root = mkdtempSync(join(tmpdir(), "outcome-test-"));
try {
  const file = join(root, "outcome.json");
  assert.equal(readTaskOutcome(file), undefined);
  writeTaskOutcome(file, complete);
  assert.equal(readTaskOutcome(file)?.state, "delivered");
  writeTaskOutcome(file, {
    ...complete,
    state: "checkpointed",
    next_action: "continue from test.log",
  });
  assert.equal(readTaskOutcome(file)?.state, "checkpointed");
  const link = join(root, "link.json");
  symlinkSync(file, link);
  assert.throws(() => readTaskOutcome(link));
  writeFileSync(file, "x".repeat(MAX_TASK_OUTCOME_BYTES + 1));
  assert.throws(() => readTaskOutcome(file));
} finally {
  rmSync(root, { recursive: true, force: true });
}
// A finished report with follow-ups in remaining is accepted, with them kept in the summary.
const withFollowUps = normalizeOutcomeReport({ ...complete, remaining: ["add docs later"] });
const accepted = validateTaskOutcome(withFollowUps, ["test passes"]);
assert.equal(accepted.state, "delivered");
assert.deepEqual(accepted.remaining, []);
assert.match(accepted.summary, /add docs later/);
// Unfinished criteria still block delivery.
const failing = { ...complete, acceptance: [{ criterion: "test passes", status: "failed" }] };
assert.throws(() =>
  validateTaskOutcome(normalizeOutcomeReport({ ...failing, remaining: ["fix it"] })),
);
// Model-sized summaries and artifact lists are accepted across outcome validation.
const long = normalizeOutcomeReport({ ...complete, summary: "x".repeat(5000) });
assert.equal(validateTaskOutcome(long, ["test passes"]).summary.length, 5000);
const manyArtifacts = normalizeOutcomeReport({
  ...complete,
  artifacts: Array.from({ length: 24 }, (_, i) => `artifact-${i}.log`),
});
assert.equal(validateTaskOutcome(manyArtifacts, ["test passes"]).artifacts.length, 24);
// Plain artifact paths are accepted.
const plain = normalizeOutcomeReport({ ...complete, artifacts: ["out.txt"] });
assert.deepEqual(validateTaskOutcome(plain, ["test passes"]).artifacts, [{ path: "out.txt" }]);
// A malformed optional hash is dropped instead of refusing the report.
const badHash = normalizeOutcomeReport({ ...complete, artifacts: [{ path: "a", sha256: "abc" }] });
assert.deepEqual(validateTaskOutcome(badHash, ["test passes"]).artifacts, [{ path: "a" }]);
console.log("structured task outcome checks passed");
