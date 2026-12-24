import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createLandingGate,
  landPiAutoGoal,
  parsePublishedPrUrls,
  type PiAutoLandingDeps,
} from "./pi-auto-landing.ts";

const ONE = "https://github.com/team/one/pull/11";
const TWO = "https://github.com/team/two/pull/12";

function harness(overrides: Partial<PiAutoLandingDeps> = {}, publish = `Pull request: ${ONE}\n`) {
  const calls: string[] = [];
  const lines: string[] = [];
  const registered = new Set<string>();
  const deps: PiAutoLandingDeps = {
    seal: async () => {
      calls.push("seal");
      return "draft-1";
    },
    review: async (draftId) => {
      calls.push(`review ${draftId}`);
    },
    apply: async (draftId) => {
      calls.push(`apply ${draftId}`);
    },
    publish: async (draftId) => {
      calls.push(`publish ${draftId}`);
      return publish;
    },
    registerPr: async (url) => {
      calls.push(`register ${url}`);
      const created = !registered.has(url);
      registered.add(url);
      return created;
    },
    notify: (line) => {
      lines.push(line);
    },
    ...overrides,
  };
  return { deps, calls, lines };
}

test("ready work runs seal, review, apply and publish in order with no Main step", async () => {
  const { deps, calls, lines } = harness();
  const result = await landPiAutoGoal(deps);
  assert.deepEqual(calls, [
    "seal",
    "review draft-1",
    "apply draft-1",
    "publish draft-1",
    `register ${ONE}`,
  ]);
  assert.deepEqual(result, { landed: true, prs: [ONE] });
  assert.deepEqual(lines, [`PR opened: ${ONE}`]);
});

test("each new PR gets one line, and a republish to a recorded PR gets none", async () => {
  const first = harness({}, `Pull request: ${ONE}\nPull request: ${TWO}\n`);
  await landPiAutoGoal(first.deps);
  assert.deepEqual(first.lines, [`PR opened: ${ONE}`, `PR opened: ${TWO}`]);

  const again = harness();
  await landPiAutoGoal(again.deps);
  await landPiAutoGoal(again.deps);
  assert.deepEqual(again.lines, [`PR opened: ${ONE}`]);
});

test("a failed step keeps the Goal: one actionable line, no publish and no discard", async () => {
  const { deps, calls, lines } = harness({
    apply: async () => {
      throw new Error("restricted path\nneeds approval");
    },
  });
  const result = await landPiAutoGoal(deps);
  assert.equal(result.landed, false);
  assert.equal(result.failedStep, "apply");
  assert.deepEqual(calls, ["seal", "review draft-1"]);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("restricted path needs approval"));
  assert.ok(!calls.some((call) => call.startsWith("discard")));
});

test("a failed Draft action shows pi-auto's error, not its JSON result", async () => {
  const result = JSON.stringify({
    schema_version: 1,
    status: "failed",
    final: "Exact Draft ID: draft-1\n\nDraft publish failed.",
    summary: "Pi Auto Apply notice.\npi-auto: no forge token for github.com",
  });
  const { deps, lines } = harness({
    publish: async () => {
      throw new Error(`${result}\nDraft session-1 kept.`);
    },
  });
  await landPiAutoGoal(deps);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("no forge token for github.com"));
  assert.ok(!lines[0]!.includes("{"));
});

test("a failed publish names its cause, not pi-auto's closing retry line", async () => {
  const result = JSON.stringify({
    status: "failed",
    summary: [
      "pi-auto: Applied · repo",
      "git@github.com: Permission denied (publickey).",
      "fatal: Could not read from remote repository.",
      "pi-auto: repo was applied but publication is incomplete; retry pi-auto publish",
      "pi-auto: one or more repositories could not be published; retry pi-auto publish",
    ].join("\n"),
  });
  const { deps, lines } = harness({
    publish: async () => {
      throw new Error(result);
    },
  });
  await landPiAutoGoal(deps);
  assert.ok(lines[0]!.includes("Permission denied"));
  assert.ok(!lines[0]!.includes("retry pi-auto publish"));
});

test("a publish without a PR URL is one actionable line and records nothing", async () => {
  const { deps, calls, lines } = harness({}, "pushed, no PR printed\n");
  const result = await landPiAutoGoal(deps);
  assert.equal(result.failedStep, "publish");
  assert.ok(!calls.some((call) => call.startsWith("register")));
  assert.equal(lines.length, 1);
});

test("a publish without a PR names the denial from its output", async () => {
  const output = JSON.stringify({
    status: "completed",
    summary: [
      "pi-auto: Applied · repo",
      "Push to origin denied by the user.",
      "pi-auto: one or more repositories could not be published; retry pi-auto publish",
    ].join("\n"),
  });
  const { deps, lines } = harness({}, `${output}\n`);
  const result = await landPiAutoGoal(deps);
  assert.equal(result.failedStep, "publish");
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("Push to origin denied by the user"));
});

test("an approval that stays pending does not settle the caller until answered", async () => {
  let approve!: () => void;
  const approved = new Promise<void>((resolve) => (approve = resolve));
  const { deps, calls, lines } = harness({
    publish: async (draftId) => {
      calls.push(`publish ${draftId}`);
      await approved;
      return `Pull request: ${ONE}\n`;
    },
  });
  const gate = createLandingGate();
  // The owner starts landing in the background. Main's tool call returns at once.
  let settled = false;
  assert.equal(
    gate.start("goal-1", () => landPiAutoGoal(deps).then((result) => (settled = !!result))),
    true,
  );
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false);
  assert.equal(gate.running("goal-1"), true);
  assert.deepEqual(lines, []);
  approve();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, true);
  assert.equal(gate.running("goal-1"), false);
  assert.deepEqual(lines, [`PR opened: ${ONE}`]);
});

test("a second ready signal while landing is ignored", async () => {
  const gate = createLandingGate();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => (release = resolve));
  assert.equal(
    gate.start("goal-1", () => hold),
    true,
  );
  assert.equal(
    gate.start("goal-1", async () => undefined),
    false,
  );
  assert.equal(
    gate.start("goal-2", async () => undefined),
    true,
  );
  release();
  await hold;
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(gate.running("goal-1"), false);
});

test("only well-formed PR lines from publish output are recorded, in order", () => {
  assert.deepEqual(
    parsePublishedPrUrls(
      [
        "Pushed feature.",
        `Pull request: ${ONE}`,
        `Pull request: ${ONE}`,
        "Pull request: https://example.com/not-a-pr",
        `  Pull request: ${TWO}  `,
        `Pull request: http://github.com/team/x/pull/3`,
      ].join("\n"),
    ),
    [ONE, TWO],
  );
});

test("a failed landing names its Goal, so Main can tell landings apart", async () => {
  const { deps, lines } = harness(
    { objective: "Verify the parser fix in PR 14\nMore detail" },
    "no PR printed\n",
  );
  await landPiAutoGoal(deps);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]!.includes("Verify the parser fix in PR 14"));
  assert.ok(!lines[0]!.includes("More detail"));
});
