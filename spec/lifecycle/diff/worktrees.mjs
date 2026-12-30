// Differential adapter for worktrees, branches and PRs (worktrees.qnt).
//
// Replays model traces against the real worktree code: provisioning, borrowing and resume reuse
// (shared/subagent-worktrees.ts), guarded reap removal (shared/worktree-reap.ts) and the merged PR
// completion path (shared/worktree-completion.ts with shared/worktree-completion-host.ts). Each
// trace runs in its own temporary Git repository, bare remote and agent directory, so the
// ownership registry and its locks are private to the trace.
//
// How model moves map to real calls:
//   launch t1/t3, fresh tree   nothing yet. The model's Preparing is the provisioning call
//   prepareDone                provisionWorktrees for the creating attempt
//   launch t1/t3, reuse        the successor handover. Release the predecessor, then resume
//   launch t2                  borrow the parent's tree under its supervision, or resume the
//                              previous borrower's lease
//   abandon, reap              releaseWorktree, as the subagent manager does on reap
//   edit, commitWork           dirty a file, commit it
//   openPr, pushPr, mergePr    push the branch to the bare remote and remember the PR head
//   markComplete               completeMergedWorktree's steps. Mark, record intent, clean up
//   removeStart                guarded removal. Merged PR cleanup if completed, else reap
//   removeDone, rollback       no real call. Both happen inside one real call
//   deleteBranch               merged PR cleanup, which deletes the branch
//   forget                     prunes finished records with attempt-liveness proof
//   parentCrash                leaves the record lock a crashed holder would leave
//   takeOver                   tries to take that lock
//
// The real code never runs a worker, so worker activity and the subagent inventory are read from
// the model state. A process exists exactly when the model says the attempt has one.
//
// A second Pi session owns a worktree of its own, in another repository, under the same task
// and child ids as t1's first attempt. Nothing in the trace may touch it, so code that matches
// a record by task and child alone, without its owner session, shows up as a changed record.
//
// After a mismatch listed in expected.json the trace goes on. A stale lock is removed, as an
// operator would after review, and the move is retried. A record the model forgot is deleted.
// A refused borrow leaves only that borrower's attachment out of the comparison. Any other
// known mismatch masks its tree: the rest of the trace skips the moves, comparisons and probes
// of that tree and keeps checking the other one.
import { registerHooks } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const name = "worktrees";
export const step = "treeStep";
export const scenarios = true;
// Rare states, reached on purpose: a stale lock taken over, a rolled back preparation and a
// forgotten record. The scenarios reach borrowing and branch deletion, which sampling rarely
// does.
export const witnesses = [
  ["w_takeOver", "treeStep"],
  ["w_rolledBack", "treeStep"],
  ["w_forgotten", "treeStepCalm"],
].map(([invariant, step]) => ({ invariant, step, traces: 2 }));

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const AGENT_ENV = "PI_LIFECYCLE_DIFF_AGENT_DIR";

// ---------------------------------------------------------------- Static shape
const ROOT = "lifecycle-root-session";
// Another Pi session with its own worktree, under the same task and child ids as t1#1.
const OTHER = "lifecycle-other-session";
// Every attempt of t1 resumes the same worker session, so t2 has one owner session.
const T1_SESSION = "lifecycle-t1-session";
const TASK_INDEX = { t1: 1, t2: 2, t3: 3 };
const TASK_TEXT = {
  t1: "Implement lifecycle tree one",
  t2: "Review lifecycle tree one",
  t3: "Implement lifecycle tree two",
};
const TREES = ["w1", "w2"];
const PR = {
  goalId: "g1",
  ref: "github.com/fixture/repo#1",
  repository: "github.com/fixture/repo",
};
const hex = (n) => n.toString(16).padStart(24, "0");
const taskId = (t) => `subagent-task-${hex(TASK_INDEX[t])}`;
const childId = (t, n) => `subagent-child-${hex(TASK_INDEX[t] * 256 + n)}`;
const treeOf = (t) => (t === "t3" ? "w2" : "w1");
const creatorTask = (w) => (w === "w2" ? "t3" : "t1");
const key = ([t, n]) => `${t}#${n}`;
const unkey = (k) => {
  const [t, n] = k.split("#");
  return [t, Number(n)];
};
const childOf = (k) => childId(...unkey(k));
const attemptOfChild = new Map(
  Object.keys(TASK_INDEX).flatMap((t) => [1, 2, 3, 4].map((n) => [childId(t, n), `${t}#${n}`])),
);

// ---------------------------------------------------------------- Model queries (queries.qnt)
const LIVE = ["Pending", "Starting", "Running", "Idle", "Stopping"];
const lockFree = (tree) => tree.lock === "Free";
const lockEpoch = (tree) => (tree.lock?.tag === "HeldBy" ? tree.lock.value : undefined);
const mergedHead = (s, w) => (w === "w1" && s.prs.p1?.state === "PrMerged" ? s.prs.p1.head : 0);
const branchMerged = (s, w) => s.trees[w].tip <= mergedHead(s, w);
const treeInUse = (s, w) =>
  Object.entries(s.attempts).some(([k, a]) => treeOf(unkey(k)[0]) === w && LIVE.includes(a.phase));
