import assert from "node:assert/strict";
import { test } from "node:test";
import { processIdentity, processIsAlive } from "./process-identity.ts";

const stat = (state: string) => {
  const fields = Array(20).fill("0");
  fields[0] = state;
  fields[19] = "12345";
  return `44 (worker with spaces) ${fields.join(" ")} 0`;
};

test("subagent identity preserves PID-qualified Linux tokens and zombie handling", async () => {
  const options = { platform: "linux", readFile: async () => stat("S") } as const;
  assert.equal(await processIdentity(44, options), "44:12345");
  assert.equal(await processIsAlive(44, "44:12345", options), true);
  assert.equal(
    await processIsAlive(44, "44:12345", {
      platform: "linux",
      readFile: async () => stat("Z"),
    }),
    false,
  );
});
