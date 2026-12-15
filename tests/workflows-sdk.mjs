import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm, access } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
const suite = await mkdtemp(join(tmpdir(), "workflows-sdk-")),
  oldDir = process.env.PI_CODING_AGENT_DIR,
  oldHome = process.env.HOME,
  oldFetch = globalThis.fetch;
process.env.HOME = suite;
process.env.PI_CODING_AGENT_DIR = join(suite, "agent");
let network = 0;
globalThis.fetch = async () => {
  network++;
  throw Error("HTTP forbidden in deterministic workflow tests");
};
const { createJiti } = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"))(
  "jiti",
);
const sdk = await import("@earendil-works/pi-coding-agent");
// Goal notifications render with Pi's theme.
sdk.initTheme("dark", false);
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
const jiti = createJiti(import.meta.url),
  { default: workflows } = await jiti.import("../workflows/index.ts");
const { createWorktreeSettingsRuntime } = await jiti.import("../workflows/worktree/settings.ts");
const { provisionWorktrees, releaseWorktree, ownedWorktrees } = await jiti.import(
  "../shared/subagent-worktrees.ts",
);
after(async () => {
  globalThis.fetch = oldFetch;
  if (oldDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = oldDir;
  if (oldHome === undefined) delete process.env.HOME;
  else process.env.HOME = oldHome;
  await rm(suite, { recursive: true, force: true });
});
const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
async function until(read, predicate, label) {
  const deadline = Date.now() + 10000;
  let last;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await delay(10);
  }
  throw Error(`Timed out: ${label}: ${JSON.stringify(last)}`);
}
async function fixture(mode = "text", existing) {
  const root = existing?.root ?? (await mkdtemp(join(suite, "case-"))),
    cwd = join(root, "repo"),
    agentDir = join(root, "agent");
  if (!existing) {
    await mkdir(cwd);
    await mkdir(agentDir);
    git(cwd, "init", "--template=", "--initial-branch=main");
    git(cwd, "config", "core.hooksPath", "/dev/null");
    git(cwd, "config", "user.name", "Workflow test");
    git(cwd, "config", "user.email", "test@example.invalid");
    await writeFile(join(cwd, "seed.txt"), "fixture\n");
    await writeFile(join(cwd, ".gitignore"), "ignored*\n");
    git(cwd, "add", ".");
    git(cwd, "-c", "commit.gpgsign=false", "commit", "-m", "Fixture");
  }
  const goalSettingsPath = join(agentDir, "goal.json"),
    worktreeSettingsPath = join(agentDir, "worktree.json");
  await writeFile(
    goalSettingsPath,
    JSON.stringify({
      continuationLimits: { automaticTurns: 3, noProgressTurns: 2 },
      rpc: { enabled: false },
    }),
  );
  await writeFile(worktreeSettingsPath, JSON.stringify({ worktreeRoot: join(root, "trees") }));
  const runtime = await sdk.ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: null,
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const settings = sdk.SettingsManager.inMemory({
    defaultProvider: "openai",
    defaultModel: "gpt-6-luna",
    defaultThinkingLevel: "low",
    compaction: { enabled: false },
    retry: { enabled: false },
  });
  const calls = [],
    errors = [];
  let session, release, extensionApi;
  const factory = (pi) => {
    extensionApi = pi;
    pi.registerProvider("openai", {
      api: "openai-responses",
      apiKey: "fake-workflow-key",
      baseUrl: "https://example.invalid",
      streamSimple: (model, context, options) => {
        const stream = createAssistantMessageEventStream();
        calls.push({ model, context, options });
        const goal = session.sessionManager
          .getBranch()
          .findLast((e) => e.type === "custom" && e.customType === "goal-state")?.data?.goal;
        const response = {
          role: "assistant",
          api: "openai-responses",
          provider: "openai",
          model: model.id,
          timestamp: Date.now(),
          stopReason: "stop",
          content: [
            {
              type: "text",
              text: mode === "repeat" ? "same progress" : `Progress ${calls.length}`,
            },
          ],
          usage: {
            input: 10,
            output: 10,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 20,
            cost: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              total: 0,
            },
          },
        };
        if (mode === "complete") {
          response.stopReason = "toolUse";
          response.content = [
            {
              type: "toolCall",
              id: randomUUID(),
              name: "goal_complete",
              arguments: {
                summary: "Verified the requested deterministic fixture outcome.",
              },
            },
          ];
        }
        if (mode === "wait") {
          response.stopReason = "toolUse";
          // goal_wait needs a visible reply in the same assistant message.
          response.content = [
            { type: "text", text: "Waiting for the test to wake this goal." },
            {
              type: "toolCall",
              id: randomUUID(),
              name: "goal_wait",
              arguments: { reason: "Waiting for explicit test wake" },
            },
          ];
        }
        if (calls.length > 8) {
          response.stopReason = "error";
          response.errorMessage = "Fixture runaway guard";
        }
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          if (response.stopReason === "error" || response.stopReason === "aborted")
            stream.push({
              type: "error",
              reason: response.stopReason,
              error: response,
            });
          else
            stream.push({
              type: "done",
              reason: response.stopReason,
              message: response,
            });
          stream.end(response);
        };
        options.signal?.addEventListener(
          "abort",
          () => {
            response.stopReason = "aborted";
            finish();
          },
          { once: true },
        );
        if (mode === "hold") release = finish;
        else queueMicrotask(finish);
        return stream;
      },
    });
    workflows(pi, {
      goalSettingsPath,
      worktreeSettings: createWorktreeSettingsRuntime({
        path: worktreeSettingsPath,
      }),
    });
  };
  const loader = new sdk.DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [factory],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, [], "SDK fixture extensions must load");
  ({ session } = await sdk.createAgentSession({
    cwd,
    agentDir,
    modelRuntime: runtime,
    settingsManager: settings,
    resourceLoader: loader,
    sessionManager:
      existing?.sessionManager ??
      (existing?.sessionFile
        ? sdk.SessionManager.open(existing.sessionFile)
        : sdk.SessionManager.create(cwd, join(root, "sessions"))),
    noTools: "builtin",
  }));
  const owner = new sdk.AgentSessionRuntime(
    session,
    {
      cwd,
      agentDir,
      modelRuntime: runtime,
      settingsManager: settings,
      resourceLoader: loader,
      diagnostics: [],
    },
    async () => {
      throw Error("Unexpected session replacement");
    },
  );
  await session.bindExtensions({ onError: (error) => errors.push(error) });
  assert.deepEqual(errors, []);
  const selectedModel = runtime.getModel("openai", "gpt-6-luna");
  assert.ok(selectedModel);
  await session.setModel(selectedModel);
  const service = globalThis.__paeWorkflowsV1;
  assert.ok(service);
  const snapshot = () =>
    service.handle({
      operation: "snapshot",
      sessionId: service.sessionId,
      serviceEpoch: service.serviceEpoch,
    });
  const request = (fields) => ({
    sessionId: service.sessionId,
    serviceEpoch: service.serviceEpoch,
    requestId: randomUUID(),
    ...fields,
  });
  const start = async (action, fields = {}) =>
    service.handle(
      request({
        operation: "start",
        action,
        expectedGoalId: (await snapshot()).goal?.id ?? null,
        ...fields,
      }),
    );
  const dialog = () => until(snapshot, (s) => !!s.dialog, "dialog");
  // This chat's Goal starts with /goal, as a user would. The Work tab can only pause,
  // resume, edit or clear it. The command run is not awaited: it lasts the whole Goal turn.
  const goal = (objective, tokenBudget) => {
    const run = session.prompt(`/goal --tokens ${tokenBudget} ${objective}`);
    run.catch(() => {});
    return run;
  };
  // confirmLoss sends the shown removal preview's fingerprint, as a client does.
  const answer = async (value, { confirmLoss = false } = {}) => {
    const s = await dialog();
    return service.handle(
      request({
        operation: "send",
        operationId: s.dialog.operationId,
        dialogId: s.dialog.id,
        value,
        ...(confirmLoss ? { confirmedLoss: s.worktreeRemovalPreview.lossFingerprint } : {}),
      }),
    );
  };
  return {
    root,
    cwd,
    sessionFile: session.sessionManager.getSessionFile(),
    runtime,
    session,
    owner,
    service,
    snapshot,
    request,
    start,
    goal,
    dialog,
    answer,
    calls,
    errors,
    release: () => release?.(),
    setMode: (value) => {
      mode = value;
    },
    sendCustom: (message, options) => extensionApi.sendMessage(message, options),
    async dispose() {
      await owner.dispose();
      await rm(root, { recursive: true, force: true });
    },
  };
}
test(
  "copied Git flows create at approved OID, refuse dirty/removal races, preserve branches, " +
    "and never switch the caller session",
  async () => {
    const f = await fixture();
    try {
      const initial = f.session.sessionManager.getSessionId(),
        target = join(f.root, "trees", "native"),
        head = git(f.cwd, "rev-parse", "HEAD");
      await f.start("worktree.add");
      await f.answer("feature/native");
      await f.answer("");
      await f.answer(target);
      const preview = await f.dialog();
      assert.equal(preview.dialog.kind, "confirm");
      assert.match(preview.dialog.message, new RegExp(head));
      await f.answer(true);
      await until(
        f.snapshot,
        (s) => !s.busy && s.worktrees.some((t) => t.path === target),
        "created tree",
      );
      assert.equal(git(target, "rev-parse", "HEAD"), head);
      assert.equal(
        (await f.snapshot()).worktrees.find((t) => t.path === target).createdInSession,
        true,
      );
      assert.equal(f.session.sessionManager.getSessionId(), initial);
      assert.equal(f.calls.length, 0);
      await writeFile(join(target, "untracked.txt"), "must survive");
      await f.start("worktree.remove");
      let select = await f.dialog();
      await f.answer(select.dialog.options.find((o) => o.includes(target)));
      // Dirty removal shows the files it would lose; declining keeps them.
      const dirty = await f.dialog();
      assert.equal(dirty.dialog.kind, "confirm");
      assert.match(dirty.dialog.message, /untracked\.txt/);
      await f.answer(false);
      await until(f.snapshot, (s) => !s.busy, "declined dirty removal");
      await access(join(target, "untracked.txt"));
      await rm(join(target, "untracked.txt"));
      await writeFile(join(target, "ignored.txt"), "approved only explicitly");
      await f.start("worktree.remove");
      select = await f.dialog();
      await f.answer(select.dialog.options.find((o) => o.includes(target)));
      const removal = await f.dialog();
      assert.match(removal.dialog.message, /ignored.txt/);
      await writeFile(join(target, "ignored-new.txt"), "changed after preview");
      await f.answer(true, { confirmLoss: true });
      // Data that changed after confirmation is shown again instead of being deleted.
      const repreview = await f.dialog();
      assert.notEqual(repreview.dialog.id, removal.dialog.id);
      assert.match(repreview.dialog.message, /ignored-new\.txt/);
      await f.answer(false);
      await until(f.snapshot, (s) => !s.busy, "declined re-preview");
      await access(join(target, "ignored-new.txt"));
      await f.start("worktree.remove");
      select = await f.dialog();
      await f.answer(select.dialog.options.find((o) => o.includes(target)));
      await f.dialog();
      await f.answer(true, { confirmLoss: true });
      await until(
        f.snapshot,
        (s) => !s.busy && !s.worktrees.some((t) => t.path === target),
        "removed tree",
      );
      await assert.rejects(access(target));
      assert.ok(git(f.cwd, "show-ref", "refs/heads/feature/native"));
      assert.equal(network, 0);
    } finally {
      await f.dispose();
    }
  },
);
test("cached worktree inventories refresh silently, including empty inventories", async () => {
  const f = await fixture();
  const now = Date.now;
  try {
    const initial = await f.snapshot();
    assert.equal(initial.worktreeLoading, true, "first inventory may show loading");
    const ready = await until(f.snapshot, (s) => !s.worktreeLoading, "first inventory");
    assert.deepEqual(ready.worktrees, [], "fixture has no additional worktrees");
    Date.now = () => now() + 6000;
    const refreshing = await f.snapshot();
    assert.equal(refreshing.worktreeLoading, false, "background refresh must not hide the toggle");
    assert.deepEqual(refreshing.worktrees, ready.worktrees, "cached results remain available");
  } finally {
    Date.now = now;
    await f.dispose();
  }
});
test(
  "session-created worktree ownership survives reload, commits and branch renames but not " +
    "path recreation",
  async () => {
    const f = await fixture();
    let reopened, forked;
    try {
      const target = join(f.root, "trees", "durable");
      f.session.sessionManager.appendMessage({
        role: "user",
        content: "Persist worktree ownership fixture",
        timestamp: Date.now(),
      });
      await f.start("worktree.add");
      await f.answer("feature/durable");
      await f.answer("");
      await f.answer(target);
      await f.answer(true);
      await until(
        f.snapshot,
        (s) => !s.busy && s.worktrees.some((row) => row.path === target && row.createdInSession),
        "owned worktree",
      );
      git(target, "config", "user.name", "Workflow test");
      git(target, "config", "user.email", "test@example.invalid");
      await writeFile(join(target, "later.txt"), "normal commit\n");
      git(target, "add", "later.txt");
      git(target, "-c", "commit.gpgsign=false", "commit", "-m", "Later commit");
      git(target, "branch", "-m", "feature/renamed");
      await f.owner.dispose();
      reopened = await fixture("text", { root: f.root, sessionFile: f.sessionFile });
      let inventory = await until(
        reopened.snapshot,
        (s) => s.worktrees.some((item) => item.path === target),
        "reloaded inventory",
      );
      let row = inventory.worktrees.find((item) => item.path === target);
      assert.equal(row.createdInSession, true);
      assert.equal(row.branch, "feature/renamed");
      const createdEntry = reopened.session.sessionManager
        .getEntries()
        .find(
          (entry) => entry.type === "custom" && entry.customType === "workflow-worktree-created",
        );
      const forkManager = sdk.SessionManager.create(f.cwd, join(f.root, "fork-sessions"));
      forkManager.appendCustomEntry("workflow-worktree-created", createdEntry.data);
      forked = await fixture("text", { root: f.root, sessionManager: forkManager });
      assert.notEqual(
        forked.session.sessionManager.getSessionId(),
        reopened.session.sessionManager.getSessionId(),
      );
      const forkSnapshot = await until(
        forked.snapshot,
        (s) => s.worktrees.some((item) => item.path === target),
        "forked inventory",
      );
      assert.equal(
        forkSnapshot.worktrees.find((item) => item.path === target).createdInSession,
        false,
      );
      await forked.owner.dispose();
      forked = undefined;
      await reopened.owner.dispose();
      reopened = undefined;
      git(f.cwd, "worktree", "remove", "--force", target);
      git(f.cwd, "worktree", "add", "-b", "feature/recreated", target, "HEAD");
      reopened = await fixture("text", { root: f.root, sessionFile: f.sessionFile });
      inventory = await until(
        reopened.snapshot,
        (s) => s.worktrees.some((item) => item.path === target),
        "recreated inventory",
      );
      row = inventory.worktrees.find((item) => item.path === target);
      assert.equal(row.createdInSession, false);
    } finally {
      if (forked) await forked.owner.dispose();
      if (reopened) await reopened.dispose();
      else await rm(f.root, { recursive: true, force: true });
    }
  },
);
test(
  "Goal inventory projects authenticated coordinator descendants across repositories without " +
    "changing direct-session scope or removal ownership",
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR,
      previousState = process.env.PI_TUI_WORKER_STATE_ROOT;
    const previousExecutor = globalThis.__paeDelegatedGoalExecutorV1;
    process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
    // Worker control sockets must fit the Unix socket path limit, so keep this root short.
    const stateRoot = await mkdtemp(join(tmpdir(), "pi-tui-"));
    process.env.PI_TUI_WORKER_STATE_ROOT = stateRoot;
    const { TuiWorkerStore, atomicPrivateJson } = await jiti.import(
      "../subagent/tui-worker-store.ts",
    );
    try {
      const rootSession = f.session.sessionManager.getSessionId(),
        coordinatorSession = randomUUID();
      const id = randomUUID().replaceAll("-", "").slice(0, 24),
        taskId = `subagent-task-${id}`,
        childId = `subagent-child-${id}`,
        jobId = `subagent-job-${id}`;
      globalThis.__paeDelegatedGoalExecutorV1 = {
        protocol: 1,
        sessionId: rootSession,
        executionAvailable: () => true,
        async start() {
          return { taskId, childId, jobId, attempt: 1 };
        },
        async pause() {},
        async resume() {},
      };
      let s = await f.start("goals.create", {
        expectedGoalId: null,
        objective: "Group authoritative worktrees",
      });
      const entry = s.delegatedGoals.entries.at(-1);
      await f.start("goals.start", {
        expectedGoalId: entry.id,
        expectedEntryRevision: entry.revision,
      });
      await f.answer(true);
      await until(
        f.snapshot,
        (value) =>
          value.delegatedGoals.entries.some((e) => e.id === entry.id && e.child?.taskId === taskId),
        "coordinator linked",
      );
      const directory = join(process.env.PI_TUI_WORKER_STATE_ROOT, "workers", id),
        store = new TuiWorkerStore(directory, true),
        nonce = id.padStart(64, "0");
      const manifest = {
        protocol: 1,
        ownerSessionId: rootSession,
        taskId,
        childId,
        groupId: jobId,
        runtimeId: "runtime",
        attempt: 1,
        workerEpoch: id.padStart(32, "0"),
        controlToken: nonce,
        controlSocket: join(directory, "control.sock"),
        sessionFile: join(directory, "session.jsonl"),
        presentation: "background",
        launchMode: "none",
        operatorCapabilityHash: createHash("sha256").update(nonce).digest("hex"),
        placement: {
          socketPath: "/tmp/tmux",
          serverEpoch: "1:2",
          sessionId: "$1",
          windowId: "@1",
          paneId: "%1",
          ownershipNonce: nonce,
        },
      };
      store.writeManifest(manifest);
      await writeFile(
        manifest.sessionFile,
        JSON.stringify({ type: "session", id: coordinatorSession }) + "\n",
        { mode: 0o600 },
      );
      await mkdir(join(process.env.PI_TUI_WORKER_STATE_ROOT, "groups"), { mode: 0o700 });
      const groupPath = join(process.env.PI_TUI_WORKER_STATE_ROOT, "groups", `${jobId}.json`);
      const group = {
        version: 1,
        id: jobId,
        owner: rootSession,
        children: [
          { taskId, childId, directory, attempt: 1, started: true, operatorCapability: nonce },
        ],
      };
      atomicPrivateJson(groupPath, group);
      const coordinator = {
        taskId,
        childId,
        spec: {
          task: "Coordinate",
          name: "coordinator",
          cwd: f.cwd,
          worktree: { changes: "exclude" },
        },
      };
      await provisionWorktrees([coordinator], rootSession, undefined, () => true);
      const remote = join(f.root, "outside-active-repository");
      await mkdir(remote);
      git(remote, "init", "--template=", "--initial-branch=main");
      git(remote, "config", "user.name", "Workflow test");
      git(remote, "config", "user.email", "test@example.invalid");
      await writeFile(join(remote, "seed"), "remote\n");
      git(remote, "add", "seed");
      git(remote, "-c", "commit.gpgsign=false", "commit", "-m", "Remote fixture");
      const workerId = randomUUID().replaceAll("-", "").slice(0, 24);
      const worker = {
        taskId: `subagent-task-${workerId}`,
        childId: `subagent-child-${workerId}`,
        spec: {
          task: "Delegated work",
          name: "worker",
          cwd: remote,
          worktree: { changes: "exclude" },
        },
      };
      await provisionWorktrees([worker], coordinatorSession, undefined, () => true);
      // Expire only the presentation cache, without changing caller/ownership.
      const now = Date.now;
      Date.now = () => now() + 6000;
      try {
        s = await until(
          f.snapshot,
          (value) => value.worktrees.some((t) => t.path === worker.spec.worktreeInfo.path),
          "descendant repository discovered",
        );
        const direct = s.worktrees.find((t) => t.path === coordinator.spec.worktreeInfo.path),
          nested = s.worktrees.find((t) => t.path === worker.spec.worktreeInfo.path);
        assert.equal(direct.createdInSession, true);
        assert.equal(
          nested.createdInSession,
          false,
          "existing This session predicate is unchanged",
        );
        for (const tree of [direct, nested]) {
          assert.equal(tree.goalScopeSessionId, rootSession);
          assert.equal(tree.worktreeGoal.id, entry.id);
          assert.equal(tree.worktreeGoal.sessionId, rootSession);
        }
        assert.equal(nested.repositoryPath, remote);
        assert.equal(nested.inUse, true);
        assert.equal(
          s.worktreeCompletions.some((record) => record.path === nested.path),
          false,
          "presentation does not adopt completion ownership",
        );
        group.children[0].operatorCapability = "f".repeat(64);
        atomicPrivateJson(groupPath, group);
        Date.now = () => now() + 12000;
        // The foreign repository remains discoverable from the cached repository scan only if
        // evidence permits it.
        await f.snapshot();
        await until(
          f.snapshot,
          (value) => !value.worktrees.some((t) => t.path === nested.path && t.worktreeGoal),
          "stale nonce loses attribution",
        );
      } finally {
        Date.now = now;
      }
    } finally {
      globalThis.__paeDelegatedGoalExecutorV1 = previousExecutor;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      if (previousState === undefined) delete process.env.PI_TUI_WORKER_STATE_ROOT;
      else process.env.PI_TUI_WORKER_STATE_ROOT = previousState;
      await rm(stateRoot, { recursive: true, force: true });
      await f.dispose();
    }
  },
);
test(
  "released subagent worktrees remain session-created after their worker releases " + "them",
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
    try {
      const taskId = `subagent-task-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const childId = `subagent-child-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const child = {
        taskId,
        childId,
        spec: {
          task: "Inspect the fixture",
          name: "retained",
          cwd: f.cwd,
          worktree: { changes: "exclude" },
        },
      };
      await provisionWorktrees(
        [child],
        f.session.sessionManager.getSessionId(),
        undefined,
        () => true,
      );
      assert.ok(child.spec.worktreeInfo?.path);
      assert.equal(
        child.spec.worktreeInfo.path.startsWith(join(suite, ".worktrees") + sep),
        true,
        "SDK fixture worktrees must stay inside the disposable suite directory",
      );
      await releaseWorktree(f.session.sessionManager.getSessionId(), taskId, childId);
      const snapshot = await until(
        f.snapshot,
        (s) => s.worktrees.some((row) => row.path === child.spec.worktreeInfo.path),
        "released tree inventory",
      );
      const row = snapshot.worktrees.find((item) => item.path === child.spec.worktreeInfo.path);
      assert.equal(row.createdInSession, true);
      assert.equal(row.goalScopeSessionId, f.session.sessionManager.getSessionId());
      assert.equal(
        row.worktreeGoal,
        undefined,
        "ordinary worktrees remain explicitly unassociated",
      );
      assert.equal(row.inUse, false);
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await f.dispose();
    }
  },
);
test(
  "worktrees created before subagent setup fails still belong to the creating " + "session",
  async () => {
    const f = await fixture();
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = join(f.root, "agent");
    try {
      const taskId = `subagent-task-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const childId = `subagent-child-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const child = {
        taskId,
        childId,
        spec: { task: "Fail setup", name: "failed", cwd: f.cwd, worktree: { changes: "exclude" } },
      };
      // The launch context changes as soon as Git has created the worktree.
      const onlyMain = () =>
        git(f.cwd, "worktree", "list", "--porcelain").split("\n\n").filter(Boolean).length === 1;
      await assert.rejects(
        provisionWorktrees([child], f.session.sessionManager.getSessionId(), undefined, onlyMain),
        /Worktree launch context changed/,
      );
      const failed = (await ownedWorktrees(f.session.sessionManager.getSessionId())).find(
        (record) => record.taskId === taskId,
      );
      assert.equal(failed.state, "failed");
      const snapshot = await until(
        f.snapshot,
        (s) => s.worktrees.some((row) => row.path === failed.path),
        "failed tree inventory",
      );
      assert.equal(
        snapshot.worktrees.find((row) => row.path === failed.path).createdInSession,
        true,
      );
    } finally {
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
      await f.dispose();
    }
  },
);
test("workflow IDs, dialogs and cancellation are idempotent and stale-safe", async () => {
  const f = await fixture();
  try {
    const r = f.request({
      operation: "start",
      action: "worktree.add",
      expectedGoalId: null,
    });
    await f.service.handle(r);
    await f.service.handle(r);
    let s = await f.dialog();
    assert.equal(s.operationId, r.requestId);
    await assert.rejects(f.service.handle({ ...r, action: "worktree.prune" }), /conflict/);
    await assert.rejects(
      f.service.handle(
        f.request({
          operation: "send",
          operationId: s.operationId,
          dialogId: randomUUID(),
          value: "bad",
        }),
      ),
      /Dialog changed/,
    );
    await f.service.handle(f.request({ operation: "cancel", operationId: s.operationId }));
    await until(f.snapshot, (s) => !s.busy, "cancelled");
    assert.equal(git(f.cwd, "branch", "--list").trim(), "* main");
    await assert.rejects(
      f.service.handle({
        ...r,
        requestId: randomUUID(),
        serviceEpoch: randomUUID(),
      }),
      /Stale/,
    );
    await f.start("worktree.add");
    s = await f.dialog();
    await f.owner.dispose();
    await assert.rejects(
      f.service.handle(
        f.request({
          operation: "send",
          operationId: s.operationId,
          dialogId: s.dialog.id,
          value: "late",
        }),
      ),
      /changed/,
    );
  } finally {
    await f.dispose();
  }
});
test("/goal completes through the actual Pi tool pipeline", async () => {
  const f = await fixture("complete");
  try {
    assert.equal((await f.snapshot()).goal, null);
    assert.equal(f.calls.length, 0);
    f.goal("Produce the deterministic fixture outcome", 1000);
    const s = await until(f.snapshot, (s) => !!s.lastCompletion?.summary, "goal complete");
    assert.equal(f.calls.length, 1);
    assert.equal(s.goal, null);
    assert.match(s.lastCompletion.summary, /Verified/);
    assert.equal(network, 0);
    assert.deepEqual(f.errors, []);
  } finally {
    await f.dispose();
  }
});
for (const [mode, cause, maxCalls] of [
  ["text", "continuation_limit", 4],
  ["repeat", "no_progress", 3],
])
  test(`Goal ${cause} stops repeated actual SDK turns`, async () => {
    const f = await fixture(mode);
    try {
      f.goal("Continue until explicitly verified complete", 10000);
      const s = await until(f.snapshot, (s) => s.goal?.status === "paused", "safety pause");
      assert.equal(s.goal.safetyPauseCause, cause);
      const branch = f.session.sessionManager.getBranch();
      const continuations = branch.filter(
        (entry) => entry.type === "custom_message" && entry.customType === "goal-continuation",
      );
      assert.ok(continuations.length > 0, "automatic continuation is stored as a custom message");
      assert.ok(continuations.every((entry) => entry.display === false));
      assert.ok(
        !branch.some(
          (entry) =>
            entry.type === "message" &&
            entry.message?.role === "user" &&
            String(entry.message.content).includes("pi-goal-continuation:"),
        ),
        "continuation markers must not be user-role messages",
      );
      const stale = continuations.at(-1);
      const callsAtPause = f.calls.length;
      f.sendCustom(
        {
          customType: "goal-continuation",
          content: stale.content,
          display: false,
          details: stale.details,
        },
        { triggerTurn: true },
      );
      await f.session.waitForIdle();
      assert.equal(
        f.calls.length,
        callsAtPause,
        "a stale continuation must not start model work after Goal stops",
      );
      assert.ok(f.calls.length <= maxCalls, `${f.calls.length} calls`);
      assert.deepEqual(f.errors, []);
      const before = f.calls.length;
      await f.session.waitForIdle();
      assert.equal(f.calls.length, before);
    } finally {
      await f.dispose();
    }
  });