const attachedKeys = (tree) => tree.attached.map(key).sort();
// canRemoveStart without `up`. A crash doesn't make a removal that already happened unsafe.
const mayRemove = (s, w) => {
  const tree = s.trees[w];
  return (
    tree.phase === "Ready" &&
    !tree.dirty &&
    tree.attached.length === 0 &&
    !treeInUse(s, w) &&
    lockFree(tree)
  );
};
const canRemoveStart = (s, w) => s.up && mayRemove(s, w);
const ownerSession = (s, k) => (s.attempts[k]?.owner === "Root" ? ROOT : T1_SESSION);

// ---------------------------------------------------------------- Loading the real code
let hooked = false;
function hookModules() {
  if (hooked) return;
  hooked = true;
  // The same module hooks as shared/*.integration.test.mjs. getAgentDir reads the trace's
  // private agent directory, so the registry never touches the live one.
  registerHooks({
    load(url, context, next) {
      if (url.endsWith(".json"))
        return {
          shortCircuit: true,
          format: "module",
          source: `export default ${readFileSync(new URL(url), "utf8")}`,
        };
      return next(url, context);
    },
    resolve(specifier, context, next) {
      if (specifier === "@earendil-works/pi-coding-agent")
        return {
          shortCircuit: true,
          url: `data:text/javascript,${encodeURIComponent(
            `export const getAgentDir=()=>process.env.${AGENT_ENV};` +
              "export const SessionManager={};",
          )}`,
        };
      if (specifier.endsWith(".js") && specifier.startsWith(".")) {
        try {
          return next(specifier.replace(/\.js$/, ".ts"), context);
        } catch {}
      }
      return next(specifier, context);
    },
  });
}

export async function setup() {
  hookModules();
  const load = (path) => import(pathToFileURL(join(repoRoot, path)).href);
  const context = {
    worktrees: await load("shared/subagent-worktrees.ts"),
    provisioning: await load("shared/worktree-provision-machine.ts"),
    reap: await load("shared/worktree-reap.ts"),
    host: await load("shared/worktree-completion-host.ts"),
    completion: await load("shared/worktree-completion.ts"),
    prMachine: await load("workflows/goal/pr-record-machine.ts"),
    base: await fs.mkdtemp(join(tmpdir(), "lifecycle-diff-worktrees-")),
  };
  context.coordinatorIntegrationFailure = await coordinatorIntegrationProbe(context);
  return context;
}

export async function teardown(context) {
  delete process.env[AGENT_ENV];
  if (context?.base) await fs.rm(context.base, { recursive: true, force: true });
}

async function coordinatorIntegrationProbe(context) {
  const previousAgentDir = process.env[AGENT_ENV];
  const world = await World.create(context);
  try {
    const owner = "lifecycle-coordinator-integration-probe";
    const source = {
      taskId: `subagent-task-${hex(2401)}`,
      childId: `subagent-child-${hex(2401)}`,
      spec: { task: "Shared Goal checkout", cwd: world.repo, worktree: true },
    };
    await world.provision([source], owner, false, undefined, undefined, async () => false);
    const sourceTree = source.spec.worktreeInfo;
    if (!sourceTree || sourceTree.path === world.repo)
      throw new Error("fixture failed to create the owned source checkout");

    const coordinator = {
      taskId: `subagent-task-${hex(2402)}`,
      childId: `subagent-child-${hex(2402)}`,
      spec: { task: "Goal coordinator", cwd: sourceTree.path, worktree: {} },
    };
    await world.provision([coordinator], owner, false, undefined, undefined, async () => false);
    if (
      !coordinator.spec.worktreeInfo ||
      coordinator.spec.worktreeInfo.path === sourceTree.path ||
      coordinator.spec.worktreeInfo.borrowed
    )
      throw new Error("coordinator reused a checkout it did not create");

    const legacyResume = {
      taskId: `subagent-task-${hex(2403)}`,
      childId: `subagent-child-${hex(2403)}`,
      spec: { task: "Legacy shared-cwd Goal Resume", cwd: world.repo, worktree: {} },
    };
    await world.provision([legacyResume], owner, false, undefined, undefined, async () => false);
    if (!legacyResume.spec.worktreeInfo || legacyResume.spec.worktreeInfo.path === world.repo)
      throw new Error("legacy shared-cwd Resume did not get an owned checkout");
    if (git(["branch", "--show-current"], world.repo) !== "main")
      throw new Error("coordinator changed the source branch");
    return undefined;
  } catch (error) {
    return message(error);
  } finally {
    await world.dispose();
    if (previousAgentDir === undefined) delete process.env[AGENT_ENV];
    else process.env[AGENT_ENV] = previousAgentDir;
  }
}

// ---------------------------------------------------------------- Git and files
function gitEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  for (const name of Object.keys(env)) if (name.startsWith("GIT_CONFIG")) delete env[name];
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"])
    delete env[name];
  return env;
}

