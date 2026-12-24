// Offline regression: goal PRs with a fake forge-pr. No network or real forge.
// Usage: node tests/goal-prs.mjs <installed pi package directory>
import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const sdk = resolve(process.argv[2]);
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": join(sdk, "dist/index.js"),
    "@earendil-works/pi-ai": join(sdk, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(sdk, "node_modules/@earendil-works/pi-tui/dist/index.js"),
    typebox: join(sdk, "node_modules/typebox/build/index.mjs"),
  },
});
const { goalStateFixture } = await import("./goal-state-fixture.mjs");
await goalStateFixture(jiti);
const { GoalRuntime } = await jiti.import("../workflows/goal/runtime.ts");
const { bindGoalMutations } = await jiti.import("../workflows/goal/mutations.ts");
const { mutateProgress } = await jiti.import("../shared/goal-progress.ts");
const { registerGoalTools } = await jiti.import("../workflows/goal/tools.ts");
const { parsePrRef, applyPrEvent, normalizeGoalPrs } = await jiti.import(
  "../workflows/goal/prs.ts",
);
const { loadGoalStateFromSession } = await jiti.import("../workflows/goal/persistence.ts");
const { completeMergedWorktree } = await jiti.import("../workflows/goal/pr-tool.ts");
const { saveOwnedWorktree, ownedWorktrees } = await jiti.import("../shared/subagent-worktrees.ts");
const { ownedWorktreeCompletionHost } = await jiti.import("../shared/worktree-completion-host.ts");
const { markWorktreeComplete } = await jiti.import("../shared/worktree-completion.ts");

// A fake forge-pr. `check` prints the verdict in $FAKE_DIR/<number>.json.
// `watch` prints the lines in $FAKE_DIR/<number>.events, then stays alive.
const fakeDir = mkdtempSync(join(tmpdir(), "goal-prs-"));
process.env.PI_CODING_AGENT_DIR = join(fakeDir, "agent");
const fakeBin = join(fakeDir, "forge-pr");
writeFileSync(
  fakeBin,
  `#!/bin/sh
cmd=$3; n=$4
case "$cmd" in
  check) cat "${fakeDir}/$n.json" ;;
  watch) echo '{"event":"watching"}'; cat "${fakeDir}/$n.events" 2>/dev/null; exec sleep 600 ;;
esac
`,
);
chmodSync(fakeBin, 0o755);
process.env.PI_FORGE_PR_BIN = fakeBin;
process.on("exit", () => rmSync(fakeDir, { recursive: true, force: true }));

function forge(number, check, events = []) {
  writeFileSync(
    join(fakeDir, `${number}.json`),
    JSON.stringify({
      pr: `https://github.com/o/r/pull/${number}`,
      title: `PR ${number}`,
      branch: `b${number}`,
      head: "a".repeat(40),
      ...check,
    }),
  );
  writeFileSync(
    join(fakeDir, `${number}.events`),
    events.map((event) => JSON.stringify(event)).join("\n") + (events.length ? "\n" : ""),
  );
}

