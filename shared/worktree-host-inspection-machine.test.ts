import assert from "node:assert/strict";
import { test } from "node:test";
import { step, type Event, type State } from "./worktree-host-machine.ts";
import type { OwnedWorktree } from "./subagent-worktrees.ts";
import { parsePorcelainStatus } from "../workflows/worktree/git.ts";
const state: State = { owner: "owner", allowed: [], ownerIds: [] };
const physical = { dev: "1", ino: "2", birthtimeMs: "3", gitDir: "/common/worktrees/worker" };
const checkout = { dev: "4", ino: "5", birthtimeMs: "6" };
const record = {
  ownerSessionId: "owner",
  taskId: "task",
  childId: "child",
  cwd: "/linked/worker",
  path: "/linked/worker",
  repo: "/linked/harness",
  commonDir: "/common",
  branch: "worker",
  physicalIdentity: physical,
  checkoutIdentity: checkout,
  released: true,
  state: "ready",
} as OwnedWorktree;
function accept(event: Event) {
  const result = step(state, event);
  assert.equal(result.ok, true);
  if (!result.ok) throw result.error;
  return result;
}
const reject = (event: Event) => assert.equal(step(state, event).ok, false);

test("owner match and service identity admission", () => {
  for (const observedOwner of ["owner", "other", ""])
    assert.equal(step(state, { type: "owner-match", observedOwner }).ok, observedOwner === "owner");
  for (const serviceOwner of [undefined, "owner", "other"])
    for (const recordOwner of ["owner", "other"])
      assert.equal(
        step(state, { type: "safety-service", serviceOwner, recordOwner }).ok,
        serviceOwner === "owner" && recordOwner === "owner",
      );
});
type Page = Extract<Event, { type: "safety-page" }>;
const task = {
  taskId: "task",
  childId: "child",
  attempt: 2,
  runtimeId: "epoch",
} as Page["snapshot"]["items"][number];
const page: Page = {
  type: "safety-page",
  record,
  page: 0,
  sourceAvailable: true,
  snapshot: {
    state: "available",
    sessionId: "owner",
    items: [task],
    stale: true,
  } as Page["snapshot"],
};
test("service pages reject unavailable or mismatched identities and missing source", () => {
  assert.deepEqual(accept(page).task, task);
  reject({ ...page, sourceAvailable: false });
  reject({ ...page, snapshot: { ...page.snapshot, state: "unavailable" } as Page["snapshot"] });
  reject({ ...page, snapshot: { ...page.snapshot, sessionId: "other" } });
  for (const items of [[], [{ ...task, taskId: "other" }], [{ ...task, childId: "other" }]]) {
    reject({ ...page, snapshot: { ...page.snapshot, items } });
    const snapshot = { ...page.snapshot, items, nextCursor: "next" };
    assert.equal(accept({ ...page, snapshot }).cursor, "next");
    reject({ ...page, page: 19, snapshot });
  }
});
type SourceEvent = Extract<Event, { type: "safety-source" }>;
const source = {
  ...task,
  cwd: record.cwd,
  reaped: true,
  status: "completed",
} as SourceEvent["source"];
test("verified source checks exact attempt runtime task child and linked cwd", () => {
  const event: SourceEvent = { type: "safety-source", record, task, source };
  for (const patch of [
    { taskId: "other" },
    { childId: "other" },
    { attempt: 1 },
    { runtimeId: null },
    { cwd: "/linked/harness" },
    { cwd: undefined },
  ])
    reject({ ...event, source: { ...source, ...patch } });
  for (const status of ["running", "completed", "failed", "cancelled", "lost"] as const)
    for (const reaped of [undefined, false, true]) {
      const safety = accept({ ...event, source: { ...source, status, reaped } }).safety!;
      assert.equal(safety.active, status === "running" || reaped !== true);
      assert.equal(safety.retained, false);
      assert.equal(!!safety.activeReason, status === "failed" && reaped !== true);
    }
});
test("directory provenance repository and ref safety", () => {
  for (const directory of [true, false])
    for (const symlink of [true, false])
      assert.equal(
        step(state, { type: "directory", directory, symlink }).ok,
        directory && !symlink,
      );
  accept({ type: "provenance", record, absolute: true });
  reject({ type: "provenance", record, absolute: false });
  for (const patch of [{ branch: "" }, { repo: record.path }, { physicalIdentity: undefined }])
    reject({ type: "provenance", record: { ...record, ...patch }, absolute: true });
  for (const common of [true, false]) {
    accept({ type: "repository", expected: "/common", observed: "/common", common });
    reject({ type: "repository", expected: "/common", observed: "/other", common });
  }
  for (const packed of [true, false])
    for (const file of [true, false])
      for (const symlink of [true, false])
        assert.equal(step(state, { type: "ref-file", file, symlink, packed }).ok, file && !symlink);
});
test("idle reserved root classification", () => {
  for (const reserved of [true, false])
    for (const idle of [true, false])
      for (const pending of [true, false])
        assert.equal(
          accept({ type: "idle-root", reserved, idle, pending }).flag,
          reserved && idle && !pending,
        );
});
test("tree inventory classifies missing replaced locked prunable and overlapping trees", () => {
  const own = { path: record.path, branch: record.branch, overlaps: true };
  for (const exists of [true, false]) {
    assert.equal(accept({ type: "trees", record, exists, trees: [] }).flag, exists);
    assert.equal(accept({ type: "trees", record, exists, trees: [own] }).flag, !exists);
  }
  for (const patch of [{ branch: "other" }, { lockedReason: "" }, { prunableReason: "" }])
    assert.equal(
      accept({ type: "trees", record, exists: true, trees: [{ ...own, ...patch }] }).flag,
      true,
    );
  for (const overlaps of [true, false])
    for (const branch of ["worker", "other"])
      assert.equal(
        accept({
          type: "trees",
          record,
          exists: true,
          trees: [own, { path: "/linked/other", branch, overlaps }],
        }).flag,
        overlaps || branch === "worker",
      );
});
test("physical identity compares opaque linked harness and worker observations", () => {
  const event: Extract<Event, { type: "physical" }> = {
    type: "physical",
    record,
    path: record.path,
    gitDir: physical.gitDir,
    physical,
    checkout,
    common: record.commonDir,
  };
  assert.equal(accept(event).flag, false);
  for (const patch of [
    { path: record.repo },
    { gitDir: "/other" },
    { common: "/other" },
    { physical: { ...physical, ino: "changed" } },
    { checkout: { ...checkout, ino: "changed" } },
  ])
    assert.equal(accept({ ...event, ...patch }).flag, true);
  assert.equal(
    accept({
      ...event,
      record: { ...record, checkoutIdentity: undefined },
      checkout: { ...checkout, ino: "other" },
    }).flag,
    false,
  );
});
test("status artifact filtering preserves protected and renamed paths", () => {
  const result = accept({
    type: "inventory",
    entries: [
      "!! ignored/",
      "?? __pycache__/x.pyc",
      "?? nested/__pycache__/x.pyo",
      " M tracked",
      "R  new -> literal",
      "R  old",
      "initialized submodule: module",
      "index flag skip-worktree: hidden",
      "?",
      "",
      "?? x.pyc",
    ],
  });
  assert.equal(result.flag, true);
  assert.deepEqual(result.ignored, ["ignored"]);
  assert.deepEqual(result.remaining, [
    "tracked",
    "new -> literal",
    "old",
    "module",
    "hidden",
    "?",
    "x.pyc",
  ]);
  const clean = accept({ type: "inventory", entries: ["!! ignored/", "?? __pycache__/x.pyc"] });
  assert.equal(clean.flag, false);
  assert.deepEqual(clean.remaining, []);
  assert.deepEqual(
    accept({
      type: "bytecode-files",
      paths: [
        "x.pyc",
        "__pycache__/x.pyc",
        "nested/__pycache__/x.pyo",
        "__pycache__/x.py",
        "__pycache__/sub/x.pyc",
      ],
    }).remaining,
    ["__pycache__/x.pyc", "nested/__pycache__/x.pyo"],
  );
});
test("NUL porcelain status preserves literal paths and both rename and copy paths", () => {
  assert.deepEqual(
    parsePorcelainStatus(
      [
        '?? quoted " path',
        "?? line\nbreak",
        "?? tab\tpath",
        "R  renamed -> literal",
        "old name",
        "C  copied",
        "source name",
      ].join("\0") + "\0",
    ),
    [
      '?? quoted " path',
      "?? line\nbreak",
      "?? tab\tpath",
      "R  renamed -> literal",
      "R  old name",
      "C  copied",
      "C  source name",
    ],
  );
});
test("directory artifacts return only observation and traversal effects", () => {
  const base: Extract<Event, { type: "artifact" }> = {
    type: "artifact",
    path: "untracked",
    directory: false,
    tracked: ["tracked", "dir/file"],
    ignored: ["ignored"],
  };
  for (const directory of [true, false])
    assert.equal(accept({ ...base, directory, path: ".git" }).effect, "skip");
  for (const path of ["ignored", "ignored/sub"])
    for (const directory of [true, false])
      assert.equal(
        accept({ ...base, directory, path }).effect,
        directory ? "ignored-container" : "retain",
      );
  // Known build output may go with its contents; an ignored file of that name still blocks.
  const generated = { ...base, ignored: ["target", "pkg/node_modules", "notes"] };
  for (const path of ["target", "target/debug", "pkg/node_modules"])
    assert.equal(accept({ ...generated, directory: true, path }).effect, "skip");
  assert.equal(accept({ ...generated, directory: false, path: "target" }).effect, "retain");
  assert.equal(
    accept({ ...generated, directory: true, path: "notes" }).effect,
    "ignored-container",
  );
  const ignoredAncestor = { ...base, ignored: ["issues/plans"] };
  assert.equal(
    accept({ ...ignoredAncestor, directory: true, path: "issues" }).effect,
    "ignored-container",
  );
  assert.equal(
    accept({ ...ignoredAncestor, directory: true, path: "issues", tracked: ["issues/file"] })
      .effect,
    "recurse",
  );
  assert.equal(accept({ ...base, path: "tracked" }).effect, "skip");
  assert.equal(accept(base).effect, "retain");
  assert.equal(accept({ ...base, directory: true, path: "dir" }).effect, "recurse");
  assert.equal(accept({ ...base, directory: true }).effect, "bytecode");
  for (const bytecodeOnly of [true, false])
    assert.equal(
      accept({ ...base, directory: true, bytecodeOnly }).effect,
      bytecodeOnly ? "skip" : "retain",
    );
});
test("ignored subtree entries select recursion and retain files or symlinks", () => {
  assert.equal(
    accept({ type: "ignored-subtree-entry", directory: true, file: false, symlink: false }).effect,
    "recurse",
  );
  for (const [directory, file, symlink] of [
    [false, true, false],
    [false, false, true],
    [true, false, true],
    [false, false, false],
  ] as const) {
    const result = accept({ type: "ignored-subtree-entry", directory, file, symlink });
    assert.equal(result.effect, "retain");
    assert.equal(result.flag, false);
  }
});
test("ignored subtree directory decisions preserve files, unrelated empties and errors", () => {
  const decide = (path: string, ignoredPaths: string[], entries: boolean[], error?: string) =>
    step(state, { type: "ignored-subtree-directory", path, ignoredPaths, entries, error });
  assert.equal(decide("issues/plans", ["issues/plans"], []).effect, "skip");
  assert.equal(decide("issues/plans/nested", ["issues/plans"], []).effect, "skip");
  assert.equal(decide("issues/plans", ["issues/plans"], [true]).effect, "skip");
  assert.equal(decide("issues", ["issues/plans"], [true]).effect, "skip");
  assert.equal(decide("issues", ["issues/plans"], []).effect, "retain");
  assert.equal(decide("issues/plans", ["issues/plans"], [false]).effect, "retain");
  const emptyIgnoredDirectory = decide("issues/plans", ["issues/plans"], []).flag!;
  const unrelatedEmptySibling = decide("issues/other", ["issues/plans"], []).flag!;
  assert.equal(emptyIgnoredDirectory, true);
  assert.equal(unrelatedEmptySibling, false);
  assert.equal(
    decide("issues", ["issues/plans"], [emptyIgnoredDirectory, unrelatedEmptySibling]).effect,
    "retain",
  );
  assert.equal(decide("issues", ["issues/plans"], [], "permission denied").ok, false);
});
test("bytecode directories require nonempty cache-only descendants", () => {
  for (const cache of [true, false])
    for (const file of [true, false])
      for (const directory of [true, false])
        for (const name of ["x.pyc", "x.pyo", "x.py", "x.pyc.tmp"])
          for (const nested of [undefined, true, false]) {
            const result = accept({
              type: "bytecode-entry",
              parent: cache ? "/nested/__pycache__" : "/nested",
              file,
              directory,
              name,
              nested,
            });
            assert.equal(
              result.flag,
              cache ? file && /\.py[co]$/.test(name) : directory && nested === true,
            );
            assert.equal(
              result.effect,
              !cache && directory && nested === undefined ? "recurse" : "skip",
            );
          }
  assert.equal(accept({ type: "bytecode-directory", count: 0, entries: [] }).flag, false);
  assert.equal(accept({ type: "bytecode-directory", count: 2, entries: [true, true] }).flag, true);
  assert.equal(
    accept({ type: "bytecode-directory", count: 2, entries: [true, false] }).flag,
    false,
  );
});
const inspection: Extract<Event, { type: "inspection" }> = {
  type: "inspection",
  record,
  reserved: false,
  idleRoot: false,
  cwdWithin: false,
  extra: { active: false, retained: false },
  processActive: false,
  processFailed: false,
  facts: {
    remainingFiles: false,
    remainingPaths: [],
    identityChanged: false,
    worktreeExists: true,
  },
};
test("inspection retention and activity keep unknown distinct from inactive", () => {
  const clean = accept(inspection).inspection!;
  assert.equal(clean.active, false);
  assert.equal(clean.retained, false);
  for (const patch of [{ retain: true }, { state: "failed" as const }, { error: "failure" }])
    assert.equal(
      accept({ ...inspection, record: { ...record, ...patch } }).inspection!.retained,
      true,
    );
  for (const reserved of [true, false]) {
    const result = accept({
      ...inspection,
      reserved,
      extra: { active: true, retained: true },
    }).inspection!;
    assert.equal(result.active, !reserved);
    assert.equal(result.retained, !reserved);
  }
  for (const processActive of [true, undefined])
    assert.equal(accept({ ...inspection, processActive }).inspection!.active, true);
  assert.equal(accept({ ...inspection, extra: undefined }).inspection!.active, true);
  for (const idleRoot of [true, false])
    assert.equal(
      accept({ ...inspection, cwdWithin: true, idleRoot }).inspection!.active,
      !idleRoot,
    );
  const borrower = { ownerSessionId: "owner", taskId: "borrower", childId: "child" };
  for (const reserved of [true, false])
    for (const released of [true, false])
      for (const exact of [true, false])
        assert.equal(
          accept({
            ...inspection,
            reserved,
            borrower: exact ? borrower : undefined,
            record: { ...record, borrowers: [{ ...borrower, released }] },
          }).inspection!.active,
          !released && !(reserved && exact),
        );
});
test("inspection failure provenance and fields are preserved", () => {
  for (const reserved of [true, false]) {
    const result = accept({ ...inspection, reserved, safetyError: "safety" }).inspection!;
    assert.equal(result.activityUnavailable, reserved ? undefined : "safety");
    for (const processError of [undefined, "process"])
      assert.equal(
        accept({
          ...inspection,
          reserved,
          safetyError: "safety",
          processFailed: true,
          processError,
        }).inspection!.activityUnavailable,
        processError,
      );
  }
  const facts = {
    ...inspection.facts,
    remainingFiles: true,
    remainingPaths: ["file"],
    identityChanged: true,
    worktreeExists: false,
    branchOid: "oid",
    branchIdentity: "identity",
    branchFsType: "fs",
  };
  const result = accept({
    ...inspection,
    facts,
    extra: { active: true, retained: false, activeReason: "reason" },
  }).inspection!;
  for (const key of Object.keys(facts) as (keyof typeof facts)[])
    assert.deepEqual(result[key], facts[key]);
  assert.equal(result.activeReason, "reason");
  assert.equal(result.branchName, record.branch);
  assert.equal(result.released, true);
  assert.equal(result.owned, true);
});
