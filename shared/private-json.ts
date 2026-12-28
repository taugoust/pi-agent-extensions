import {
  constants,
  openSync,
  closeSync,
  readSync,
  writeFileSync,
  fsyncSync,
  fstatSync,
  renameSync,
  unlinkSync,
  lstatSync,
  mkdirSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { randomBytes } from "node:crypto";

export const MAX_PRIVATE_JSON_BYTES = 16 * 1024 * 1024;

export function privateDirectory(path: string, create = false): string {
  const absolute = resolve(path);
  if (create) mkdirSync(absolute, { recursive: true, mode: 0o700 });
  // Do not traverse symlinked ancestors, including an attacker-controlled root.
  let cursor = absolute;
  for (;;) {
    const info = lstatSync(cursor);
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new Error("Worker directory must not contain symlinks");
    if (
      cursor === absolute &&
      ((info.mode & 0o077) !== 0 || (process.getuid && info.uid !== process.getuid()))
    ) {
      throw new Error("Worker directory must be private and owned by this user");
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return absolute;
}

export function readPrivateJson(path: string, maximum = MAX_PRIVATE_JSON_BYTES): unknown {
  const stat = lstatSync(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.size > maximum ||
    (stat.mode & 0o077) !== 0 ||
    (process.getuid && stat.uid !== process.getuid())
  )
    throw new Error("Unsafe worker state file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    // Atomic publishers may legitimately replace the pathname between lstat/open;
    // validate the opened fd itself rather than rejecting a new, safe inode.
    if (
      !opened.isFile() ||
      opened.size > maximum ||
      (opened.mode & 0o077) !== 0 ||
      (process.getuid && opened.uid !== process.getuid())
    )
      throw new Error("Unsafe opened worker state file");
    const bytes = Buffer.alloc(opened.size + 1);
    let length = 0,
      count = 0;
    while (
      length < bytes.length &&
      (count = readSync(fd, bytes, length, bytes.length - length, null)) > 0
    )
      length += count;
    const after = fstatSync(fd);
    if (length !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs)
      throw new Error("Worker state changed during bounded read");
    return JSON.parse(bytes.subarray(0, length).toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export function privateJsonBytes(value: unknown, maximum = MAX_PRIVATE_JSON_BYTES): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(value)}\n`);
  if (bytes.length > maximum) throw new Error("Worker state capacity exhausted");
  return bytes;
}

export function atomicPrivateJson(
  path: string,
  value: unknown,
  maximum = MAX_PRIVATE_JSON_BYTES,
): void {
  const bytes = privateJsonBytes(value, maximum);
  const temporary = `${path}.tmp-${randomBytes(8).toString("hex")}`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, path);
    const directory = openSync(dirname(path), constants.O_RDONLY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}
