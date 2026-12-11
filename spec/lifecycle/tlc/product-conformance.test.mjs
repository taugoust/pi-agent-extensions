import assert from "node:assert/strict";
import { test } from "node:test";
import { probeProductConformance } from "./product-conformance.mjs";

// Expected current main classes, not desired reference behavior. A product fix MUST fail these
// assertions until the finite main envelope and its expected counterexamples are updated together.
const facts = await probeProductConformance();

test("undecided initial receipt fences Resume while queued evidence holds it", () => {
  assert.equal(facts.receiptResumeFenced, true);
  assert.equal(facts.queuedResumeHeld, true);
});

test("old batch mismatch precedes absent-root inspection but force can audit it", () => {
  assert.equal(facts.staleBatchAbsentRootBlocked, true);
  assert.equal(facts.staleBatchForceEscapes, true);
});

test("same-content internal wake changes identity and defeats publication suppression", () => {
  assert.equal(facts.terminalNoticeChangesOnInternalWake, true);
  assert.equal(facts.terminalNoticeRenotifiesOnInternalWake, true);
  assert.equal(facts.terminalNoticeSameRunSuppressed, true);
});

test("same-runtime unallocated Start cannot Clear or ask the absence verifier", () => {
  assert.equal(facts.sameRuntimeUnallocatedStartClearBlocked, true);
  assert.equal(facts.sameRuntimeUnallocatedStartAbsenceCheckSkipped, true);
});

test("force reap reports and preserves dirty unmerged work while releasing its owner", () => {
  assert.equal(facts.ordinaryDirtyRefused, true);
  assert.equal(facts.forceReapPreservesFiles, true);
  assert.equal(facts.forceReapReportsRemaining, true);
  assert.equal(facts.forceReapReleasesOwnership, true);
});
