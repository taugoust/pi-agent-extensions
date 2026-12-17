import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSessionConversation } from "./reader.ts";

test("session reader rejects files resolved outside transcript roots", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-reader-"));
  const sessions = join(root, "sessions");
  const outside = join(root, "outside.jsonl");
  const transcript = join(sessions, "session.jsonl");
  const link = join(sessions, "link.jsonl");
  await mkdir(sessions);
  await writeFile(
    transcript,
    JSON.stringify({
      type: "session",
      id: "fixture",
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/isolated/project",
    }) +
      "\n" +
      JSON.stringify({
        type: "message",
        id: "allowed-message",
        message: { role: "user", content: "allowed transcript payload" },
      }) +
      "\n",
  );
  await writeFile(
    outside,
    `${JSON.stringify({ type: "session", id: "outside" })}\n${JSON.stringify({
      type: "message",
      id: "private-message",
      message: { role: "user", content: "PRIVATE_OUTSIDE_TRANSCRIPT_MARKER" },
    })}\n`,
  );
  await symlink(outside, link);
  try {
    const allowed = await readSessionConversation(transcript, [sessions]);
    const denied = await readSessionConversation(link, [sessions]);
    assert.ok(allowed.includes("allowed transcript payload"));
    assert.doesNotMatch(denied, /PRIVATE_OUTSIDE_TRANSCRIPT_MARKER/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("session reader streams large transcripts and honors pagination", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-session-search-read-page-"));
  const file = join(root, "session.jsonl");
  try {
    const entries = [JSON.stringify({ type: "session", id: "fixture" })];
    for (let index = 0; index < 1000; index++) {
      entries.push(
        JSON.stringify({
          type: "message",
          id: `message-${index}`,
          message: { role: "user", content: `message ${index} ${"x".repeat(10_000)}` },
        }),
      );
    }
    await writeFile(file, `${entries.join("\n")}\n`);
    const page = await readSessionConversation(file, [root], { offset: 999, limit: 1 });
    assert.match(page, /message 999/);
    assert.doesNotMatch(page, /message 0 x/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