function fixture() {
  const entries = [],
    events = new EventEmitter(),
    tools = new Map(),
    messages = [];
  const pi = {
    events: {
      emit: (...args) => events.emit(...args),
      on(name, fn) {
        events.on(name, fn);
        return () => events.off(name, fn);
      },
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    registerCommand() {},
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    on() {},
    getActiveTools: () => [
      "goal_complete",
      "goal_wait",
      "goal_blocked",
      "update_progress",
      "goal_pr",
    ],
    sendMessage(...args) {
      messages.push(args);
    },
    sendUserMessage() {},
  };
  const ctx = {
    cwd: "/unused",
    model: { id: "offline" },
    hasUI: false,
    isIdle: () => false,
    hasPendingMessages: () => false,
    managedWorktreeActivity: async () => false,
    ui: { setStatus() {}, notify() {}, confirm: async () => false },
    sessionManager: {
      getSessionId: () => "offline",
      getBranch: () => entries,
      getEntries: () => entries,
    },
  };
  const runtime = new GoalRuntime(pi);
  runtime.bindWorkflowSession(ctx.sessionManager);
  bindGoalMutations(pi, ctx, runtime, { child: false, busy: () => false });
  registerGoalTools(pi, runtime);
  const call = (name, args) =>
    tools.get(name).execute(`call-${name}`, args, undefined, undefined, ctx);
  const create = () =>
    mutateProgress(pi, ctx, {
      action: "create",
      request_id: "create",
      objective: "Ship it",
      steps: [{ text: "Do it", status: "completed" }],
    });
  return {
    runtime,
    ctx,
    entries,
    messages,
    call,
    create,
    dispose: () => runtime.prWatchers.stopAll(),
  };
}

test("blocked merged cleanup retries after restore without another PR event", async () => {
  const root = mkdtempSync(join(fakeDir, "merged-cleanup-"));
  const repo = join(root, "repo");
  const worktree = join(root, "worktree");
  mkdirSync(repo);
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  writeFileSync(join(repo, "tracked"), "fixture\n");
  git("add", ".");
  git("commit", "-m", "fixture");
  const branch = "feat/merged-cleanup";
  git("worktree", "add", "-b", branch, worktree);
  git("remote", "add", "origin", "git@github.com:o/r.git");
  const commonDir = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  const gitDir = realpathSync(
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir"], {
      cwd: worktree,
      encoding: "utf8",
    }).trim(),
  );
  const gitStat = statSync(gitDir);
  const worktreeStat = statSync(worktree);
  const taskId = `subagent-task-${"a".repeat(24)}`;
  const childId = `subagent-child-${"b".repeat(24)}`;
  const borrower = {
    ownerSessionId: "offline",
    taskId: `subagent-task-${"c".repeat(24)}`,
    childId: `subagent-child-${"d".repeat(24)}`,
    released: false,
  };
  const record = {
    version: 1,
    ownerSessionId: "offline",
    taskId,
    childId,
    title: "merged cleanup fixture",
    repo,
    commonDir,
    path: worktree,
    cwd: worktree,
    branch,
    baseCommit: git("rev-parse", "HEAD"),
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: true,
    state: "ready",
    physicalIdentity: {
      dev: String(gitStat.dev),
      ino: String(gitStat.ino),
      birthtimeMs: String(gitStat.birthtimeMs),
      fsType: String(statfsSync(gitDir).type),
      gitDir,
    },
    checkoutIdentity: {
      dev: String(worktreeStat.dev),
      ino: String(worktreeStat.ino),
      birthtimeMs: String(worktreeStat.birthtimeMs),
      fsType: String(statfsSync(worktree).type),
    },
    borrowers: [borrower],
  };
  await saveOwnedWorktree(record);
  const manualPath = join(root, "manual-worktree");
  const manualBranch = "feat/manual-cleanup";
  git("worktree", "add", "-b", manualBranch, manualPath);
  const manualGitDir = realpathSync(
    execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-dir"], {
      cwd: manualPath,
      encoding: "utf8",
    }).trim(),
  );
  const manualGitStat = statSync(manualGitDir);
  const manualPathStat = statSync(manualPath);
  const manualTaskId = `subagent-task-${"e".repeat(24)}`;
  const manualRecord = {
    ...record,
    taskId: manualTaskId,
    childId: `subagent-child-${"f".repeat(24)}`,
    path: manualPath,
    cwd: manualPath,
    branch: manualBranch,
    physicalIdentity: {
      dev: String(manualGitStat.dev),
      ino: String(manualGitStat.ino),
      birthtimeMs: String(manualGitStat.birthtimeMs),
      fsType: String(statfsSync(manualGitDir).type),
      gitDir: manualGitDir,
    },
    checkoutIdentity: {
      dev: String(manualPathStat.dev),
      ino: String(manualPathStat.ino),
      birthtimeMs: String(manualPathStat.birthtimeMs),
      fsType: String(statfsSync(manualPath).type),
    },
    borrowers: [],
  };
  await saveOwnedWorktree(manualRecord);
  const manualHost = ownedWorktreeCompletionHost(
    {
      cwd: repo,
      sessionManager: { getSessionId: () => "offline" },
      isIdle: () => true,
      hasPendingMessages: () => false,
      managedWorktreeActivity: async () => false,
    },
    async () => ({ active: false, retained: false }),
  );
  await markWorktreeComplete(manualHost, manualTaskId, "Human reviewed this tree");
  const readonlyKey = "__paeHarnessReadOnlyV1";
  const previousReadonly = globalThis[readonlyKey];
  globalThis[readonlyKey] = {
    protocol: 1,
    subagents: {
      protocol: 1,
      sessionId: "offline",
      async list() {
        return {
          protocol: 1,
          state: "available",
          sessionId: "offline",
          items: [{ taskId, childId, attempt: 1, runtimeId: null }],
          lastUpdated: new Date().toISOString(),
          stale: false,
        };
      },
      async sessionSource() {
        return {
          taskId,
          childId,
          attempt: 1,
          runtimeId: null,
          cwd: worktree,
          status: "completed",
          reaped: true,
        };
      },
    },
  };
  const readonlyService = globalThis[readonlyKey].subagents;
  try {
    const f = fixture();
    f.create();
    const pr = {
      ref: "github.com/o/r#42",
      url: "https://github.com/o/r/pull/42",
      branch,
      head: git("rev-parse", branch),
      state: "merged",
      ci: "green",
      checkedAt: Date.now(),
    };
    f.runtime.activeGoal = { ...f.runtime.activeGoal, prs: [pr] };
    f.runtime.persistGoal(f.runtime.activeGoal);
    f.ctx.cwd = "/outside/target";
    f.ctx.isIdle = () => false;
    f.ctx.hasPendingMessages = () => true;
    assert.equal(await completeMergedWorktree(f.ctx, pr), undefined);
    assert.equal(
      (await ownedWorktrees("offline")).find((row) => row.taskId === taskId).completion,
      undefined,
    );
    await completeMergedWorktree(f.ctx, pr, f.runtime.activeGoal.id);
    const original = (await ownedWorktrees("offline"))[0].completion;
    assert.equal(original.phase, "marked");
    const originalOid = original.branchOid;
    const paused = { ...f.runtime.activeGoal, status: "paused" };
    f.runtime.activeGoal = paused;
    f.runtime.persistGoal(paused);
    const [blockedRecord] = await ownedWorktrees("offline");
    await saveOwnedWorktree({
      ...blockedRecord,
      borrowers: [{ ...borrower, released: true }],
    });

    const restored = fixture();
    restored.entries.push(...f.entries);
    restored.runtime.activeGoal = loadGoalStateFromSession(restored.ctx).goal;
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    assert.ok(await import("node:fs/promises").then(({ stat }) => stat(worktree)));

    const getBranch = restored.ctx.sessionManager.getBranch;
    const goalEntry = (goal) => ({
      type: "custom",
      customType: "goal-state",
      data: { goal },
    });
    const pausedGoal = { ...restored.runtime.activeGoal, status: "active", prs: [] };
    restored.ctx.sessionManager.getBranch = () => [goalEntry(pausedGoal)];
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    restored.ctx.sessionManager.getBranch = () => [];
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    const clearedGoal = { ...pausedGoal, status: "complete", prs: [pr] };
    restored.ctx.sessionManager.getBranch = () => [goalEntry(clearedGoal), goalEntry(null)];
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    assert.ok(await import("node:fs/promises").then(({ stat }) => stat(worktree)));

    const completedA = { ...pausedGoal, status: "complete", prs: [pr] };
    const activeB = { ...completedA, id: "goal-b", status: "active", prs: [] };
    const untracked = join(worktree, "untracked-from-next-goal");
    writeFileSync(untracked, "keep this artifact\\n");
    restored.ctx.sessionManager.getBranch = () => [
      goalEntry(completedA),
      goalEntry(activeB),
      goalEntry(null),
    ];
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    const blockedAfterGoalBClear = (await ownedWorktrees("offline")).find(
      (row) => row.taskId === taskId,
    ).completion;
    assert.equal(blockedAfterGoalBClear.phase, "marked");
    rmSync(untracked);
    assert.ok(await import("node:fs/promises").then(({ stat }) => stat(worktree)));

    const completed = { ...restored.runtime.activeGoal, status: "complete" };
    restored.runtime.activeGoal = completed;
    restored.runtime.persistGoal(completed);
    restored.runtime.activeGoal = undefined;
    let permissionReads = 0;
    restored.ctx.sessionManager.getBranch = () => {
      permissionReads += 1;
      if (permissionReads === 1) return getBranch();
      return [...getBranch().slice(0, -1), goalEntry({ ...completed, status: "paused" })];
    };
    await restored.runtime.retryMergedWorktrees?.(
      restored.ctx,
      () => {},
      new AbortController().signal,
    );
    assert.ok(await import("node:fs/promises").then(({ stat }) => stat(worktree)));
    restored.ctx.sessionManager.getBranch = getBranch;
    let releaseOldInspection;
    let oldInspectionEntered;
    const enteredOldInspection = new Promise((resolve) => {
      oldInspectionEntered = resolve;
    });
    const originalList = readonlyService.list.bind(readonlyService);
    let blockNextInspection = true;
    readonlyService.list = async (...args) => {
      if (blockNextInspection) {
        blockNextInspection = false;
        oldInspectionEntered();
        await new Promise((resolve) => {
          releaseOldInspection = resolve;
        });
      }
      return originalList(...args);
    };
    const oldController = new AbortController();
    const oldFlight = restored.runtime
      .retryMergedWorktrees(
        restored.ctx,
        () => {
          if (oldController.signal.aborted) throw new Error("old session ended");
        },
        oldController.signal,
      )
      .catch(() => undefined);
    await enteredOldInspection;
    const replacement = fixture();
    replacement.entries.push(...restored.entries);
    const replacementController = new AbortController();
    const latestFlight = restored.runtime
      .retryMergedWorktrees(replacement.ctx, () => {}, replacementController.signal)
      .catch(() => undefined);
    oldController.abort();
    releaseOldInspection();
    await Promise.all([oldFlight, latestFlight]);
    for (let attempt = 0; attempt < 1000; attempt++) {
      const current = (await ownedWorktrees("offline")).find((row) => row.taskId === taskId);
      if (current?.completion?.phase === "cleaned") break;
      await delay(20);
    }
    await assert.rejects(
      import("node:fs/promises").then(({ stat }) => stat(worktree)),
      {
        code: "ENOENT",
      },
    );
    assert.equal(git("branch", "--list", branch), "");
    assert.ok(await import("node:fs/promises").then(({ stat }) => stat(manualPath)));
    const records = await ownedWorktrees("offline");
    assert.equal(records.find((row) => row.taskId === taskId).completion.branchOid, originalOid);
    assert.equal(records.find((row) => row.taskId === manualTaskId).completion.mergedPr, undefined);
    f.dispose();
    restored.dispose();
  } finally {
    if (previousReadonly === undefined) delete globalThis[readonlyKey];
    else globalThis[readonlyKey] = previousReadonly;
    rmSync(root, { recursive: true, force: true });
  }
});
test("PR references parse from refs and URLs", () => {
  assert.equal(parsePrRef("github.com/o/r#12").ref, "github.com/o/r#12");
  assert.equal(parsePrRef("https://github.com/o/r/pull/12").ref, "github.com/o/r#12");
  assert.equal(
    parsePrRef("https://gitlab.com/group/sub/repo/-/merge_requests/7").ref,
    "gitlab.com/group/sub/repo#7",
  );
  assert.throws(() => parsePrRef("not a pr"));
});

