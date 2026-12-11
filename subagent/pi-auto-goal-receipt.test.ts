import assert from "node:assert/strict";
import { test } from "node:test";
import {
  verifyPiAutoGoalCleanup,
  verifyPiAutoGoalSeal,
  verifyPiAutoGoalStopped,
  verifyPiAutoGoalStatus,
  verifyPiAutoUnappliedDraft,
  type PiAutoRepositoryBinding,
} from "./pi-auto-goal-receipt.ts";
import type { GoalWorkerIdentity } from "./goal-rpc.ts";

const identity: GoalWorkerIdentity = {
  sessionId: "owner",
  runtimeId: "runtime",
  taskId: "task",
  childId: "child",
  jobId: "group",
  attempt: 2,
  workerEpoch: "epoch",
};
const repository: PiAutoRepositoryBinding = {
  name: "project",
  repository: "/workspace/project",
  assigned_branch: "feature",
  baseline_commit: "a".repeat(40),
  forgeRepository: "github.com/team/project",
};
const expected = {
  workerDirectory: "/state/worker",
  sessionFile: "/state/worker/session.jsonl",
  repositories: [repository],
};
function files() {
  const manifest = {
    schema_version: 1,
    binding: {
      path: "/state/worker/goal.sock",
      token: "a".repeat(64),
      entryId: "goal-id",
      backend: "pi-auto",
      identity,
    },
    model: "provider/model",
    tools: ["bash", "goal_complete"],
    repos: [repository.repository],
    session_file: expected.sessionFile,
    receipt_path: "/state/worker/pi-auto-goal-receipt.json",
  };
  const sealedRepository = {
    name: repository.name,
    repository: repository.repository,
    assigned_branch: repository.assigned_branch,
    baseline_commit: repository.baseline_commit,
    result_commit: "b".repeat(40),
  };
  const finalRepository = {
    ...sealedRepository,
    intent: "applied",
    published: false,
  };
  const status = {
    schema_version: 1,
    identity,
    entry_id: "goal-id",
    draft_id: "session-12345678-1234-4234-9234-123456789abc",
    status: "sealed",
    sealed: true,
    summary: "Draft applied through the host path.",
    lifecycle: { microvm_stopped: true, artifacts_retained: true },
    repositories: [sealedRepository],
    finalization: {
      complete: true,
      repositories: [finalRepository],
      volume_deleted: true,
      artifacts_deleted: true,
      helper_released: true,
      teardown_verified: true,
    },
  };
  return { manifest, status, sealedRepository, finalRepository };
}

test("manifest uses actual launcher schema and seal receipt binds exact host launch scope", () => {
  const { manifest, status } = files();
  assert.equal(verifyPiAutoGoalSeal(manifest, status, identity, "goal-id", expected).length, 1);
  assert.equal(
    verifyPiAutoGoalStatus(manifest, status, identity, "goal-id", expected).requiresPrs,
    true,
  );
});

test("optional coordinator prompt is pinned to its distinct private sibling path", () => {
  const { manifest, status } = files();
  assert.equal(
    verifyPiAutoGoalSeal(
      { ...manifest, system_prompt_file: "/state/worker/system-prompt.txt" },
      status,
      identity,
      "goal-id",
      expected,
    ).length,
    1,
  );
  for (const path of [
    null,
    "relative",
    "/tmp/system-prompt.txt",
    "/state/worker/../worker/system-prompt.txt",
    "/state/worker/session.jsonl",
    "/state/worker/goal.sock",
    "/state/worker/pi-auto-goal-receipt.json",
    "/state/worker/launch.lock",
    "/state/worker/log.txt",
  ]) {
    assert.throws(
      () =>
        verifyPiAutoGoalSeal(
          { ...manifest, system_prompt_file: path },
          status,
          identity,
          "goal-id",
          expected,
        ),
      /paths or trusted repository bindings changed/,
    );
  }
});

test("continued Draft receipt remains bound to its exact session ID", () => {
  const { manifest, status } = files();
  const resumedId = status.draft_id;
  const resumedManifest = { ...manifest, resume_draft_id: resumedId };
  const resumedExpected = { ...expected, resumeDraftId: resumedId };
  assert.equal(
    verifyPiAutoGoalSeal(resumedManifest, status, identity, "goal-id", resumedExpected).length,
    1,
  );
  const replaced = { ...status, draft_id: "session-87654321-4321-4321-8321-cba987654321" };
  assert.throws(
    () => verifyPiAutoGoalSeal(resumedManifest, replaced, identity, "goal-id", resumedExpected),
    /seal receipt is missing, failed, or stale/,
  );
});

