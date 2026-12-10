import assert from "node:assert/strict";
import { test } from "node:test";
import { assertHostPrCoverage } from "./host-publication-gate.ts";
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