test("watch events update stored state and bad stored PRs are dropped", () => {
  const pr = { ref: "github.com/o/r#1", url: "u", state: "open", ci: "pending", checkedAt: 1 };
  assert.equal(applyPrEvent(pr, { event: "merged" }).state, "merged");
  assert.equal(applyPrEvent(pr, { event: "ci-failed" }).ci, "failed");
  assert.equal(applyPrEvent(pr, { event: "comment" }), undefined);
  const head = "a".repeat(40);
  const pushed = applyPrEvent(pr, { event: "push", head });
  assert.equal(pushed.head, head);
  assert.equal(applyPrEvent(pushed, { event: "merged" }).head, head);
  assert.equal(applyPrEvent(pushed, { event: "push" }).head, undefined);
  assert.deepEqual(normalizeGoalPrs([pr, pushed, { ref: 1 }]), [pr, pushed]);
  assert.deepEqual(normalizeGoalPrs([{ ...pr, head: "not-a-commit" }]), []);
});

test("goal_pr records a PR on the goal and survives reload", async () => {
  const f = fixture();
  f.create();
  forge(1, { verdict: "pending", state: "open" });
  const result = await f.call("goal_pr", { pr: "github.com/o/r#1" });
  assert.deepEqual(
    f.runtime.activeGoal.prs.map((pr) => [pr.ref, pr.state, pr.branch]),
    [["github.com/o/r#1", "open", "b1"]],
  );
  assert.equal(f.runtime.activeGoal.prs[0].head, "a".repeat(40));
  assert.deepEqual(
    f.runtime.activeGoal.checks.map((check) => [check.command, check.verdict]),
    [["forge-pr -R github.com/o/r check 1 --ci-green", "pending"]],
    "recording a PR runs its merge gate",
  );
  assert.equal(loadGoalStateFromSession(f.ctx).goal.prs[0].ref, "github.com/o/r#1");
  await f.call("goal_pr", { pr: "https://github.com/o/r/pull/1", remove: true });
  assert.deepEqual(f.runtime.activeGoal.prs, []);
  assert.deepEqual(f.runtime.activeGoal.checks, [], "removing a PR removes its condition");
  f.dispose();
});

