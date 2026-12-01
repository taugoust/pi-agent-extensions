export type WorktreeDirectoryIdentity = {
  dev: string;
  ino: string;
  birthtimeMs: string;
  fsType?: string;
};

export type WorktreePhysicalIdentity = WorktreeDirectoryIdentity & {
  gitDir?: string;
};

export const NFS_FILESYSTEM_TYPE = String(0x6969);

export const isNfsFileSystemType = (type: string | undefined) => type === NFS_FILESYSTEM_TYPE;

/** Compare a directory identity while accounting for NFS device numbers varying across hosts. */
export function sameWorktreeDirectoryIdentity(
  expected: WorktreeDirectoryIdentity | undefined,
  observed: WorktreeDirectoryIdentity,
): boolean {
  if (!expected || expected.ino !== observed.ino || expected.birthtimeMs !== observed.birthtimeMs)
    return false;

  if (expected.fsType !== undefined && expected.fsType !== observed.fsType) return false;
  const nfs = isNfsFileSystemType(expected.fsType) && isNfsFileSystemType(observed.fsType);
  const legacyNfs = expected.fsType === undefined && isNfsFileSystemType(observed.fsType);
  return expected.dev === observed.dev || nfs || legacyNfs;
}

export type WorktreeBranchIdentity = {
  branchName?: string;
  branchOid?: string;
  branchIdentity?: string;
  branchFsType?: string;
};

export function sameWorktreeBranchIdentity(
  expected: WorktreeBranchIdentity,
  observed: WorktreeBranchIdentity,
): boolean {
  if (
    expected.branchOid !== observed.branchOid ||
    (expected.branchName !== undefined && expected.branchName !== observed.branchName) ||
    (expected.branchFsType !== undefined && expected.branchFsType !== observed.branchFsType)
  )
    return false;
  if (expected.branchIdentity === undefined || expected.branchIdentity === observed.branchIdentity)
    return true;
  return expected.branchFsType === undefined && isNfsFileSystemType(observed.branchFsType);
}

export function sameWorktreePhysicalIdentity(
  expected: WorktreePhysicalIdentity | undefined,
  observed: WorktreePhysicalIdentity,
): boolean {
  return (
    !!expected &&
    sameWorktreeDirectoryIdentity(expected, observed) &&
    (expected.gitDir === undefined || expected.gitDir === observed.gitDir)
  );
}
