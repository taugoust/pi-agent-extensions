import assert from "node:assert/strict";
import { test } from "node:test";
import { publishAndReadWinner } from "./publication.ts";
import type { JobResult } from "./types.ts";

const candidate: JobResult = {
  schemaVersion: 1,
  status: "lost",
  exitCode: null,
  finishedAt: new Date(0).toISOString(),
};
const winner: JobResult = { ...candidate, status: "completed", exitCode: 0 };

test("publication returns the exclusive terminal winner", async () => {
  let stored: JobResult | undefined = winner;
  const result = await publishAndReadWinner(
    {
      async publishResult() {
        return false;
      },
      async readResult() {
        return stored;
      },
    },
    "job-000000000000000000000001",
    candidate,
  );
  assert.deepEqual(result, winner);
});

test("missing and unreadable publication winners fail closed", async () => {
  for (const readResult of [
    async () => undefined,
    async () => {
      throw Object.assign(new Error("unreadable result"), { code: "EACCES" });
    },
  ]) {
    await assert.rejects(
      publishAndReadWinner(
        {
          async publishResult() {
            return true;
          },
          readResult,
        },
        "job-000000000000000000000001",
        candidate,
      ),
    );
  }
});