test("a long goal keeps more than 20 merged PRs", async () => {
  const f = fixture();
  f.create();
  const numbers = Array.from({ length: 30 }, (_, i) => 100 + i);
  for (const number of numbers) {
    forge(number, { verdict: "ok", state: "merged", ci: "green" });
    await f.call("goal_pr", { pr: `github.com/o/r#${number}` });
  }
  const refs = numbers.map((number) => `github.com/o/r#${number}`);
  assert.deepEqual(
    f.runtime.activeGoal.prs.map((pr) => pr.ref),
    refs,
  );
  assert.deepEqual(
    loadGoalStateFromSession(f.ctx).goal.prs.map((pr) => pr.ref),
    refs,
    "merged PRs stay recorded after reload",
  );
  f.dispose();
});

test("goal_complete waits for every PR to merge with green CI", async () => {
  const f = fixture();
  f.create();
  f.runtime.beginAgentRun(f.runtime.activeGoal.id, "manual");
  forge(2, { verdict: "pending", state: "open" });
  await f.call("goal_pr", { pr: "github.com/o/r#2" });

  forge(2, { verdict: "pending", state: "open", ci: "pending" });
  let result = await f.call("goal_complete", { summary: "Verified the change and its tests" });
  assert.equal(result.details.accepted, undefined, "a refused completion is not marked accepted");
  assert.equal(f.runtime.activeGoal.status, "active");

  forge(2, { verdict: "closed", state: "closed" });
  result = await f.call("goal_complete", { summary: "Verified the change and its tests" });
  assert.equal(result.details.accepted, undefined);
  assert.equal(f.runtime.activeGoal.status, "active");

  assert.deepEqual(
    f.runtime.activeGoal.checks.map((check) => [check.command, check.verdict]),
    [["forge-pr -R github.com/o/r check 2 --ci-green", "closed"]],
    "the gate records what it ran",
  );

  forge(2, { verdict: "ok", state: "merged", ci: "green" });
  result = await f.call("goal_complete", { summary: "Verified the change and its tests" });
  assert.equal(result.details.accepted, true, "workers rely on this to prove a completion");
  f.runtime.clearCompletionStatusTimer();
  f.dispose();
});

