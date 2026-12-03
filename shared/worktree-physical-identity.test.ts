import assert from "node:assert/strict";
import { test } from "node:test";
import {
  NFS_FILESYSTEM_TYPE,
  sameWorktreeBranchIdentity,
  unverifiableLegacyNfsBranch,
} from "./worktree-physical-identity.ts";

const oid = "a".repeat(40);
const before = "1".repeat(64);
const after = "2".repeat(64);

test("a legacy snapshot refuses changed branch history on NFS", () => {
  const legacy = { branchOid: oid, branchIdentity: before };
  const observed = { branchOid: oid, branchIdentity: after, branchFsType: NFS_FILESYSTEM_TYPE };
  assert.equal(sameWorktreeBranchIdentity(legacy, observed), false);
  assert.equal(unverifiableLegacyNfsBranch(legacy, observed), true);
});

test("a legacy snapshot without a fingerprint refuses an NFS ref", () => {
  const legacy = { branchOid: oid };
  const observed = { branchOid: oid, branchIdentity: after, branchFsType: NFS_FILESYSTEM_TYPE };
  assert.equal(sameWorktreeBranchIdentity(legacy, observed), false);
});

test("an unchanged branch still matches for legacy and current snapshots", () => {
  const observed = { branchOid: oid, branchIdentity: before, branchFsType: NFS_FILESYSTEM_TYPE };
  assert.equal(
    sameWorktreeBranchIdentity({ branchOid: oid, branchIdentity: before }, observed),
    true,
  );
  assert.equal(sameWorktreeBranchIdentity(observed, observed), true);
  assert.equal(
    unverifiableLegacyNfsBranch({ branchOid: oid, branchIdentity: before }, observed),
    false,
  );
});
