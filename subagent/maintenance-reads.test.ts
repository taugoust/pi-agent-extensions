import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TuiNativeManager, maintainNativeGroups } from "./tui-native.ts";
import {
  initializeNativeGroupStore,
  cleanupNativeGroupMembership,
  publishNativeGroupMembership,
  readNativeOwnerGroups,
  readNativeTaskGroups,
} from "./native-group-store.ts";
import { ownerLockPath, takeOwnerLock } from "./owner-lock.ts";

function fixture(t: any, alive = false) {
  const root = mkdtempSync(join(tmpdir(), "pi-reads-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "groups"), { mode: 0o700 });
  mkdirSync(join(root, "workers"), { mode: 0o700 });
  const count = Number(process.env.PI_MAINTENANCE_GROUPS ?? 8);
  const groups: any[] = Array.from({ length: count }, (_, n) => {
    const id = (n + 1).toString(16).padStart(24, "0");
    const group = {
      version: 1,
      id: `subagent-job-${id}`,
      owner: `foreign-${n + 1}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      mode: "single",
      background: true,
      cancelled: false,
      parentOwnerToken: "2147483000:1",
      caller: { kind: "headless" },
      operatorEnabled: false,
      launcher: "test",
      launchMode: "none",
      children: [
        {
          childId: `subagent-child-${id}`,
          taskId: `subagent-task-${id}`,
          attempt: 1,
          directory: join(root, "workers", id),
          spec: { task: `task ${n + 1}`, cwd: root },
          state: "completed",
          started: false,
          reaped: false,
          operatorCapability: "a".repeat(64),
          notifiedSequence: 0,
        },
      ],
    };
    writeFileSync(join(root, "groups", `${group.id}.json`), JSON.stringify(group), {
      mode: 0o600,
    });
    if (alive) {
      const release = takeOwnerLock(ownerLockPath(root, group.owner))!;
      t.after(release);
    }
    return group;
  });
  const directories = Number(process.env.PI_MAINTENANCE_WORKERS ?? 0);
  for (let n = 1; n <= directories; n++)
    mkdirSync(join(root, "workers", n.toString(16).padStart(24, "0")), { mode: 0o700 });
  initializeNativeGroupStore(root);
  const manager: any = new TuiNativeManager(
    root,
    () => "native",
    () => true,
    4,
  );
  manager.owner = "current-owner";
  const reads = new Map<string, number>();
  const read = manager.readGroupFromDisk.bind(manager);
  manager.readGroupFromDisk = (id: string) => {
    reads.set(id, (reads.get(id) ?? 0) + 1);
    return read(id);
  };
  let scans = 0;
  const refresh = manager.hostGroupInventory.bind(manager);
  manager.hostGroupInventory = () => {
    scans++;
    return refresh();
  };
  manager.observe = async () => {};
  manager.tmux.stopUncommittedStartup = async () => {};
  return {
    manager,
    groups,
    reads,
    scans: () => scans,
    total: () => [...reads.values()].reduce((sum, n) => sum + n, 0),
    reset() {
      reads.clear();
      scans = 0;
    },
  };
}

test("dead-owner sweep reads the full inventory once, not once per owner", async (t) => {
  const f = fixture(t, true);
  await f.manager.reapDeadOwnerGroups("current-owner");
  t.diagnostic(`Sweep groups = ${f.groups.length}, reads = ${f.total()}, scans = ${f.scans()}`);
  assert.equal(f.scans(), 1);
  assert.equal(f.total(), f.groups.length);
  assert.ok([...f.reads.values()].every((count) => count === 1));
});

test("idle sweeps do not retry reaped worktrees or an unchanged failed child", async (t) => {
  const f = fixture(t);
  for (const [index, group] of f.groups.entries()) {
    const child = group.children[0];
    child.reaped = index !== 0;
    child.state = index === 0 ? "failed" : "completed";
    child.spec.worktree = true;
    child.spec.cleanupWorktreesOnReap = true;
    writeFileSync(join(f.manager.root, "groups", `${group.id}.json`), JSON.stringify(group), {
      mode: 0o600,
    });
  }
  let calls = 0;
  f.manager.reapChild = async (_group: any, child: any) => {
    calls++;
    if (!child.reaped) throw new Error("Private fixture keeps the failed child's worktree");
  };
  for (let pass = 0; pass < 60; pass++) await f.manager.reapDeadOwnerGroups("current-owner");
  t.diagnostic(`60 idle sweeps with ${f.groups.length} groups. Reap calls = ${calls}`);
  assert.equal(calls, 1);
  const failed = f.manager.readGroupFromDisk(f.groups[0].id);
  assert.equal(
    failed.children[0].autoReapRefusalState,
    f.manager.autoReapState(failed.children[0]),
  );
  await assert.rejects(f.manager.reapStoppedDescendants([failed], { requireAll: true }));
  assert.equal(calls, 2, "an explicit reap still retries a refused child");
  const retained = f.manager.readGroupFromDisk(f.groups[1].id);
  await f.manager.reapStoppedDescendants([retained], { requireAll: true });
  assert.equal(calls, 2, "launch options alone do not prove an outstanding worktree");

  const restarted: any = new TuiNativeManager(
    f.manager.root,
    () => "native",
    () => true,
    4,
  );
  restarted.owner = "current-owner";
  restarted.observe = async () => {};
  restarted.reapChild = async () => calls++;
  await restarted.reapDeadOwnerGroups("current-owner");
  assert.equal(calls, 2, "the failure fence survives manager reconstruction");
});

test("descendant observation shares inventory but rereads each persisted target", async (t) => {
  const f = fixture(t);
  await f.manager.observeDescendants("current-owner", true, f.groups);
  assert.equal(f.scans(), 0);
  // Exact target comparison and the independent compare-before-write guard both stay fresh.
  assert.equal(f.total(), 2 * f.groups.length);
  assert.ok([...f.reads.values()].every((count) => count === 2));
});

test("descendant reap shares inventory and retains exact target fences", async (t) => {
  const f = fixture(t);
  assert.equal(await f.manager.reapStoppedDescendants(f.groups, { requireAll: true }), true);
  assert.equal(f.scans(), 0);
  // Existing reads and compare-before-write guards at three fences remain exact.
  assert.equal(f.total(), 7 * f.groups.length);
  assert.ok([...f.reads.values()].every((count) => count === 7));
});

function worktreeFixture(t: any) {
  const f = fixture(t);
  f.manager.descendantGroups = (_owner: string, _roots: any[], owners: Set<string>) => {
    owners.add(f.groups[1].owner);
    return [f.groups[1]];
  };
  f.manager.runWorktreeReap = async () => ({
    removed: [],
    blocked: [],
    remaining: [],
    remainingWorktrees: [],
    retainedParentWorktrees: [],
  });
  return f;
}

test("worktree cleanup rereads only the relevant owner at each activity fence", async (t) => {
  const f = worktreeFixture(t);
  await f.manager.reconcileWorktrees(f.groups[0], f.groups[0].children[0], {});
  assert.equal(f.scans(), 0);
  t.diagnostic(`Worktree fence point reads ${JSON.stringify([...f.reads])}`);
  assert.equal(f.total(), 7);
  assert.equal(f.reads.get(f.groups[0].id), 3);
  assert.equal(f.reads.get(f.groups[1].id), 4);
  assert.ok(f.groups.slice(2).every((group) => !f.reads.has(group.id)));
});

test("worktree fences discover a new group published after the inventory scan", async (t) => {
  const f = worktreeFixture(t);
  let cleanup = false;
  f.manager.runWorktreeReap = async () => (cleanup = true);
  const group = { ...f.groups[1], id: `subagent-job-${"f".repeat(24)}` };
  f.manager.descendantGroups = (_owner: string, _roots: any[], owners: Set<string>) => {
    owners.add(group.owner);
    return [f.groups[1], group];
  };
  const lease = f.manager.observerLease.bind(f.manager);
  f.manager.observerLease = (owner: string) => {
    publishNativeGroupMembership(f.manager.root, group);
    writeFileSync(join(f.manager.root, "groups", `${group.id}.json`), JSON.stringify(group), {
      mode: 0o600,
    });
    return lease(owner);
  };
  await assert.rejects(f.manager.reconcileWorktrees(f.groups[0], f.groups[0].children[0], {}));
  assert.equal(cleanup, false);
});

test("explicit reap shares one inventory across both finished children", async (t) => {
  const f = fixture(t);
  const group = f.manager.loadRetainedGroup(f.groups[0].id);
  f.manager.owner = group.owner;
  group.mode = "parallel";
  group.children.push({
    ...group.children[0],
    childId: `subagent-child-${"f".repeat(24)}`,
    taskId: `subagent-task-${"f".repeat(24)}`,
    directory: join(f.manager.root, "workers", "f".repeat(24)),
    spec: { ...group.children[0].spec },
  });
  for (const child of group.children) child.spec.cleanupWorktreesOnReap = true;
  f.manager.save(group);
  f.manager.runWorktreeReap = async () => ({
    removed: [],
    blocked: [],
    remaining: [],
    remainingWorktrees: [],
    retainedParentWorktrees: [],
  });
  f.reset();
  const result = await f.manager.operation({ operation: "reap", job_id: group.id }, group.owner);
  assert.notEqual(result?.isError, true);
  assert.equal(f.scans(), 0);
  assert.ok(f.groups.slice(1).every((other) => !f.reads.has(other.id)));
  assert.ok(f.manager.readGroupFromDisk(group.id).children.every((child: any) => child.reaped));
});

test("owner, job, child and task reads ignore unrelated retained owners", async (t) => {
  const f = fixture(t);
  const group = f.groups[0];
  const evidence = new Set<string>();
  assert.deepEqual(readNativeOwnerGroups(f.manager.root, group.owner, evidence), [group.id]);
  assert.ok([...evidence].some((path) => path.endsWith("complete.json")));
  assert.equal(evidence.size, 5);
  const fresh: any = new TuiNativeManager(
    f.manager.root,
    () => "native",
    () => true,
    4,
  );
  t.after(() => fresh.shutdown());
  for (const params of [
    { job_id: group.id },
    { child_id: group.children[0].childId },
    { task_id: group.children[0].taskId },
  ]) {
    f.manager.loadRetainedTarget(group.owner, params);
    assert.equal(f.manager.groups.size, 1);
  }
  assert.deepEqual(readNativeTaskGroups(f.manager.root, group.children[0].taskId), [group.id]);
  assert.deepEqual(await f.manager.observeDescendants("current-owner", false, []), []);
  assert.equal(await f.manager.reapStoppedDescendants([]), true);
  assert.equal(f.scans(), 0);
  assert.equal(f.total(), 1);
  t.diagnostic(`Keyed lookups with ${f.groups.length} retained owners read ${f.total()} group`);
});

test("membership publication and retained transition never hide a published group", async (t) => {
  const f = fixture(t);
  const group = { ...f.groups[0], id: `subagent-job-${"e".repeat(24)}` };
  publishNativeGroupMembership(f.manager.root, group);
  assert.equal(f.manager.loadRetainedGroup(group.id), undefined);
  writeFileSync(join(f.manager.root, "groups", `${group.id}.json`), JSON.stringify(group), {
    mode: 0o600,
  });
  const marker = join(f.manager.root, "group-membership-v1", "complete.json");
  rmSync(marker);
  assert.throws(() => readNativeOwnerGroups(f.manager.root, group.owner));
  assert.throws(
    () =>
      new TuiNativeManager(
        f.manager.root,
        () => "native",
        () => false,
        4,
      ),
  );
  initializeNativeGroupStore(f.manager.root);
  assert.deepEqual(
    new Set(readNativeOwnerGroups(f.manager.root, group.owner)),
    new Set([f.groups[0].id, group.id]),
  );
  rmSync(join(f.manager.root, "groups", `${group.id}.json`));
  assert.equal(f.manager.loadRetainedGroup(group.id), undefined);
  const release = takeOwnerLock(ownerLockPath(f.manager.root, group.owner))!;
  try {
    cleanupNativeGroupMembership(f.manager.root);
    assert.equal(readNativeOwnerGroups(f.manager.root, group.owner).length, 2);
  } finally {
    release();
  }
  cleanupNativeGroupMembership(f.manager.root);
  assert.deepEqual(readNativeOwnerGroups(f.manager.root, group.owner), [f.groups[0].id]);
});

test("standalone maintenance reads complete retained inventory", async (t) => {
  const f = fixture(t, true);
  const seen = new Set<string>();
  const prototype = TuiNativeManager.prototype as any;
  const read = prototype.readGroupFromDisk;
  t.mock.method(prototype, "readGroupFromDisk", function (this: any, id: string) {
    seen.add(id);
    return read.call(this, id);
  });
  assert.deepEqual(await maintainNativeGroups(f.manager.root), []);
  assert.deepEqual(seen, new Set(f.groups.map((group) => group.id)));
});