test("completing a paused current goal waits for its PRs too", async () => {
  const f = fixture();
  f.create();
  forge(9, { verdict: "pending", state: "open", ci: "pending" });
  await f.call("goal_pr", { pr: "github.com/o/r#9" });
  const paused = { ...f.runtime.activeGoal, status: "paused" };
  f.runtime.activeGoal = paused;
  f.runtime.persistGoal(paused);
  const args = { action: "complete", summary: "Verified the change and its tests" };
  f.runtime.markGoalSeen();
  await assert.rejects(f.call("goal_manage", args));
  assert.equal(f.runtime.activeGoal.status, "paused");

  forge(9, { verdict: "ok", state: "merged", ci: "green" });
  f.runtime.markGoalSeen();
  const result = await f.call("goal_manage", args);
  f.runtime.clearCompletionStatusTimer();
  f.dispose();
});

for (const tool of ["goal_complete", "goal_manage"]) {
  for (const field of ["status", "revision", "activationId"]) {
    test(`${tool} rejects a changed ${field} during its PR gate`, async () => {
      const f = fixture();
      try {
        f.create();
        f.runtime.beginAgentRun(f.runtime.activeGoal.id, "manual");
        forge(19, { verdict: "pending", state: "open" });
        await f.call("goal_pr", { pr: "github.com/o/r#19" });
        const initialStatus = tool === "goal_manage" ? "paused" : "active";
        f.runtime.activeGoal = { ...f.runtime.activeGoal, status: initialStatus };
        f.runtime.markGoalSeen();
        const persist = f.runtime.persistGoal.bind(f.runtime);
        let changed;
        f.runtime.persistGoal = (goal) => {
          persist(goal);
          changed = {
            ...goal,
            [field]:
              field === "status"
                ? initialStatus === "active"
                  ? "paused"
                  : "active"
                : field === "revision"
                  ? goal.revision + 1
                  : "replacement-activation",
          };
          f.runtime.activeGoal = changed;
        };
        forge(19, { verdict: "ok", state: "merged", ci: "green" });
        const result = await f
          .call(tool, {
            ...(tool === "goal_manage" ? { action: "complete" } : {}),
            summary: "Verified the change and its tests",
          })
          .catch((error) => ({ error }));
        assert.ok(changed);
        assert.equal(f.runtime.activeGoal, changed, "completion preserves the changed live goal");
        assert.equal(result.details?.accepted, undefined);
        assert.equal(result.terminate, undefined);
      } finally {
        f.runtime.clearCompletionStatusTimer();
        f.dispose();
      }
    });
  }
}

