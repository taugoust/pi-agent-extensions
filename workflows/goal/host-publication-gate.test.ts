import assert from "node:assert/strict";
import { test } from "node:test";
import { assertHostPrCoverage, verifyHostPrCompletion } from "./host-publication-gate.ts";
import { normalizeGoalPrs, prFromCheck } from "./prs.ts";

const requirements = [
  { forgeRepository: "github.com/team/one", branch: "pi-auto/one", headSha: "sha-one" },
  { forgeRepository: "github.com/team/two", branch: "pi-auto/two", headSha: "sha-two" },
];
const pr = (repo: string, branch: string, headSha: string) => ({
  ref: `${repo}#1`,
  url: `https://${repo}/pull/1`,
  branch,
  headSha,
  state: "merged" as const,
  ci: "green" as const,
  checkedAt: 1,
});

test("host completion requires exact PR coverage for every changed repository result", () => {
  assertHostPrCoverage(requirements, [
    pr("github.com/team/one", "pi-auto/one", "sha-one"),
    pr("github.com/team/two", "pi-auto/two", "sha-two"),
  ]);
  for (const missing of [
    [pr("github.com/team/one", "pi-auto/one", "sha-one")],
    [
      pr("github.com/team/one", "other-branch", "sha-one"),
      pr("github.com/team/two", "pi-auto/two", "sha-two"),
    ],
    [
      pr("github.com/team/one", "pi-auto/one", "wrong-sha"),
      pr("github.com/team/two", "pi-auto/two", "sha-two"),
    ],
  ])
    assert.throws(() => assertHostPrCoverage(requirements, missing), /not registered/);
});

test("forge-pr head field is retained as the exact source SHA", () => {
  const head = "a".repeat(40);
  const pr = prFromCheck("github.com/team/one#1", {
    pr: "https://github.com/team/one/pull/1",
    state: "open",
    verdict: "pending",
    branch: "pi-auto/one",
    head,
  });
  assert.equal(pr.headSha, head);
  assert.equal(normalizeGoalPrs([{ ...pr, headSha: "not-a-sha" }])?.length, 0);
});

test("no-change Draft completion does not invent a PR requirement", () => {
  assert.doesNotThrow(() => assertHostPrCoverage([], []));
});

test("seed PR obligations persist and output coverage uses fresh exact checks", async () => {
  const seed = { ...pr("github.com/team/independent", "prior-work", "old"), headSha: undefined };
  const output = pr("github.com/team/one", "pi-auto/one", "sha-one");
  const checked: string[] = [];
  let freshHead = "sha-one";
  let seedState = "merged";
  let seedCi = "green";
  const verify = (initialRefs = [seed.ref]) =>
    verifyHostPrCompletion(
      [requirements[0]!],
      [seed, output],
      initialRefs,
      async (previous) => ({
        pr:
          previous.ref === seed.ref
            ? { ...seed, state: seedState as any, ci: seedCi as any }
            : { ...output, headSha: freshHead },
        check: { command: `check ${previous.ref}`, verdict: "ok", at: 1 },
      }),
      async (candidate) => {
        checked.push(candidate.ref);
        if (candidate.ref === seed.ref) throw new Error("unrelated output registration");
        assert.equal(candidate.headSha, "sha-one");
      },
    );
  const result = await verify();
  assert.deepEqual(checked, [output.ref]);
  assert.equal(result.prs.length, 2);
  checked.length = 0;
  await verify([seed.ref, output.ref]);
  assert.deepEqual(checked, [output.ref], "a seeded output still needs exact host binding");
  freshHead = "stale-head";
  await assert.rejects(verify(), /not registered/);
  freshHead = "sha-one";
  seedState = "open";
  await assert.rejects(verify(), /verification is not complete/);
  seedState = "merged";
  seedCi = "failed";
  await assert.rejects(verify(), /verification is not complete/);
  seedCi = "green";
  await assert.rejects(
    verify([]),
    /unrelated output registration/,
    "legacy or later refs cannot acquire a seed exemption",
  );
});
