import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcilePendingAcceptanceAmendment } from "./acceptance-amendment-recovery-machine.ts";

const pending = {
  expectedRevision: 1,
  revision: 2,
  acceptance: ["criterion"],
  reason: "The parent narrowed the scope",
  workerEpoch: "a".repeat(32),
  attempt: 2,
  requestId: "acceptance-amend:child:2",
};
const previous = ["criterion", "drop"];
const audit = {
  revision: 2,
  previous,
  criteria: ["criterion"],
  reason: pending.reason,
  at: "2026-01-01T00:00:00.000Z",
  ownerSessionId: "parent",
  attempt: 2,
  workerEpoch: pending.workerEpoch,
  requestId: pending.requestId,
};
const evidence = (change: Record<string, unknown> = {}) => ({
  identityMatches: true,
  scopeRevision: 2,
  scopeCriteria: ["criterion"],
  audit: [audit],
  receipt: "applied" as const,
  receiptDigestMatches: true,
  ...change,
});

test("offline amendment confirmation requires exact retained audit and identity", () => {
  assert.deepEqual(reconcilePendingAcceptanceAmendment(pending, previous, "parent", evidence()), {
    decision: "confirm-applied",
    audit,
  });
  assert.equal(
    reconcilePendingAcceptanceAmendment(pending, previous, "other-parent", evidence()).decision,
    "retain-pending",
  );
  assert.equal(
    reconcilePendingAcceptanceAmendment(
      pending,
      previous,
      "parent",
      evidence({ receiptDigestMatches: false }),
    ).decision,
    "retain-pending",
  );
});

test("offline no-effect requires unchanged scope and authoritative evidence", () => {
  for (const receipt of ["absent", "intent", "failed"] as const) {
    assert.deepEqual(
      reconcilePendingAcceptanceAmendment(
        pending,
        previous,
        "parent",
        evidence({
          scopeRevision: 1,
          scopeCriteria: previous,
          audit: [],
          receipt,
        }),
      ),
      { decision: "abort-not-applied" },
    );
  }
  assert.equal(
    reconcilePendingAcceptanceAmendment(
      pending,
      previous,
      "parent",
      evidence({
        scopeRevision: 1,
        scopeCriteria: previous,
        audit: [],
        receipt: "ambiguous",
      }),
    ).decision,
    "retain-pending",
  );
  assert.equal(
    reconcilePendingAcceptanceAmendment(
      pending,
      previous,
      "parent",
      evidence({
        scopeRevision: 1,
        scopeCriteria: previous,
        audit: [{ ...audit, requestId: "other-request" }],
        receipt: "applied",
      }),
    ).decision,
    "retain-pending",
  );
});