test("a waiting goal watches its open PRs and wakes on their events", async () => {
  const f = fixture();
  f.create();
  f.runtime.beginAgentRun(f.runtime.activeGoal.id, "manual");
  forge(3, { verdict: "pending", state: "open" }, [
    { event: "review", state: "approved", pr: "u" },
    { event: "merged", pr: "u" },
  ]);
  await f.call("goal_pr", { pr: "github.com/o/r#3" });
  assert.deepEqual(f.runtime.prWatchers.watching(), [], "no watcher before the goal waits");

  await f.call("goal_wait", { reason: "Waiting for review and merge" });
  assert.deepEqual(f.runtime.prWatchers.watching(), ["github.com/o/r#3"]);
  const prEvents = () => f.messages.filter(([message]) => message.customType === "goal-pr-event");
  for (let i = 0; i < 50 && prEvents().length < 2; i++) await delay(20);
  assert.ok(prEvents().every(([, options]) => options.triggerTurn));
  assert.equal(f.runtime.activeGoal.prs[0].state, "merged");
  assert.deepEqual(f.runtime.prWatchers.watching(), [], "a merged PR is no longer watched");
  f.dispose();
});

test("pushes and repeated CI results don't wake the goal", async () => {
  const f = fixture();
  f.create();
  f.runtime.beginAgentRun(f.runtime.activeGoal.id, "manual");
  forge(5, { verdict: "pending", state: "open" }, [
    { event: "ci-green", pr: "u" },
    { event: "ci-green", pr: "u" },
    { event: "push", pr: "u" },
    { event: "ci-failed", pr: "u" },
  ]);
  await f.call("goal_pr", { pr: "github.com/o/r#5" });
  await f.call("goal_wait", { reason: "Waiting for CI" });
  const prEvents = () => f.messages.filter(([message]) => message.customType === "goal-pr-event");
  for (let i = 0; i < 50 && prEvents().length < 2; i++) await delay(20);
  await delay(100);
  assert.equal(prEvents().length, 2);
  assert.equal(f.runtime.activeGoal.prs[0].ci, "failed");
  f.dispose();
});