test("unapplied sealed continuation requires the complete initial repository intent map", () => {
  const { manifest, status, sealedRepository } = files();
  const initial: any = structuredClone(status);
  initial.finalization = {
    complete: false,
    repositories: [{ ...sealedRepository, intent: null, published: false }],
    volume_deleted: false,
    artifacts_deleted: false,
    helper_released: false,
    teardown_verified: false,
  };
  const sealed = verifyPiAutoGoalSeal(manifest, initial, identity, "goal-id", expected);
  assert.equal(verifyPiAutoUnappliedDraft(initial, sealed), initial.draft_id);
  const failedSealed = { ...initial, status: "failed" };
  const failedReceipt = verifyPiAutoGoalSeal(
    manifest,
    failedSealed,
    identity,
    "goal-id",
    expected,
    { allowFailedSealed: true },
  );
  assert.equal(verifyPiAutoUnappliedDraft(failedSealed, failedReceipt), initial.draft_id);
  for (const patch of [
    { repositories: [] },
    { repositories: [{ ...sealedRepository, intent: "applied", published: false }] },
    { repositories: [{ ...sealedRepository, intent: null, published: true }] },
    {
      repositories: [
        { ...sealedRepository, baseline_commit: "c".repeat(40), intent: null, published: false },
      ],
    },
  ]) {
    const invalid = structuredClone(initial);
    Object.assign(invalid.finalization, patch);
    assert.throws(() => verifyPiAutoUnappliedDraft(invalid, sealed), /Pi Auto/);
  }
});

test("unchanged repositories may complete without PRs only with matching baseline proof", () => {
  const { manifest, status } = files();
  const unchanged = {
    name: repository.name,
    repository: repository.repository,
    assigned_branch: repository.assigned_branch,
    baseline_commit: repository.baseline_commit,
    result_commit: repository.baseline_commit,
  };
  const finalUnchanged = { ...unchanged, intent: "unchanged", published: false };
  status.repositories = [unchanged];
  status.finalization.repositories = [finalUnchanged];
  assert.equal(
    verifyPiAutoGoalStatus(manifest, status, identity, "goal-id", expected).requiresPrs,
    false,
  );
});

test("authenticated UI cleanup accepts discarded output but still requires teardown proof", () => {
  const { manifest, status } = files();
  status.finalization.repositories[0].intent = "discarded";
  assert.equal(
    verifyPiAutoGoalCleanup(manifest, status, identity, "goal-id", expected)[0].intent,
    "discarded",
  );
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, status, identity, "goal-id", expected),
    /discarded/,
  );
  for (const field of [
    "volume_deleted",
    "artifacts_deleted",
    "helper_released",
    "teardown_verified",
  ] as const) {
    const missing = structuredClone(status);
    missing.finalization[field] = false;
    assert.throws(
      () => verifyPiAutoGoalCleanup(manifest, missing, identity, "goal-id", expected),
      /teardown cleanup is unverified/,
    );
  }
});

test(
  "status rejects stale identity, manifest substitution, omitted repos " + "and failed cleanup",
  () => {
    const { manifest, status } = files();
    const stale = structuredClone(identity);
    stale.workerEpoch = "stale";
    assert.throws(
      () =>
        verifyPiAutoGoalStatus(
          manifest,
          { ...status, identity: stale },
          identity,
          "goal-id",
          expected,
        ),
      /stale/,
    );
    assert.throws(
      () =>
        verifyPiAutoGoalStatus(
          { ...manifest, repos: ["/workspace/other"] },
          status,
          identity,
          "goal-id",
          expected,
        ),
      /manifest repository scope changed/,
    );
    assert.throws(
      () =>
        verifyPiAutoGoalStatus(
          manifest,
          { ...status, repositories: [] },
          identity,
          "goal-id",
          expected,
        ),
      /incomplete/,
    );
    const badCleanup = structuredClone(status);
    badCleanup.finalization.helper_released = false;
    assert.throws(
      () => verifyPiAutoGoalStatus(manifest, badCleanup, identity, "goal-id", expected),
      /cleanup receipt is incomplete/,
    );
  },
);

test("failed sealed discarded outcomes pass UI cleanup only, never model completion", () => {
  const { manifest, status } = files();
  const failedDiscarded = structuredClone(status);
  failedDiscarded.status = "failed";
  failedDiscarded.finalization.repositories[0].intent = "discarded";
  const cleanup = verifyPiAutoGoalCleanup(manifest, failedDiscarded, identity, "goal-id", expected);
  assert.equal(cleanup[0]!.intent, "discarded");
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, failedDiscarded, identity, "goal-id", expected),
    /status is missing, failed, or stale/,
  );
});