test(
  "Goal token budget stops without a summary request; Pause aborts its current " + "stream",
  async () => {
    for (const mode of ["text", "complete"]) {
      const budget = await fixture(mode);
      try {
        budget.goal("Budget-limited fixture", 1);
        const limited = await until(
          budget.snapshot,
          (s) =>
            mode === "complete" ? !!s.lastCompletion?.summary : s.goal?.status === "budget_limited",
          "budget boundary",
        );
        // The last response may overshoot. An accepted terminal completion needs
        // no further work; otherwise the budget-limited state stops continuation.
        if (mode === "complete") assert.equal(limited.goal, null);
        else assert.equal(limited.lastCompletion, null);
        assert.equal(budget.calls.length, 1);
      } finally {
        await budget.dispose();
      }
    }
    const f = await fixture("hold");
    try {
      f.goal("Wait for cancellation", 1000);
      await until(f.snapshot, (s) => f.calls.length === 1 && !s.busy, "provider started");
      await f.start("worktree.add");
      const refused = await until(f.snapshot, (s) => !s.busy, "active Goal worktree refusal");
      assert.match(refused.notice, /Pause Goal/);
      assert.equal(git(f.cwd, "branch", "--list").trim(), "* main");
      await f.start("goal.pause", chatGoal(await f.snapshot()));
      await until(f.snapshot, (s) => s.goal?.status === "paused" && !s.busy, "paused");
      assert.equal(f.calls[0].options.signal.aborted, true);
      assert.equal(f.calls.length, 1);
    } finally {
      f.release();
      await f.dispose();
    }
  },
);
// The chat goal identity the Work tab sends with every chat-goal action.
const chatGoal = (s) => ({
  expectedActivationId: s.goal.activationId ?? s.goal.id,
  expectedGoalRevision: s.goal.revision,
});
test(
  "resuming a paused Goal while Pi is busy queues its prompt after the current " + "turn",
  async () => {
    const f = await fixture("hold");
    let running;
    try {
      // The Work tab cannot start this chat's goal; /goal does.
      const goalRun = f.session.prompt("/goal Resume while busy");
      await until(f.snapshot, (s) => s.goal?.status === "active", "goal started");
      await f.start("goal.pause", chatGoal(await f.snapshot()));
      await until(f.snapshot, (s) => s.goal?.status === "paused" && !s.busy, "paused");
      await goalRun.catch(() => {});
      await f.session.waitForIdle();
      // An unrelated model turn keeps Pi busy.
      const before = f.calls.length;
      running = f.session.prompt("Hold this unrelated model request.");
      await until(
        f.snapshot,
        (s) => f.calls.length === before + 1 && !s.idle,
        "unrelated turn running",
      );
      await f.start("goal.resume", chatGoal(await f.snapshot()));
      await f.answer(true);
      const resumed = await until(f.snapshot, (s) => !s.busy, "resume accepted while busy");
      assert.equal(resumed.goal.status, "active", resumed.notice ?? "");
      assert.equal(f.calls.length, before + 1, "the goal waits for the current turn");
      f.release();
      await until(f.snapshot, () => f.calls.length === before + 2, "goal prompt after the turn");
    } finally {
      await f.session.abort();
      f.release();
      await running?.catch(() => {});
      await f.dispose();
    }
  },
);
test(
  "paused Goal limits and token usage survive real session reopen without automatic model " +
    "work",
  async () => {
    const first = await fixture("text");
    let resumed;
    try {
      first.goal("Persist bounded work", 10000);
      const before = await until(
        first.snapshot,
        (s) => s.goal?.status === "paused",
        "initial pause",
      );
      await first.session.waitForIdle();
      const sessionFile = first.session.sessionManager.getSessionFile();
      assert.ok(sessionFile);
      const oldEpoch = first.service.serviceEpoch;
      await first.owner.dispose();
      resumed = await fixture("text", { root: first.root, sessionFile });
      const after = await resumed.snapshot();
      assert.equal(after.goal.status, "paused");
      assert.equal(after.goal.id, before.goal.id);
      assert.equal(after.goal.automaticTurns, before.goal.automaticTurns);
      assert.equal(after.goal.tokensUsed, before.goal.tokensUsed);
      assert.equal(resumed.calls.length, 0);
      assert.notEqual(resumed.service.serviceEpoch, oldEpoch);
      await assert.rejects(
        resumed.service.handle({
          ...resumed.request({
            operation: "start",
            action: "goal.resume",
            expectedGoalId: after.goal.id,
          }),
          serviceEpoch: oldEpoch,
        }),
        /Stale/,
      );
      assert.equal(resumed.calls.length, 0);
    } finally {
      if (resumed) await resumed.dispose();
      else await first.dispose();
    }
  },
);
test(
  "Pi becoming busy after a Git preview blocks the mutation without aborting unrelated model " +
    "work",
  async () => {
    const f = await fixture("hold");
    let running;
    try {
      const target = join(f.root, "busy-preview");
      await f.start("worktree.add");
      await f.answer("busy-preview");
      await f.answer("");
      await f.answer(target);
      await f.dialog();
      running = f.session.prompt("Hold this unrelated model request.");
      await until(f.snapshot, () => f.calls.length === 1, "unrelated model started");
      await f.answer(true);
      const result = await until(f.snapshot, (s) => !s.busy, "busy mutation refused");
      assert.match(result.notice, /became active/);
      await assert.rejects(access(target));
      assert.equal(git(f.cwd, "branch", "--list").trim(), "* main");
      assert.equal(f.calls[0].options.signal.aborted, false);
    } finally {
      await f.session.abort();
      f.release();
      await running?.catch(() => {});
      await f.dispose();
    }
  },
);
test(
  "changing the selected model invalidates an outstanding Goal approval without reverting the " +
    "user's selection",
  async () => {
    const f = await fixture("hold");
    try {
      f.goal("Stale model approval", 1000);
      await until(f.snapshot, (s) => s.goal?.status === "active", "goal started");
      await f.start("goal.pause", chatGoal(await f.snapshot()));
      await until(f.snapshot, (s) => s.goal?.status === "paused" && !s.busy, "paused");
      f.release();
      await f.session.waitForIdle();
      const callsBefore = f.calls.length;
      await f.start("goal.resume", chatGoal(await f.snapshot()));
      await f.dialog();
      const replacement = f.runtime.getModel("openai", "gpt-6-astra");
      assert.ok(replacement);
      await f.session.setModel(replacement);
      await f.answer(true);
      const state = await until(f.snapshot, (s) => !s.busy, "stale model rejected");
      assert.equal(state.goal.status, "paused");
      assert.equal(f.calls.length, callsBefore);
      assert.match(state.notice, /model, thinking, tools or limits changed/);
      assert.equal(f.session.model.id, "gpt-6-astra");
    } finally {
      await f.dispose();
    }
  },
);
test(
  "Goal waits without polling; user prompts interrupt waiting and may explicitly wait " + "again",
  async () => {
    const f = await fixture("wait");
    try {
      f.goal("Wait for explicit wake", 1000);
      const waiting = await until(f.snapshot, (s) => !!s.goal?.waiting && !s.busy, "quiet wait");
      await f.session.waitForIdle();
      for (let i = 0; i < 5; i++) await f.snapshot();
      assert.equal(f.calls.length, 1);
      await f.session.prompt("Recheck the waiting condition, then explicitly wait again.");
      await f.session.waitForIdle();
      const stillWaiting = await f.snapshot();
      assert.ok(stillWaiting.goal?.waiting, "the new model response explicitly re-entered waiting");
      const recorded = f.session.sessionManager
        .getBranch()
        .findLast((e) => e.type === "custom" && e.customType === "goal-state").data.goal;
      assert.equal(
        recorded.lastWake.reason,
        "user_input",
        "user input cleared the prior wait before model work",
      );
      assert.equal(f.calls.length, 2);
      for (let i = 0; i < 5; i++) await f.snapshot();
      assert.equal(
        f.calls.length,
        2,
        "a newly accepted wait must not authorize automatic continuation",
      );
      f.setMode("complete");
      await f.start("goal.resume", chatGoal(await f.snapshot()));
      await f.dialog();
      assert.equal(f.calls.length, 2);
      await f.answer(true);
      const done = await until(
        f.snapshot,
        (s) => !!s.lastCompletion?.summary,
        "resumed completion",
      );
      assert.equal(done.lastCompletion.id, waiting.goal.id);
      assert.equal(f.calls.length, 3);
    } finally {
      await f.dispose();
    }
  },
);
test("A custom external wake clears a Goal wait and runs the active goal", async () => {
  const f = await fixture("wait");
  try {
    f.goal("Wait for a custom external wake", 1000);
    const waiting = await until(
      f.snapshot,
      (s) => !!s.goal?.waiting && !s.busy,
      "quiet wait before external wake",
    );
    f.setMode("complete");
    f.sendCustom(
      {
        customType: "fixture-external-wake",
        content: "The external condition is ready.",
        display: false,
      },
      { triggerTurn: true },
    );
    const done = await until(
      f.snapshot,
      (s) => !!s.lastCompletion?.summary,
      "external wake completion",
    );
    assert.equal(done.lastCompletion.id, waiting.goal.id);
    assert.equal(f.calls.length, 2);
  } finally {
    await f.dispose();
  }
});
