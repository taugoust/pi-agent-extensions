import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { discoverSessionFiles } from "./parser.ts";

test("session discovery skips symlinked transcript files and directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-discovery-"));
  const sessions = join(root, "sessions");
  const outside = join(root, "outside.jsonl");
  const linkedFile = join(sessions, "linked.jsonl");
  const linkedDirectory = join(sessions, "linked-dir");
  await mkdir(sessions);
  await writeFile(outside, JSON.stringify({ type: "session", id: "external" }));
  await symlink(outside, linkedFile);
  await symlink(root, linkedDirectory);
  try {
    assert.deepEqual(discoverSessionFiles([], [], sessions, join(root, "missing")), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