function git(args, cwd, allowFailure = false) {
  const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env: gitEnv(),
    encoding: "utf8",
  });
  if (result.status !== 0) {
    if (allowFailure) return undefined;
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

// True while some process holds the flock on `path`.
function lockHeld(path) {
  return existsSync(path) && spawnSync("flock", ["-n", "-E", "75", path, "true"]).status === 75;
}

async function exists(path) {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

const log = (...args) => {
  if (process.env.LIFECYCLE_DIFF_VERBOSE === "1") console.error("[worktrees]", ...args);
};
const message = (error) => (error instanceof Error ? error.message : String(error));
const short = (text) => String(text).replace(/\s+/g, " ").slice(0, 300);

// Stable rule names for a refused removal, by the reason the real code gave.
function refusal(prefix, reason) {
  const text = String(reason);
  const kinds = [
    [/ownership mutation is locked/, "stale-lock-blocks"],
    [/Branch advanced|branch identity|history changed/i, `${prefix}-branch-advanced`],
    [/retention|retained/i, `${prefix}-retained`],
    [/inventory unavailable|record unavailable|activity/i, `${prefix}-activity-unavailable`],
    [/remaining files/i, `${prefix}-dirty`],
    [/not released|still be using|still using|active/i, `${prefix}-in-use`],
  ];
  return kinds.find(([pattern]) => pattern.test(text))?.[1] ?? prefix;
}

// ---------------------------------------------------------------- One trace
class World {
  constructor(context, root) {
    this.m = context;
    this.root = root;
    this.agent = join(root, "agent");
    this.repo = join(root, "source");
    this.remote = join(root, "remote.git");
    // commits[w][k - 1] is the k-th commit on the tree's branch. Commit 0 is the base.
    this.commits = { w1: [], w2: [] };
    // The worktree info each borrower got, for the successor that resumes its lease.
    this.borrowInfo = {};
    this.edits = 0;
    this.prHead = undefined;
    this.mergedOid = undefined;
    // The other session's record as it was created. It must never change.
    this.foreign = undefined;
    // Attempts whose refused borrow is known. Their attachment isn't compared.
    this.unattached = new Set();
  }

  static async create(context) {
    const root = await fs.mkdtemp(join(context.base, "trace-"));
    const world = new World(context, root);
    await fs.mkdir(world.agent, { mode: 0o700 });
    await fs.writeFile(
      join(world.agent, "pi-worktree.json"),
      JSON.stringify({ worktreeRoot: join(root, "trees") }),
    );
    await fs.mkdir(world.repo);
    git(["init", "-q", "-b", "main"], world.repo);
    git(["config", "user.email", "fixture@example.invalid"], world.repo);
    git(["config", "user.name", "Fixture"], world.repo);
    await fs.writeFile(join(world.repo, "tracked"), "fixture\n");
    git(["add", "."], world.repo);
    git(["commit", "-q", "-m", "fixture"], world.repo);
    git(["init", "-q", "--bare", "-b", "main", world.remote], root);
    git(["remote", "add", "origin", world.remote], world.repo);
    git(["push", "-q", "origin", "main"], world.repo);
    world.repo = await fs.realpath(world.repo);
    process.env[AGENT_ENV] = world.agent;
    await world.createForeign();
    return world;
  }

  // The other session's worktree, created through the real provisioning call.
  async createForeign() {
    const other = join(this.root, "other");
    await fs.mkdir(other);
    git(["init", "-q", "-b", "main"], other);
    git(["config", "user.email", "fixture@example.invalid"], other);
    git(["config", "user.name", "Fixture"], other);
    await fs.writeFile(join(other, "tracked"), "other\n");
    git(["add", "."], other);
    git(["commit", "-q", "-m", "other"], other);
    const child = {
      taskId: taskId("t1"),
      childId: childId("t1", 1),
      spec: { task: "Foreign session task", cwd: await fs.realpath(other), worktree: true },
    };
    await this.provision([child], OTHER, false, undefined, undefined, async () => false);
    this.foreign = await this.foreignRecord();
  }

  async foreignRecord() {
    const rows = await this.m.worktrees.ownedWorktrees(OTHER);
    return rows.find((row) => row.taskId === taskId("t1"));
  }

  recordPath(owner, task) {
    const digest = createHash("sha256").update(`${owner}\0${task}`).digest("hex");
    return join(this.registry(), `${digest}.json`);
  }

  async dispose() {
    await fs.rm(this.root, { recursive: true, force: true });
  }

  registry() {
    return join(this.agent, "state", "subagent-worktrees-v1");
  }

  // The lock file serialized() takes for one record.
  lockPath(owner, task) {
    const digest = createHash("sha256").update(`${owner}\0${task}`).digest("hex");
    return join(this.registry(), `${digest}.json.lock`);
  }

  async record(w) {
    const rows = await this.m.worktrees.ownedWorktrees(ROOT);
    return rows.find((row) => row.taskId === taskId(creatorTask(w)));
  }

  commitOid(w, record, tip) {
    return tip === 0 ? record.baseCommit : this.commits[w][tip - 1];
  }

  // Worker activity as the subagent manager reports it: a live process working in the tree.
  activity(s, w, exempt = []) {
    return async (_path, supervisors = []) =>
      Object.entries(s.attempts).some(
        ([k, a]) =>
          a.proc &&
          treeOf(unkey(k)[0]) === w &&
          !exempt.includes(childOf(k)) &&
          !supervisors.some((row) => row.childId === childOf(k)),
      );
  }

  // What currentOwnerWorktreeSafety reports: active until the creating attempt is reaped.
  safety(s) {
    return async (record) => {
      const k = attemptOfChild.get(record.childId);
      return { active: !k || s.attempts[k]?.phase !== "Reaped", retained: false };
    };
  }

  context(s, w) {
    return {
      sessionManager: { getSessionId: () => ROOT },
      cwd: process.cwd(),
      isIdle: () => true,
      hasPendingMessages: () => false,
      managedWorktreeActivity: this.activity(s, w),
    };
  }

  // The host completeMergedWorktree builds (workflows/goal/pr-tool.ts:129).
  completionHost(s, w) {
    return this.m.host.ownedWorktreeCompletionHost(this.context(s, w), this.safety(s));
  }

  // A reap of the record's own attempt with worktree cleanup, as reconcileWorktrees does
  // (subagent/tui-native.ts:2268). The record is the reap root.
  async reapRemove(s, w, record) {
    const context = this.context(s, w);
    await this.m.reap.reapOwnedWorktrees({
      actorSessionId: ROOT,
      cleanupBorrowedRoot: false,
      root: { ownerSessionId: ROOT, taskId: record.taskId, childId: record.childId },
      descendants: [],
      ownedSessionIds: [],
      context: {
        cwd: context.cwd,
        isIdle: context.isIdle,
        hasPendingMessages: context.hasPendingMessages,
        managedWorktreeActivity: context.managedWorktreeActivity,
      },
    });
  }

  async release(s, k) {
    const [t] = unkey(k);
    const identity = { ownerSessionId: ownerSession(s, k), taskId: taskId(t), childId: childOf(k) };
    const records = await this.m.worktrees.ownedWorktrees();
    const predictions = records
      .map((record) =>
        this.m.provisioning.step(this.m.provisioning.retained(record), {
          type: "release",
          identity,
        }),
      )
      .filter((result) => result.ok);
    await this.m.worktrees.releaseWorktree(
      identity.ownerSessionId,
      identity.taskId,
      identity.childId,
    );
    const after = await this.m.worktrees.ownedWorktrees();
    for (const prediction of predictions) {
      const expected = prediction.state.record;
      const actual = after.find(
        (row) => row.ownerSessionId === expected.ownerSessionId && row.taskId === expected.taskId,
      );
      if (JSON.stringify(actual) !== JSON.stringify(expected))
        throw new Error("Worktree release diverged from provisioning reducer");
    }
  }

  async provision(children, owner, resume, supervision, previous, activity) {
    await this.m.worktrees.provisionWorktrees(
      children,
      owner,
      undefined,
      () => true,
      resume,
      supervision,
      previous,
      activity,
    );
  }

  // The real state of one tree, in the model's terms.
  async project(w) {
    const record = await this.record(w);
    if (!record) return { record };
    const present = await exists(record.path);
    const branchOid = git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${record.branch}`],
      this.repo,
      true,
    );
    const dirty = present
      ? git(["status", "--porcelain", "--untracked-files=all"], record.path) !== ""
      : false;
    const attached = [];
    if (!record.released) attached.push(attemptOfChild.get(record.childId) ?? record.childId);
    for (const row of record.borrowers ?? [])
      if (!row.released) attached.push(attemptOfChild.get(row.childId) ?? row.childId);
    return {
      record,
      present,
      branchOid: branchOid || undefined,
      dirty,
      attached: attached.sort(),
      completed: !!record.completion,
    };
  }
}

// ---------------------------------------------------------------- Moves
const newAttempt = (st) => Object.keys(st.state.attempts).find((k) => !st.before.attempts[k]);
// Random traces carry the values the model picked. Scenario traces (quint test --out-itf) don't,
// so the tree or attempt a move used is read from what it changed.
const differs = (a, b) => JSON.stringify(a) !== JSON.stringify(b);
const pickTree = (st) =>
  st.picks.w ?? TREES.find((w) => differs(st.before.trees[w], st.state.trees[w]));
const pickAttempt = (st) =>
  st.picks.a
    ? key(st.picks.a)
    : Object.keys(st.state.attempts).find((k) =>
        differs(st.before.attempts[k], st.state.attempts[k]),
      );
// The tree an edit or commit happened in. A second edit of a dirty tree changes nothing.
const workTree = (st) =>
  st.picks.a
    ? treeOf(st.picks.a[0])
    : (TREES.find((w) => differs(st.before.trees[w], st.state.trees[w])) ??
      TREES.find((w) =>
        st.state.trees[w].attached.some(
          (a) => st.state.attempts[key(a)]?.phase === "Running" && st.state.attempts[key(a)].proc,
        ),
      ));
const fail = (rule, detail) => ({ rule, detail: short(detail) });

// The tree a move works on, or undefined for a move that touches every tree.
function moveTree(st) {
  switch (st.move) {
    case "launch":
      return treeOf(unkey(newAttempt(st))[0]);
    case "abandon":
    case "reap":
    case "autoReap":
      return treeOf(unkey(pickAttempt(st))[0]);
    case "edit":
    case "commitWork":
      return workTree(st);
    case "openPr":
    case "pushPr":
    case "mergePr":
      return "w1";
    case "parentCrash":
    case "parentRestart":
      return undefined;
    default:
      return pickTree(st);
  }
}

const MOVES = {
  async launch(world, st) {
    const k = newAttempt(st);
    const [t, n] = unkey(k);
    const w = treeOf(t);
    const s = st.before;
    // A fresh tree is prepared under its lock. The real provisioning call is prepareDone.
    if (s.trees[w].phase === "NoTree") return;
    const record = await world.record(w);
    if (!record) return fail("tree-missing", `${k} launched on ${w} without a registry record`);
    if (t !== "t2") {
      // The successor handover (subagent/tui-native.ts:3076). The predecessor's lease is
      // released, then the new attempt resumes the tree.
      const previous = record.childId;
      const prior = attemptOfChild.get(previous);
      if (s.attempts[prior]?.phase !== "Reaped")
        await world.m.worktrees.releaseWorktree(ROOT, taskId(t), previous);
      const stopped = Object.keys(s.attempts)
        .filter((a) => unkey(a)[0] === t && ["Stopped", "Reaped"].includes(s.attempts[a].phase))
        .map(childOf);
      const child = {
        taskId: taskId(t),
        childId: childOf(k),
        spec: {
          task: TASK_TEXT[t],
          cwd: record.cwd,
          worktree: true,
          worktreeInfo: {
            path: record.path,
            branch: record.branch,
            baseCommit: record.baseCommit,
            includedChanges: record.includedChanges,
            identity: { ownerSessionId: ROOT, taskId: record.taskId, childId: previous },
          },
        },
      };
      try {
        await world.provision(
          [child],
          ROOT,
          true,
          undefined,
          previous,
          world.activity(s, w, stopped),
        );
      } catch (error) {
        return fail("reuse-refused", `${k} resuming ${w}: ${message(error)}`);
      }
      return;
    }
    // t2 borrows the tree its owner, the current t1 attempt, works in.
    const parent = key(st.state.attempts[k].owner.value);
    const supervision = {
      sessionId: T1_SESSION,
      automaticWorktrees: true,
      self: { ownerSessionId: ROOT, taskId: taskId("t1"), childId: childOf(parent) },
      worktree: { ownerSessionId: ROOT, taskId: record.taskId, childId: record.childId },
    };
    const prior = n > 1 ? `t2#${n - 1}` : undefined;
    const info = prior && world.borrowInfo[prior];
    const child = {
      taskId: taskId("t2"),
      childId: childOf(k),
      spec: { task: TASK_TEXT.t2, cwd: info ? info.path : record.path, worktree: true },
    };
    try {
      if (info) {
        // A borrower's successor resumes its lease (subagent/tui-native.ts:3087).
        if (s.attempts[prior]?.phase !== "Reaped") await world.release(s, prior);
        child.spec.worktreeInfo = structuredClone(info);
        await world.provision(
          [child],
          T1_SESSION,
          true,
          supervision,
          childOf(prior),
          world.activity(s, w),
        );
      } else
        await world.provision(
          [child],
          T1_SESSION,
          false,
          supervision,
          undefined,
          world.activity(s, w),
        );
    } catch (error) {
      return fail("borrow-refused", `${k} borrowing ${w} from ${parent}: ${message(error)}`);
    }
    world.borrowInfo[k] = structuredClone(child.spec.worktreeInfo);
  },

  async prompt(world, st) {
    if (newAttempt(st)) return MOVES.launch(world, st);
  },

  async prepareDone(world, st) {
    const w = pickTree(st);
    const t = creatorTask(w);
    const k = `${t}#${st.before.trees[w].creator}`;
    const child = {
      taskId: taskId(t),
      childId: childOf(k),
      spec: { task: TASK_TEXT[t], cwd: world.repo, worktree: true },
    };
    try {
      await world.provision(
        [child],
        ROOT,
        false,
        undefined,
        undefined,
        world.activity(st.before, w),
      );
    } catch (error) {
      return fail(
        refusal("prepare-refused", message(error)),
        `${k} creating ${w}: ${message(error)}`,
      );
    }
    world.commits[w] = [];
  },

  // Preparation is one real call, so a rolled back preparation never reached the real code.
  async rollback() {},

  abandon: release,
  reap: release,
  autoReap: release,

  async edit(world, st) {
    const w = workTree(st);
    const record = await world.record(w);
    await fs.writeFile(join(record.path, `edit-${++world.edits}.txt`), `edit ${world.edits}\n`);
  },

  async commitWork(world, st) {
    const w = workTree(st);
    const record = await world.record(w);
    git(["add", "-A"], record.path);
    git(["commit", "-q", "-m", `work ${world.commits[w].length + 1}`], record.path);
    world.commits[w].push(git(["rev-parse", "HEAD"], record.path));
  },

  async openPr(world, st) {
    return push(world, st);
  },

  async pushPr(world, st) {
    return push(world, st);
  },

  // The PR merges at the head it was last pushed with. The forge reports that head and the
  // merged PR cleanup records it.
  async mergePr(world) {
    const result = world.m.prMachine.step(world.prState, {
      type: "observe",
      ref: PR.ref,
      observation: { event: "merged" },
      at: 0,
    });
    if (!result.accepted) throw new Error(result.reason);
    world.prState = result.state;
    world.mergedOid = result.state.prs[0].head;
  },

  // completeMergedWorktree (workflows/goal/pr-tool.ts:104) without the Goal and PR lookups.
  async markComplete(world, st) {
    const w = pickTree(st);
    const record = await world.record(w);
    const host = world.completionHost(st.before, w);
    const { completion } = world.m;
    try {
      await completion.markWorktreeComplete(host, record.taskId, `PR merged: ${PR.ref}`);
      await completion.requestMergedPrCleanup(host, record.taskId, {
        goalId: PR.goalId,
        ref: PR.ref,
        repository: PR.repository,
        branch: record.branch,
        head: world.mergedOid,
      });
    } catch (error) {
      return fail("mark-complete-refused", `${w}: ${message(error)}`);
    }
    // Cleanup runs right away. A blocked cleanup is kept for later, so it isn't a mismatch.
    await completion.cleanupCompletedWorktree(host, record.taskId);
  },

  // The real removal is one call, so it runs here and removeDone has nothing left to do.
  async removeStart(world, st) {
    const w = pickTree(st);
    const reason = await remove(world, st.before, w);
    if (reason) return fail(refusal("remove-refused", reason), `${w}: ${reason}`);
  },

  async removeDone() {},

  async deleteBranch(world, st) {
    const w = pickTree(st);
    const record = await world.record(w);
    if (!record.completion)
      return fail("delete-branch-refused", `${w} has no completion marker to clean up`);
    const host = world.completionHost(st.before, w);
    const result = await world.m.completion.cleanupCompletedWorktree(host, record.taskId);
    if (result.blockedReason)
      return fail(refusal("delete-branch-refused", result.blockedReason), result.blockedReason);
  },

  async forget(world, st) {
    const w = pickTree(st);
    const record = await world.record(w);
    await world.m.worktrees.pruneOwnedWorktrees(
      async (candidate) =>
        candidate.taskId === record?.taskId && !(await world.activity(st.before, w)()),
    );
    if (await world.record(w))
      return fail(
        "registry-record-not-forgotten",
        `${w} is removed and has nothing left to clean up, but its registry record stays`,
      );
  },

  // A crashed holder: another process takes the record lock and is killed while holding it.
  async parentCrash(world, st) {
    for (const w of TREES) {
      if (lockEpoch(st.before.trees[w]) === undefined) continue;
      await fs.mkdir(world.registry(), { recursive: true, mode: 0o700 });
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const { worktreeLock } = await import(${JSON.stringify(
            pathToFileURL(join(repoRoot, "shared/worktree-lock.ts")).href,
          )});
          if (!(await worktreeLock(process.argv[1]))) process.exit(3);
          process.stdout.write("held\\n");
          setInterval(() => {}, 1000);`,
          world.lockPath(ROOT, taskId(creatorTask(w))),
        ],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await Promise.race([
        new Promise((resolve) => child.stdout.once("data", resolve)),
        exited.then((code) => Promise.reject(new Error(`lock holder exited ${code}`))),
      ]);
      child.kill("SIGKILL");
      await exited;
    }
  },

  // A restarted Pi keeps nothing in memory. Everything the real code needs is on disk.
  async parentRestart() {},

  async takeOver(world, st) {
    const w = pickTree(st);
    const task = taskId(creatorTask(w));
    try {
      await world.m.worktrees.serialized(ROOT, task, async () => undefined);
    } catch (error) {
      return fail(refusal("take-over-refused", message(error)), `${w}: ${message(error)}`);
    }
  },
};

async function release(world, st) {
  const k = pickAttempt(st);
  try {
    await world.release(st.before, k);
  } catch (error) {
    return fail(refusal("release-refused", message(error)), `${k}: ${message(error)}`);
  }
}

async function push(world, st) {
  const record = await world.record("w1");
  git(["push", "-q", "-f", "origin", `refs/heads/${record.branch}`], world.repo);
  const head = world.commitOid("w1", record, st.state.prs.p1.head);
  const result = world.m.prMachine.step(world.prState ?? { prs: [] }, {
    type: "record",
    ref: PR.ref,
    at: 0,
    check: { verdict: "pending", pr: PR.ref, state: "open", head },
  });
  if (!result.accepted) throw new Error(result.reason);
  world.prState = result.state;
  world.prHead = result.state.prs[0].head;
}

// Removal through the path the real harness would use. Returns why it was refused.
async function remove(world, s, w) {
  const record = await world.record(w);
  if (!record) return "no registry record";
  if (record.completion) {
    // Merged PR cleanup, retried until it reaches cleaned (pr-tool.ts retryPendingMergedWorktrees).
    const host = world.completionHost(s, w);
    const result = await world.m.completion.cleanupCompletedWorktree(host, record.taskId);
    // A branch with commits past the merged head is kept after its tree is removed.
    if (["worktree-removed", "cleaned"].includes(result.phase)) return undefined;
    return result.blockedReason;
  }
  try {
    await world.reapRemove(s, w, record);
  } catch (error) {
    return message(error);
  }
}

// ---------------------------------------------------------------- Comparison
async function compareTree(world, st, w) {
  const s = st.state;
  const m = s.trees[w];
  const r = await world.project(w);
  const at = (detail) => `${w}: ${detail}`;
  if (["NoTree", "Preparing"].includes(m.phase)) {
    if (r.record) return fail("record-before-tree", at(`model ${m.phase}, real record exists`));
    return;
  }
  if (m.phase === "Forgotten") {
    if (r.record) return fail("registry-record-not-forgotten", at("real record still exists"));
    return;
  }
  if (!r.record) return fail("registry-record-missing", at(`model ${m.phase}, no real record`));
  if (r.completed !== m.completed)
    return fail("completion-mismatch", at(`model completed ${m.completed}, real ${r.completed}`));
  const attached = attachedKeys(m).filter((k) => !world.unattached.has(k));
  if (JSON.stringify(attached) !== JSON.stringify(r.attached)) {
    const extra = r.attached.filter((k) => !attached.includes(k));
    return fail(
      extra.length ? "attachment-not-released" : "attachment-missing",
      at(`model attached [${attached}], real [${r.attached}]`),
    );
  }
  if (m.phase === "Ready") {
    if (r.record.state !== "ready")
      return fail("tree-not-ready", at(`real record state ${r.record.state}`));
    // The merged PR cleanup may remove a completed tree before the model's removeStart. That is
    // fine only while the model would allow the removal too.
    if (!r.present && !mayRemove(s, w))
      return fail("removed-while-in-use", at("real tree removed while the model refuses it"));
  } else if (r.present) return fail("tree-not-removed", at(`model ${m.phase}, real tree exists`));
  if (m.branch && !r.branchOid && !(m.completed && branchMerged(s, w))) {
    const unmerged = m.tip > mergedHead(s, w);
    return fail(
      unmerged ? "branch-deleted-with-unmerged-commits" : "branch-deleted-early",
      at(`real branch deleted at tip ${m.tip}, merged PR head ${mergedHead(s, w)}`),
    );
  }
  if (!m.branch && r.branchOid) return fail("branch-not-deleted", at("real branch still exists"));
  if (r.branchOid && r.branchOid !== world.commitOid(w, r.record, m.tip))
    return fail("tip-mismatch", at(`real branch is not at model commit ${m.tip}`));
  if (r.present && r.dirty !== m.dirty)
    return fail("dirty-mismatch", at(`model dirty ${m.dirty}, real ${r.dirty}`));
}

async function compare(world, st, masked) {
  for (const w of TREES) {
    if (masked.has(w)) continue;
    const mismatch = await compareTree(world, st, w);
    if (mismatch) return { ...mismatch, tree: w };
  }
  const foreign = await world.foreignRecord();
  const present = foreign && (await exists(foreign.path));
  if (!present || JSON.stringify(foreign) !== JSON.stringify(world.foreign))
    return fail(
      "foreign-record-changed",
      `the other session's record changed: released ${foreign?.released}, present ${present}`,
    );
}

// ---------------------------------------------------------------- Probes
// Places where the model refuses a removal. The Work tab probe is read-only and mirrors the
// guard inside workflows/service.ts:1005-1012, which is a closure the adapter can't call. The
// reap probe runs the real guarded reap. A refused reap writes nothing, and one that removes the
// tree is a mismatch that ends the trace.
async function probe(world, st, masked) {
  const s = st.state;
  const found = [];
  for (const w of TREES) {
    if (masked.has(w)) continue;
    const m = s.trees[w];
    if (m.phase !== "Ready" || !s.up || !lockFree(m) || canRemoveStart(s, w)) continue;
    const record = await world.record(w);
    // A creator still attached is removed only by its own reap, which detaches it in the same
    // step. Only probe trees whose creator the real registry shows released.
    if (!record || !record.released || record.completion || !(await exists(record.path))) continue;
    const records = await world.m.worktrees.ownedWorktrees();
    const workTabRefuses = records.some((row) => row.path === record.path && !row.released);
    if (!workTabRefuses && !m.dirty) {
      const borrower = m.attached.some(([t]) => t === "t2");
      found.push({
        mutating: false,
        ...fail(
          borrower ? "remove-allowed-with-borrower" : "remove-allowed-while-in-use",
          `${w}: the Work tab guard allows removal, model attached [${attachedKeys(m)}]`,
        ),
      });
    }
    const reason = await remove(world, s, w);
    log(`probe ${w} at step ${st.index}: ${reason ? short(reason) : "removed"}`);
    if (!reason) {
      found.push({
        mutating: true,
        ...fail(
          m.dirty ? "reap-removed-dirty-tree" : "reap-removed-tree-in-use",
          `${w}: reap removed the tree, model attached [${attachedKeys(m)}] dirty ${m.dirty}`,
        ),
      });
      break;
    }
  }
  return found;
}

// ---------------------------------------------------------------- Replay
// Resyncs for known mismatches. Each brings the real state back in line with the model and
// returns true to retry the move. Rules without one mask their tree.
const RESYNC = {
  async "borrow-refused"(world, _w, st) {
    world.unattached.add(newAttempt(st));
    return false;
  },
  async "stale-lock-blocks"(world, w) {
    await fs.rm(world.lockPath(ROOT, taskId(creatorTask(w))), { recursive: true, force: true });
    return true;
  },
  async "registry-record-not-forgotten"(world, w) {
    await fs.rm(world.recordPath(ROOT, taskId(creatorTask(w))), { force: true });
    return false;
  },
};

// Runs one move and compares. Returns the first mismatch, with the tree it concerns.
async function runStep(world, st, masked) {
  const w = moveTree(st);
  const leaked = await leakedLock(world, st.before, masked);
  if (leaked) return leaked;
  const refused = await MOVES[st.move](world, st);
  // A lock the model doesn't hold isn't stale. Something leaked it.
  if (refused?.rule === "stale-lock-blocks" && w && lockFree(st.before.trees[w]))
    return { ...refused, rule: "lock-leaked", tree: w, byMove: true };
  if (refused) return { ...refused, tree: w, byMove: true };
  return await compare(world, st, masked);
}

// A record lock that exists while the model holds none. Checked before each move and after
// each probe, so the next move doesn't run into it first.
async function leakedLock(world, s, masked) {
  for (const w of TREES) {
    if (masked.has(w) || !lockFree(s.trees[w])) continue;
    if (lockHeld(world.lockPath(ROOT, taskId(creatorTask(w)))))
      return {
        ...fail("lock-leaked", `${w}: the record lock is held while the model holds none`),
        tree: w,
      };
  }
}

async function checkFailedOperationReleasesLock(world) {
  const creator = {
    taskId: taskId("t3"),
    childId: childId("t3", 1),
    spec: { task: "Lock cleanup probe", cwd: world.repo, worktree: true },
  };
  await world.provision([creator], ROOT, false, undefined, undefined, async () => false);
  await world.m.worktrees.releaseWorktree(ROOT, creator.taskId, creator.childId);
  const borrower = {
    taskId: taskId("t2"),
    childId: childId("t2", 1),
    spec: {
      task: "Refused lock cleanup probe",
      cwd: creator.spec.worktreeInfo.path,
      worktree: true,
      worktreeInfo: { ...creator.spec.worktreeInfo, borrowed: true },
    },
  };
  let refused = false,
    activityChecked = false;
  try {
    await world.provision([borrower], ROOT, true, undefined, undefined, async () => {
      activityChecked = true;
      return true;
    });
  } catch {
    refused = true;
  }
  if (!refused || !activityChecked)
    return fail("lock-probe-not-refused", "the conflicting borrower operation was not refused");
  try {
    await world.m.worktrees.releaseWorktree(ROOT, creator.taskId, creator.childId);
  } catch (error) {
    return fail("lock-leaked", `follow-up release failed after refusal: ${message(error)}`);
  }
}

export async function replay(steps, context, options = {}) {
  const known = options.known ?? new Set();
  const world = await World.create(context);
  const mismatches = [];
  const covered = new Set();
  if (context.coordinatorIntegrationFailure) {
    mismatches.push({
      rule: "coordinator-integration-borrowed-shared-checkout",
      step: 0,
      move: "coordinator-integration-probe",
      detail: context.coordinatorIntegrationFailure,
    });
    covered.add("coordinator-integration-probe");
  }
  const probed = new Set();
  const masked = new Set();
  let lastStep = 0;
  try {
    if (!context.failedOperationLockChecked) {
      context.failedOperationLockChecked = true;
      const probeWorld = await World.create(context);
      let failure;
      try {
        failure = await checkFailedOperationReleasesLock(probeWorld);
      } finally {
        await probeWorld.dispose();
        process.env[AGENT_ENV] = world.agent;
      }
      if (failure) mismatches.push({ ...failure, step: 0, move: "failed-operation-lock-probe" });
    }
    for (const st of steps.slice(1)) {
      const move = MOVES[st.move];
      if (!move) continue;
      const w = moveTree(st);
      if (w && masked.has(w)) continue;
      covered.add(st.move);
      lastStep = st.index;
      const at = { step: st.index, move: st.move };
      let mismatch = await runStep(world, st, masked);
      // A known mismatch: resync or mask, then go on. A resynced move is retried once.
      let stop = false;
      for (let round = 0; mismatch && !stop; round++) {
        const { tree, byMove, ...rest } = mismatch;
        mismatches.push({ ...rest, ...at });
        if (!known.has(mismatch.rule) || !tree || round > 1) {
          stop = true;
          break;
        }
        const resync = RESYNC[mismatch.rule];
        const retry = resync ? await resync(world, tree, st) : false;
        if (!resync) masked.add(tree);
        if (retry && byMove) mismatch = await runStep(world, st, masked);
        else mismatch = await compare(world, st, masked);
      }
      if (stop) break;
      for (const found of await probe(world, st, masked)) {
        if (!probed.has(found.rule))
          mismatches.push({ rule: found.rule, ...at, detail: found.detail });
        probed.add(found.rule);
        stop ||= found.mutating;
      }
      const leaked = await leakedLock(world, st.state, masked);
      if (leaked) {
        mismatches.push({ rule: leaked.rule, ...at, detail: leaked.detail });
        stop = true;
      }
      if (stop) break;
    }
  } finally {
    await world.dispose();
  }
  return { mismatches, covered: [...covered], lastStep };
}
