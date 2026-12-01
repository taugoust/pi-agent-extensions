export type WorktreeDirectoryIdentity = {
  dev: string;
  ino: string;
  birthtimeMs: string;
  fsType?: string;
};

export type WorktreePhysicalIdentity = WorktreeDirectoryIdentity & {
  gitDir?: string;
};

const NFS_SUPER_MAGIC = String(0x6969);

/** Compare a directory identity while accounting for NFS device numbers varying across hosts. */
export function sameWorktreeDirectoryIdentity(
  expected: WorktreeDirectoryIdentity | undefined,
  observed: WorktreeDirectoryIdentity,
): boolean {
  if (!expected || expected.ino !== observed.ino || expected.birthtimeMs !== observed.birthtimeMs)
    return false;

  if (expected.fsType !== undefined && expected.fsType !== observed.fsType) return false;
  const nfs = expected.fsType === NFS_SUPER_MAGIC && observed.fsType === NFS_SUPER_MAGIC;
  const legacyNfs = expected.fsType === undefined && observed.fsType === NFS_SUPER_MAGIC;
  return expected.dev === observed.dev || nfs || legacyNfs;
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