test("watchers stop when the goal stops waiting", async () => {
  const f = fixture();
  f.create();
  f.runtime.beginAgentRun(f.runtime.activeGoal.id, "manual");
  forge(4, { verdict: "pending", state: "open" });
  await f.call("goal_pr", { pr: "github.com/o/r#4" });
  await f.call("goal_wait", { reason: "Waiting for review" });
  assert.deepEqual(f.runtime.prWatchers.watching(), ["github.com/o/r#4"]);
  f.runtime.clearGoalWait(f.ctx, f.runtime.activeGoal.id, { reason: "user_input" });
  assert.deepEqual(f.runtime.prWatchers.watching(), []);
  f.dispose();
});

test("a blocked goal completes without waking when all its PRs merge green", async () => {
  const f = fixture();
  try {
    f.create();
    forge(21, { verdict: "pending", state: "open" });
    await f.call("goal_pr", { pr: "github.com/o/r#21" });
    forge(21, { verdict: "ok", state: "merged", ci: "green" }, [{ event: "merged", pr: "u" }]);
    const goalId = f.runtime.activeGoal.id;
    f.runtime.stopActiveGoal(f.ctx, {
      kind: "blocker_report",
      expectedGoalId: goalId,
      reason: "x",
    });
    for (let i = 0; i < 100 && f.runtime.activeGoal; i++) await delay(20);
    assert.equal(f.runtime.activeGoal, undefined);
    const completed = loadGoalStateFromSession(f.ctx);
    assert.equal(completed.goal, undefined);
    assert.deepEqual(f.runtime.prWatchers.watching(), []);
    assert.equal(f.messages.filter(([m]) => m.customType === "goal-pr-event").length, 0);
  } finally {
    f.runtime.clearCompletionStatusTimer();
    f.dispose();
  }
});

test("a blocked goal watches its open PRs until it is cleared", async () => {
  const f = fixture();
  try {
    f.create();
    forge(22, { verdict: "pending", state: "open" });
    await f.call("goal_pr", { pr: "github.com/o/r#22" });
    const goalId = f.runtime.activeGoal.id;
    f.runtime.stopActiveGoal(f.ctx, {
      kind: "blocker_report",
      expectedGoalId: goalId,
      reason: "x",
    });
    assert.equal(f.runtime.activeGoal.status, "blocked");
    assert.deepEqual(f.runtime.prWatchers.watching(), ["github.com/o/r#22"]);
    f.runtime.clearActiveGoal(f.ctx, "goal cleared");
    assert.deepEqual(f.runtime.prWatchers.watching(), []);
  } finally {
    f.dispose();
  }
});
