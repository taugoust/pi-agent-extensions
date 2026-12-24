import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { classifyAgentSHStartup } from "../shared/agentsh-mode.js";
import { supervisedDefaultMode } from "./backend.js";

const supervised = classifyAgentSHStartup({ PI_SUPERVISED: "1" });
const unsupervised = classifyAgentSHStartup({});

function fixture(t: { after(fn: () => void): void }) {
  const root = mkdtempSync(join(tmpdir(), "supervised-mode-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const plain = join(root, "plain");
  mkdirSync(repo);
  mkdirSync(plain);
  assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
  const saved = process.env.AGENTSH_CHILD_CAPABILITY;
  delete process.env.AGENTSH_CHILD_CAPABILITY;
  t.after(() => {
    if (saved === undefined) delete process.env.AGENTSH_CHILD_CAPABILITY;
    else process.env.AGENTSH_CHILD_CAPABILITY = saved;
  });
  return { repo, plain };
}

test("a supervised plain launch is draft in a Git repo and shared outside one", async (t) => {
  const { repo, plain } = fixture(t);
  assert.equal((await supervisedDefaultMode({ task: "x" }, supervised, repo)).mode, "draft");
  assert.equal((await supervisedDefaultMode({ task: "x" }, supervised, plain)).mode, "shared");
  const grouped = { tasks: [{ task: "a" }, { task: "b" }] };
  assert.equal((await supervisedDefaultMode(grouped, supervised, repo)).mode, "draft");
  const chained = { chain: [{ task: "a" }] };
  assert.equal((await supervisedDefaultMode(chained, supervised, plain)).mode, "shared");
});

test("worktree and verification launches keep their current path without a mode", async (t) => {
  const { repo } = fixture(t);
  const kept = [
    { task: "x", worktree: true },
    { task: "x", worktree: false },
    { task: "x", verification: [{ command: "true" }] },
    { tasks: [{ task: "a" }, { task: "b", worktree: true }] },
    { chain: [{ task: "a", verification: [] }] },
  ];
  for (const params of kept) {
    assert.equal(
      Object.hasOwn(await supervisedDefaultMode(params, supervised, repo), "mode"),
      false,
    );
  }
});

test("unsupervised, explicit, lifecycle and child launches keep their current mode", async (t) => {
  const { repo } = fixture(t);
  const task = { task: "x" };
  assert.equal(await supervisedDefaultMode(task, unsupervised, repo), task);
  assert.equal(
    (await supervisedDefaultMode({ task: "x", mode: "shared" }, supervised, repo)).mode,
    "shared",
  );
  const lifecycle = { operation: "status", job_id: "job" };
  assert.equal(await supervisedDefaultMode(lifecycle, supervised, repo), lifecycle);
  const review = { action: "review", draft_id: "session-12345678-1234-4234-9234-123456789abc" };
  assert.equal(await supervisedDefaultMode(review, supervised, repo), review);
  process.env.AGENTSH_CHILD_CAPABILITY = "child-capability";
  assert.equal(Object.hasOwn(await supervisedDefaultMode(task, supervised, repo), "mode"), false);
});
