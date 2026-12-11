/**
 * Bounded correspondence probes for finite.qnt, not a second implementation of its guards.
 * Run with Node --experimental-transform-types. No Pi process or worker is launched.
 *
 * Returned booleans describe observed product behavior, not desired behavior. In particular,
 * the checker must compare them with its main envelope BEFORE accepting known counterexamples.
 * A product fix changes these facts and requires updating that envelope and its expected classes.
 *
 * receiptResumeFenced                 An undecided saved receipt rejects explicit Resume.
 * staleBatchAbsentRootBlocked         An old batch root is refused before absence inspection.
 * staleBatchForceEscapes              Force audits that absent, mismatched root without removal.
 * terminalNoticeChangesOnInternalWake Equal outcome/summary with a new run gets a new notice ID.
 * sameRuntimeUnallocatedStartClearBlocked  A failed Start without a child still fences Clear.
 * forceReapPreservesFiles             Dirty files and unmerged branch survive forced reap.
 * forceReapReportsRemaining           The public reap response inventories the kept tree.
 * forceReapReleasesOwnership          Successful forced reap releases its durable worker lease.
 *
 * Seams are deliberately explicit. External Pi imports use the repository's existing test
 * stand-ins. Worker liveness/teardown, scheduler observation, manager snapshot writes and goal
 * preallocation failure are scripted. The absent-root host scripts filesystem inspection. The
 * goal registry is in memory. Owned-worktree persistence, receipt parsing, control, cleanup,
 * audit and lease release use product code. The private notice declaration slices are
 * evaluated with the real publication reducer and crypto dependency. Unrecognized syntax fails
 * closed rather than silently testing a copied implementation.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { promises as fs, readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const repo = new URL("../../../", import.meta.url);
const product = (path) => new URL(path, repo);
let modules;

async function productModules() {
  if (modules) return modules;
  // Scoped to module loading. Never replace product modules.
  const stubs = {
    "@earendil-works/pi-coding-agent": "pi-coding-agent-stub.mjs",
    "@earendil-works/pi-ai": "pi-ai-stub.mjs",
    "@earendil-works/pi-tui": "pi-tui-stub.mjs",
    "@sinclair/typebox": "typebox-stub.mjs",
  };
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (stubs[specifier])
        return {
          shortCircuit: true,
          url: product(`nix/subagent-check/${stubs[specifier]}`).href,
        };
      if (specifier.startsWith(".") && specifier.endsWith(".js")) {
        try {
          return next(specifier, context);
        } catch (error) {
          if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
          return next(specifier.slice(0, -3) + ".ts", context);
        }
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (url.endsWith(".json"))
        return {
          shortCircuit: true,
          format: "module",
          source: `export default ${readFileSync(new URL(url), "utf8")}`,
        };
      return next(url, context);
    },
  });
  try {
    const [native, store, launch, publication, goals, executor, worktrees, reap] =
      await Promise.all(
        [
          "subagent/tui-native.ts",
          "subagent/tui-worker-store.ts",
          "subagent/launch-record.ts",
          "subagent/native-lifecycle-publication-machine.ts",
          "workflows/delegated-goals.ts",
          "subagent/goal-executor.ts",
          "shared/subagent-worktrees.ts",
          "shared/worktree-reap.ts",
        ].map((path) => import(product(path).href)),
      );
    modules = {
      ...native,
      ...store,
      ...launch,
      publication,
      ...goals,
      ...executor,
      ...worktrees,
      ...reap,
    };
    return modules;
  } finally {
    hooks.deregister();
  }
}

const id = (kind, digit) => `subagent-${kind}-${digit.repeat(24)}`;
const rootIdentity = (record) => ({
  ownerSessionId: record.ownerSessionId,
  taskId: record.taskId,
  childId: record.childId,
});
async function attempt(action) {
  try {
    return { accepted: true, value: await action() };
  } catch (error) {
    return { accepted: false, error };
  }
}
function scriptedGroup(root, digit = "a") {
  const child = {
    childId: id("child", digit),
    taskId: id("task", digit),
    attempt: 1,
    directory: join(root, "workers", digit.repeat(24)),
    spec: { task: "bounded recovery probe", cwd: root },
    state: "completed",
    started: false,
    reaped: false,
    notifiedSequence: 0,
    operatorCapability: "a".repeat(64),
  };
  return {
    version: 1,
    id: id("job", digit),
    owner: "correspondence-owner",
    createdAt: new Date().toISOString(),
    mode: "single",
    background: true,
    cancelled: false,
    children: [child],
    launchMode: "none",
  };
}
function managerFixture(m, root, group) {
  const manager = new m.TuiNativeManager(
    root,
    () => "native",
    () => true,
    16,
  );
  manager.owner = group.owner;
  manager.groups.set(group.id, group);
  // Do not start scheduler timers, read an unrelated inventory, or spawn a worker.
  manager.refresh = async () => {};
  manager.save = () => {};
  manager.loadRetainedTarget = () => {};
  return manager;
}

async function receiptProbe(m, root) {
  const group = scriptedGroup(root),
    child = group.children[0];
  const manager = managerFixture(m, root, group);
  const store = new m.TuiWorkerStore(child.directory, true);
  const requestId = `initial:${child.childId}`;
  const state = {
    version: 1,
    sequence: 1,
    active: false,
    sealed: false,
    phase: "settled",
    // Real interrupted reservation shape. The digest is saved before its response exists.
    receipts: { [`model:${requestId}`]: { digest: "fixture-digest" } },
    events: [],
  };
  store.writeState(state);
  child.launch = { rec: "launching", epoch: m.parentEpoch(), deadline: Date.now() + 30_000 };
  manager.manifest = () => ({ childId: child.childId });
  manager.tmux.inspect = async () => ({ dead: false });
  manager.tmux.launch = async () => {
    throw new Error("Probe must not launch workers");
  };
  let confirmationError;
  const confirm = manager.confirmLaunch.bind(manager);
  manager.confirmLaunch = (...args) => {
    try {
      return confirm(...args);
    } catch (error) {
      confirmationError = error;
      throw error;
    }
  };
  try {
    const resumed = await attempt(() =>
      manager.operation(
        {
          operation: "resume",
          task_id: child.taskId,
          message: "Continue",
        },
        group.owner,
      ),
    );
    const receiptResumeFenced =
      !resumed.accepted &&
      resumed.error === confirmationError &&
      (child.promptsAfterStart?.length ?? 0) === 0;
    // Neighbor control. A queued receipt is valid but still unconfirmed, not malformed evidence.
    state.receipts[`model:${requestId}`].response = {
      protocol: 1,
      requestId,
      ok: true,
      receipt: "queued",
    };
    store.writeState(state);
    const queued = await manager.operation(
      {
        operation: "resume",
        task_id: child.taskId,
        message: "Continue",
      },
      group.owner,
    );
    const queuedResumeHeld = queued.details.prompt_receipt === "held";
    return { receiptResumeFenced, queuedResumeHeld };
  } finally {
    await manager.shutdown(false);
  }
}

async function intentProbe(m) {
  let launches = 0,
    absenceChecks = 0,
    pending = null;
  const executor = m.createDelegatedGoalExecutor({
    sessionId: "intent-owner",
    runtimeId: "same-runtime",
    async launch() {
      launches++;
      // Ordinary preallocation exception is not an authenticated no-effect receipt.
      throw new Error("Scripted preallocation failure");
    },
    async verifyLaunchAbsent() {
      absenceChecks++;
    },
  });
  const registry = new m.DelegatedGoalRegistry("intent-owner", executor, () => {}, undefined, {
    save(value) {
      pending = structuredClone(value);
    },
  });
  let request = 0;
  const mutate = (action, extra = {}) => {
    const entry = registry.snapshot().entries[0];
    return registry.mutate("intent-owner", {
      action,
      requestId: `intent-${++request}`,
      expectedGoalId: entry?.id ?? null,
      ...(entry ? { expectedEntryRevision: entry.revision } : {}),
      ...extra,
    });
  };
  await mutate("goals.create", { objective: "Recover an unallocated Start" });
  const start = await attempt(() => mutate("goals.start"));
  assert.equal(start.accepted, false);
  assert.equal(launches, 1);
  assert.equal(registry.snapshot().entries[0].child, null);
  const intentSurvivedStart = pending?.[0]?.action === "goals.start";
  const cleared = await attempt(() => mutate("goals.clear"));
  return {
    sameRuntimeUnallocatedStartClearBlocked:
      !cleared.accepted &&
      launches === 1 &&
      registry.snapshot().entries[0]?.child === null &&
      intentSurvivedStart &&
      !!registry.blockedReason() &&
      pending?.[0]?.action === "goals.start" &&
      registry.snapshot().entries.length === 1,
    sameRuntimeUnallocatedStartAbsenceCheckSkipped: absenceChecks === 0,
  };
}

function noticeProbe(m) {
  const source = readFileSync(product("subagent/tui-native.ts"), "utf8");
  const declarations = ["terminalToken", "terminalNotificationId"].map((name) => {
    const start = `const ${name} = `;
    const at = source.indexOf(start);
    assert.ok(
      at >= 0 && source.indexOf(start, at + start.length) === -1,
      `Unsupported private ${name} declaration`,
    );
    const end = source.indexOf("\n};", at);
    assert.ok(end > at, `Unsupported private ${name} boundary`);
    // Exact source is used, not a handwritten equivalent or a hash-based behavioral claim.
    return source.slice(at, end + 3);
  });
  const evaluate = new Function(
    "publicationStep",
    "createHash",
    stripTypeScriptTypes(declarations.join("\n"), { mode: "transform" }) +
      "\nreturn { terminalToken, terminalNotificationId };",
  );
  const { terminalToken, terminalNotificationId } = evaluate(m.publication.step, createHash);
  const group = { id: id("job", "b") };
  const first = {
    childId: id("child", "b"),
    attempt: 1,
    state: "waiting",
    runSequence: 1,
    report: "/fixture/report-1-aaaaaaaaaaaaaaaa.json",
    reportOutcome: { state: "partial", summary: "Waiting for the same external check" },
    lastOutcome: { state: "partial" },
    spec: {},
  };
  const wake = {
    ...first,
    runSequence: 2,
    report: "/fixture/report-2-bbbbbbbbbbbbbbbb.json",
  };
  const firstId = terminalNotificationId(group, first);
  const secondId = terminalNotificationId(group, wake);
  // Exercise actual publication suppression as well as identity generation.
  const prepared = m.publication.step(
    { kind: "publication" },
    {
      type: "prepare",
      token: terminalToken(first),
      now: 1,
      reaped: false,
      finished: true,
      activeGoal: false,
      background: true,
      guidanceYielded: false,
    },
  );
  assert.equal(prepared.accepted, true);
  const published = m.publication.step(prepared.state, {
    type: "published",
    token: terminalToken(first),
    accepted: true,
    error: "",
    now: 1,
  });
  assert.equal(published.accepted, true);
  const next = m.publication.step(published.state, {
    type: "prepare",
    token: terminalToken(wake),
    now: 2,
    reaped: false,
    finished: true,
    activeGoal: false,
    background: true,
    guidanceYielded: false,
  });
  const repeat = m.publication.step(published.state, {
    type: "prepare",
    token: terminalToken(first),
    now: 2,
    reaped: false,
    finished: true,
    activeGoal: false,
    background: true,
    guidanceYielded: false,
  });
  return {
    terminalNoticeChangesOnInternalWake: firstId !== secondId,
    terminalNoticeRenotifiesOnInternalWake: next.accepted && next.effect === "notify",
    terminalNoticeSameRunSuppressed: !repeat.accepted && repeat.reason === "alreadyPublished",
  };
}

function recordFixture(root, digit) {
  return {
    version: 1,
    ownerSessionId: "correspondence-owner",
    taskId: id("task", digit),
    childId: id("child", digit),
    title: "bounded recovery probe",
    repo: join(root, "repo"),
    commonDir: join(root, "repo", ".git"),
    path: join(root, "checkout"),
    cwd: join(root, "checkout"),
    branch: "pi/correspondence",
    baseCommit: "a".repeat(40),
    includedChanges: false,
    createdAt: new Date().toISOString(),
    released: false,
    state: "ready",
  };
}

async function batchProbe(m, root) {
  const current = recordFixture(root, "c");
  current.released = true;
  // Historical authenticated identities survive a checkout's disappearance. The injected host
  // below supplies only the external absence observations, not the inventory/mismatch policy.
  current.physicalIdentity = {
    dev: "1",
    ino: "2",
    birthtimeMs: "3",
    fsType: "61267",
    gitDir: join(current.commonDir, "worktrees", "checkout"),
  };
  current.checkoutIdentity = { dev: "1", ino: "4", birthtimeMs: "3", fsType: "61267" };
  await m.saveOwnedWorktree(current);
  const oldRoot = { ...rootIdentity(current), childId: id("child", "d") };
  const request = {
    actorSessionId: current.ownerSessionId,
    root: oldRoot,
    descendants: [],
    ownedSessionIds: [],
    mergedRootPolicy: true,
    context: {
      cwd: root,
      isIdle: () => true,
      hasPendingMessages: () => false,
      managedWorktreeActivity: async () => false,
    },
  };
  let inspections = 0,
    removals = 0;
  const host = {
    async inspectForReap() {
      inspections++;
      return {
        owned: true,
        released: true,
        retained: false,
        active: false,
        remainingFiles: false,
        identityChanged: false,
        worktreeExists: false,
        registeredWorktree: false,
      };
    },
    async removeForReap() {
      removals++;
      throw new Error("No removal permitted");
    },
  };
  const normal = await attempt(() => m.reapOwnedWorktrees(host, request));
  const blocked =
    !normal.accepted &&
    normal.error instanceof m.WorktreeReapError &&
    normal.error.report.blocked.some(
      (row) => row.childId === current.childId && row.requestedRoot?.childId === oldRoot.childId,
    );
  const blockedBeforeInspection = inspections === 0;
  const force = await attempt(() =>
    m.reapOwnedWorktrees(host, {
      ...request,
      force: true,
      reason: "Retain the absent newer root and release the old batch",
    }),
  );
  const row = (await m.ownedWorktrees(current.ownerSessionId)).find(
    (record) => record.taskId === current.taskId,
  );
  const audit = row?.reapAudits?.at(-1);
  return {
    staleBatchAbsentRootBlocked: blocked && blockedBeforeInspection,
    staleBatchForceEscapes:
      force.accepted &&
      force.value.audited &&
      force.value.blocked.length === 0 &&
      removals === 0 &&
      audit?.requestedRoot?.childId === oldRoot.childId &&
      audit?.recordedIdentity.childId === current.childId &&
      audit?.provenance === "missing",
  };
}

async function forceProbe(m, root) {
  const record = recordFixture(root, "e");
  await fs.mkdir(record.repo, { recursive: true });
  const git = (args, cwd = record.repo) => m.worktreeGit(args, cwd);
  await git(["init", "-b", "main"]);
  await git(["config", "user.name", "Recovery probe"]);
  await git(["config", "user.email", "probe@example.invalid"]);
  await fs.writeFile(join(record.repo, "tracked"), "base\n");
  await git(["add", "."]);
  await git(["commit", "-m", "base"]);
  record.baseCommit = (await git(["rev-parse", "HEAD"])).trim();
  await git(["worktree", "add", "-b", record.branch, record.path]);
  const admin = (
    await git(["rev-parse", "--path-format=absolute", "--git-dir"], record.path)
  ).trim();
  const identity = async (path) => {
    const stat = await fs.stat(path),
      statfs = await fs.statfs(path);
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      birthtimeMs: String(stat.birthtimeMs),
      fsType: String(statfs.type),
    };
  };
  record.physicalIdentity = { ...(await identity(admin)), gitDir: await fs.realpath(admin) };
  record.checkoutIdentity = await identity(record.path);
  await fs.writeFile(join(record.path, "committed"), "unmerged work\n");
  await git(["add", "."], record.path);
  await git(["commit", "-m", "unmerged worker work"], record.path);
  const unmerged = (await git(["rev-parse", "HEAD"], record.path)).trim();
  await fs.writeFile(join(record.path, "dirty"), "unfinished work\n");
  await m.saveOwnedWorktree(record);
  const group = scriptedGroup(join(root, "manager"), "e"),
    child = group.children[0];
  child.spec.worktree = true;
  child.spec.cwd = record.path;
  child.spec.worktreeInfo = {
    path: record.path,
    branch: record.branch,
    baseCommit: record.baseCommit,
    includedChanges: false,
  };
  const manager = managerFixture(m, join(root, "manager"), group);
  const store = new m.TuiWorkerStore(child.directory, true);
  await fs.writeFile(
    store.path("session.jsonl"),
    JSON.stringify({ type: "session", id: "force-worker-session" }) + "\n",
    { mode: 0o600 },
  );
  manager.manifest = () => ({
    ...rootIdentity(record),
    attempt: 1,
    groupId: group.id,
    sessionFile: store.path("session.jsonl"),
  });
  let paneRemovals = 0;
  manager.tmux.reap = async (_manifest, _timeout, options) => {
    assert.equal(typeof options.beforeRemove, "function");
    await options.beforeRemove();
    paneRemovals++;
  };
  try {
    const ordinary = await attempt(() =>
      manager.operation(
        {
          operation: "reap",
          job_id: group.id,
        },
        group.owner,
      ),
    );
    const ordinaryDirtyRefused =
      !ordinary.accepted &&
      !child.reaped &&
      paneRemovals === 0 &&
      ordinary.error instanceof m.WorktreeReapError &&
      ordinary.error.report.blocked.some((row) => row.remainingFiles === true);
    const response = await manager.operation(
      {
        operation: "reap",
        job_id: group.id,
        force: true,
        reason: "Keep the dirty and unmerged work for user review",
      },
      group.owner,
    );
    const latest = (await m.ownedWorktrees(record.ownerSessionId)).find(
      (row) => row.taskId === record.taskId,
    );
    const report = response.details.worktree_cleanup?.find((row) => row.child_id === child.childId);
    return {
      ordinaryDirtyRefused,
      forceReapPreservesFiles:
        (await fs.readFile(join(record.path, "dirty"), "utf8")) === "unfinished work\n" &&
        (await fs.readFile(join(record.path, "committed"), "utf8")) === "unmerged work\n" &&
        (await git(["rev-parse", record.branch])).trim() === unmerged,
      forceReapReportsRemaining:
        report?.audited === true &&
        report.removed.length === 0 &&
        report.remaining.includes(record.path) &&
        report.remainingWorktrees.some((row) => row.childId === record.childId) &&
        latest?.reapAudits?.at(-1)?.recordedIdentity.childId === record.childId,
      forceReapReleasesOwnership:
        child.reaped === true && latest?.released === true && paneRemovals === 1,
    };
  } finally {
    await manager.shutdown(false);
  }
}

/** Serial use only. The temporary agent directory is process-global, as in product tests. */
export async function probeProductConformance() {
  const root = await fs.mkdtemp(join(tmpdir(), "pi-recovery-correspondence-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  try {
    await fs.mkdir(process.env.PI_CODING_AGENT_DIR, { recursive: true });
    const m = await productModules();
    const facts = {
      ...(await receiptProbe(m, join(root, "receipt"))),
      ...(await intentProbe(m)),
      ...noticeProbe(m),
      ...(await batchProbe(m, join(root, "batch"))),
      ...(await forceProbe(m, join(root, "force"))),
    };
    return facts;
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await probeProductConformance(), null, 2));
}
