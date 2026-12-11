import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { configurations, issueCoverage, plants, tierPlan } from "./tiers.mjs";

test("regular and deep partition all thirteen configurations without a coverage gap", () => {
  const regular = tierPlan("regular");
  const deep = tierPlan("deep");
  assert.deepEqual(deep.slices, [5]);
  assert.deepEqual(regular.slices, [0, 1, 2, 3, 4, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(
    [...regular.slices, ...deep.slices].sort((a, b) => a - b),
    configurations,
  );
  assert.equal(
    regular.slices.some((slice) => deep.slices.includes(slice)),
    false,
  );
  assert.throws(() => tierPlan("partial"), /Unknown lifecycle tier/);
});

test("all nine plants remain required in regular, and none is misreported as deep coverage", () => {
  assert.equal(plants.length, 9);
  assert.equal(new Set(plants.map(([name]) => name)).size, 9);
  assert.deepEqual(tierPlan("regular").plants, plants);
  assert.deepEqual(tierPlan("deep").plants, []);
  for (const tier of ["regular", "deep"])
    for (const [, slice] of tierPlan(tier).plants) assert.ok(tierPlan(tier).slices.includes(slice));
});

test("every expected main issue class is accounted for per tier", () => {
  const expected = JSON.parse(readFileSync(new URL("./expected.json", import.meta.url)));
  assert.deepEqual(
    issueCoverage.map(({ issue, class: kind }) => [issue, kind]).sort(),
    expected.map(({ issue, class: kind }) => [issue, kind]).sort(),
  );
  assert.deepEqual(tierPlan("regular").classes.sort(), expected.map((x) => x.class).sort());
  assert.deepEqual(tierPlan("deep").classes, ["hung-live-worker"]);
});

test("regular limits stay fixed and deep budgets six independent paired-engine runs", () => {
  const regular = tierPlan("regular");
  const deep = tierPlan("deep");
  assert.deepEqual(
    [regular.engineSeconds, regular.deadlineSeconds, regular.outerSeconds],
    [30, 420, 450],
  );
  assert.equal(deep.engineSeconds, 1200);
  assert.equal(deep.outerSeconds, 6 * deep.engineSeconds + 300);
  assert.equal(deep.deadlineSeconds + 30, deep.outerSeconds);
  assert.equal(deep.notice, false);
  assert.equal(regular.notice, true);
});
