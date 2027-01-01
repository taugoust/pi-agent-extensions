import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { TaskNameStore } from "./task-name-store.ts";
import { withoutSubagentNames, subagentResultPresentation } from "./tui-names.ts";

const identity = {
  ownerSessionId: "owner",
  taskId: "task",
  groupId: "group",
  childId: "child",
  attempt: 1,
  runtimeId: "runtime",
  workerEpoch: "epoch",
};

test("task-name flock bounds async contention and survives holder death", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "task-name-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskNameStore(join(root, "workers", "one"), identity);
  await store.claim("Parallel Task");
  const path = join(store.root, ".write-lock");
  const inode = lstatSync(path).ino;
  const owner = spawn("flock", ["--no-fork", path, "sh", "-c", "echo held; read release"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(owner, "close");
  t.after(() => owner.kill("SIGKILL"));
  await once(owner.stdout!, "data");
  await assert.rejects(store.rename("Blocked", 1, "pi"), Error);
  assert.equal(store.read()!.revision, 1);
  assert.equal(lstatSync(path).ino, inode);
  const pending = store.rename("After Crash", 1, "pi");
  await setImmediate();
  owner.kill("SIGKILL");
  await exited;
  assert.equal((await pending).revision, 2);
  assert.equal(lstatSync(path).ino, inode);
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const other = new TaskNameStore(join(root, "workers", "two"), { ...identity, taskId: "other" });
  const names = await Promise.all([
    store.rename("Parallel Task", 2, "pi"),
    other.claim("Parallel Task"),
  ]);
  assert.equal(new Set(names.map((name) => name.alias)).size, 2);
  const renames = await Promise.all([
    store.rename("First", 3, "pi"),
    store.rename("Second", 3, "paseo"),
  ]);
  assert.deepEqual(renames.map((name) => name.revision).sort(), [4, 5]);
  const successor = new TaskNameStore(join(root, "workers", "next"), { ...identity, attempt: 2 });
  assert.equal((await successor.claim("Resumed")).attempt, 2);
  await assert.rejects(store.rename("Stale", 4, "pi"), Error);
});

test("task-name locks reject nonprivate files, symlinks and directories", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "task-name-unsafe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new TaskNameStore(join(root, "workers", "one"), identity);
  await store.claim("Original");
  const path = join(store.root, ".write-lock");
  chmodSync(path, 0o644);
  await assert.rejects(store.rename("Public", 1, "pi"), Error);
  rmSync(path);
  symlinkSync(store.path, path);
  await assert.rejects(store.rename("Linked", 1, "pi"), Error);
  rmSync(path);
  mkdirSync(path, { mode: 0o700 });
  await assert.rejects(store.rename("Directory", 1, "pi"), Error);
  assert.equal(store.read()!.revision, 1);
});

test("terminal presentation preserves arbitrary worker answers and fallback payloads", () => {
  const group = {
    job_id: "subagent-job-internal",
    mode: "parallel",
    children: [
      {
        child: 1,
        child_id: "child-one",
        task_id: "task-one",
        displayName: "Old Name",
        task: "Urgent instructions",
        attempt: 1,
      },
      {
        child: 2,
        child_id: "child-two",
        task_id: "task-two",
        displayName: "Other Name",
        task: "Other work",
        attempt: 1,
      },
    ],
  };
  const answer = "Real answer with task-one as data.";
  const body =
    "subagent-job-internal completed\n1. child-one task_id=task-one completed\n" +
    answer +
    "\n2. Other Name completed";
  const text = subagentResultPresentation(body, group, (child) =>
    child.child_id === "child-one" ? "New Canonical Name" : undefined,
  );
  assert.ok(text.includes(answer));
  assert.equal(
    subagentResultPresentation(
      "parallel running (background) job_id=subagent-job-internal\n" +
        "2. Other Name pending child_id=child-two",
      group,
      () => undefined,
    ),
    "parallel running (background)\n2. Other Name pending",
  );
  assert.equal(
    subagentResultPresentation("Worker answer", undefined, () => undefined),
    "Worker answer",
  );
});

test(
  "bridge-independent dispatch strips both naming fields " + "without mutating nested requests",
  () => {
    const params = {
      displayName: "Root Work",
      name: "root",
      tasks: [{ displayName: "Parser Review", name: "parser", task: "Work" }],
    };
    assert.deepEqual(withoutSubagentNames(params), { tasks: [{ task: "Work" }] });
    assert.equal(params.tasks[0].displayName, "Parser Review");
  },
);
