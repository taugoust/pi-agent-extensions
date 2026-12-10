import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSavedGoalRepository,
  validatePersistedRepositoryRoots,
  validateSavedGoalRepositories,
} from "./repositories.ts";

function init(root: string) {
  mkdirSync(root, { recursive: true });
  execFileSync("git", ["init", "--quiet", root]);
}

test("saved Goal scope defaults only to cwd repository and explicit roots stay exact", async () => {
  const parent = mkdtempSync(join(tmpdir(), "saved-goal-repos-"));
  try {
    const first = join(parent, "first");
    const sibling = join(parent, "sibling");
    init(first);
    init(sibling);
    assert.equal(await defaultSavedGoalRepository(first), first);
    assert.equal(await defaultSavedGoalRepository(parent), undefined);
    assert.deepEqual(await validateSavedGoalRepositories([first]), [first]);
    assert.deepEqual(validatePersistedRepositoryRoots([first]), [first]);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});

test("scope rejects duplicates, overlap, non-roots and symlink substitutions", async () => {
  const parent = mkdtempSync(join(tmpdir(), "saved-goal-repos-invalid-"));
  try {
    const root = join(parent, "root");
    const nested = join(root, "nested");
    init(root);
    init(nested);
    await assert.rejects(validateSavedGoalRepositories([root, root]), /unique/);
    await assert.rejects(validateSavedGoalRepositories([root, nested]), /overlap/);
    await assert.rejects(validateSavedGoalRepositories([root, join(parent, "missing")]), /ENOENT/);
    assert.equal(validatePersistedRepositoryRoots(["relative"]), undefined);
    assert.equal(validatePersistedRepositoryRoots([root, root]), undefined);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