test("finalization cannot substitute repo, branch, baseline or result; discard is rejected", () => {
  const { manifest, status } = files();
  for (const patch of [
    { repository: "/workspace/other" },
    { assigned_branch: "substituted" },
    { baseline_commit: "other-base" },
    { result_commit: "c".repeat(40) },
  ]) {
    const changed = structuredClone(status);
    Object.assign(changed.finalization.repositories[0], patch);
    assert.throws(
      () => verifyPiAutoGoalStatus(manifest, changed, identity, "goal-id", expected),
      new RegExp(
        "immutable repository result evidence|membership or launch baseline changed|" +
          "invalid sealed repository evidence",
      ),
    );
  }
  const discarded = structuredClone(status);
  discarded.finalization.repositories[0].intent = "discarded";
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, discarded, identity, "goal-id", expected),
    /discarded/,
  );
  const notApplied = structuredClone(status);
  notApplied.finalization.repositories[0].intent = "unchanged";
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, notApplied, identity, "goal-id", expected),
    /not applied/,
  );
});

test("pi-auto stop requires exact backend lifecycle proof, not a native host outcome", () => {
  const { manifest, status } = files();
  assert.equal(verifyPiAutoGoalStopped(manifest, status, identity, "goal-id", expected), "sealed");
  const resumable = structuredClone(status);
  resumable.finalization.complete = false;
  resumable.finalization.volume_deleted = false;
  resumable.finalization.artifacts_deleted = false;
  resumable.finalization.helper_released = false;
  resumable.finalization.teardown_verified = false;
  assert.equal(
    verifyPiAutoGoalStopped(manifest, resumable, identity, "goal-id", expected),
    "sealed",
  );
  for (const mutate of [
    (value: any) => {
      delete value.lifecycle;
    },
    (value: any) => {
      value.lifecycle.microvm_stopped = false;
    },
    (value: any) => {
      value.identity.workerEpoch = "stale";
    },
    (value: any) => {
      value.entry_id = "other";
    },
    (value: any) => {
      value.repositories[0].repository = "/workspace/other";
    },
    (value: any) => {
      value.finalization.helper_released = false;
    },
  ]) {
    const changed = structuredClone(status);
    mutate(changed);
    assert.throws(() => verifyPiAutoGoalStopped(manifest, changed, identity, "goal-id", expected));
  }
  assert.throws(() => verifyPiAutoGoalStopped(manifest, null, identity, "goal-id", expected));
});

test("failed unsealed stop needs guarded Discard and never authorizes output", () => {
  const { manifest, status } = files();
  const failed: any = structuredClone(status);
  failed.status = "failed";
  failed.sealed = false;
  failed.lifecycle = { microvm_stopped: false, artifacts_retained: false };
  failed.repositories = [{ ...repository, result_commit: null }];
  failed.finalization.repositories = [
    { ...repository, result_commit: null, intent: "discarded", published: false },
  ];
  assert.equal(
    verifyPiAutoGoalStopped(manifest, failed, identity, "goal-id", expected),
    "discarded-failure",
  );
  assert.throws(() => verifyPiAutoGoalSeal(manifest, failed, identity, "goal-id", expected));
  assert.throws(() => verifyPiAutoGoalStatus(manifest, failed, identity, "goal-id", expected));
  for (const key of [
    "complete",
    "volume_deleted",
    "artifacts_deleted",
    "helper_released",
    "teardown_verified",
  ]) {
    const partial = structuredClone(failed);
    partial.finalization[key] = false;
    assert.throws(() => verifyPiAutoGoalStopped(manifest, partial, identity, "goal-id", expected));
  }
  for (const mutate of [
    (value: any) => {
      value.repositories = [];
    },
    (value: any) => {
      value.finalization.repositories = [];
    },
    (value: any) => {
      value.repositories[0].result_commit = "b".repeat(40);
    },
    (value: any) => {
      value.finalization.repositories[0].intent = "applied";
    },
    (value: any) => {
      value.finalization.repositories[0].published = true;
    },
    (value: any) => {
      value.identity.childId = "other";
    },
  ]) {
    const changed = structuredClone(failed);
    mutate(changed);
    assert.throws(() => verifyPiAutoGoalStopped(manifest, changed, identity, "goal-id", expected));
  }
});

test("receipt rejects duplicate and missing finalization rows", () => {
  const { manifest, status } = files();
  const duplicate = structuredClone(status);
  duplicate.finalization.repositories.push(duplicate.finalization.repositories[0]);
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, duplicate, identity, "goal-id", expected),
    /incomplete/,
  );
  const omitted = structuredClone(status);
  omitted.finalization.repositories = [];
  assert.throws(
    () => verifyPiAutoGoalStatus(manifest, omitted, identity, "goal-id", expected),
    /incomplete/,
  );
});
