import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRetainedSession } from "./retained-session.ts";

const sessionHeader = (id: string) =>
  `${JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp",
  })}\n`;

test("retained missing and empty session inspection is read-only", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retained-session-readonly-"));
  const missing = join(directory, "missing.jsonl");
  const empty = join(directory, "empty.jsonl");
  await writeFile(empty, "");
  try {
    assert.equal(await openRetainedSession(missing, "missing-id"), null);
    assert.equal(await openRetainedSession(empty, "empty-id"), null);
    await assert.rejects(readFile(missing), { code: "ENOENT" });
    assert.equal(await readFile(empty, "utf8"), "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("valid retained session inspection leaves the session bytes unchanged", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retained-session-readonly-"));
  const file = join(directory, "valid.jsonl");
  const original = sessionHeader("retained-id");
  await writeFile(file, original, { mode: 0o600 });
  try {
    const manager = await openRetainedSession(file, "retained-id");
    assert.equal(manager?.getSessionId(), "retained-id");
    assert.deepEqual(manager?.getBranch(), []);
    assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed retained session headers fail closed without rewriting bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retained-session-readonly-"));
  const file = join(directory, "malformed.jsonl");
  const original = "not-json\n";
  await writeFile(file, original, { mode: 0o600 });
  try {
    await assert.rejects(openRetainedSession(file, "expected-id"), /header is malformed/);
    assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("retained session identity mismatch refuses to inspect foreign bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "retained-session-readonly-"));
  const file = join(directory, "foreign.jsonl");
  const original = sessionHeader("foreign-id");
  await writeFile(file, original, { mode: 0o600 });
  try {
    await assert.rejects(
      openRetainedSession(file, "expected-id"),
      /Retained child session identity changed/,
    );
    assert.equal(await readFile(file, "utf8"), original);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
