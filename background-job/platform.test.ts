import assert from "node:assert/strict";
import { test } from "node:test";
import backgroundJob from "./index.ts";
import { processStartToken } from "./tmux.ts";

test("Darwin registers no background job integration", () => {
  const platform = process.platform;
  Object.defineProperty(process, "platform", { configurable: true, value: "darwin" });
  try {
    backgroundJob(
      new Proxy(
        {},
        {
          get(_target, name) {
            return () => assert.fail(`Unexpected registration ${String(name)}`);
          },
        },
      ) as any,
    );
  } finally {
    Object.defineProperty(process, "platform", { configurable: true, value: platform });
  }
});

test("background-job token adapter preserves Linux identities", async () => {
  const linux = await processStartToken(42, {
    platform: "linux",
    readFile: async () => {
      const fields = Array(20).fill("0");
      fields[0] = "S";
      fields[19] = "987";
      return `42 (runner with spaces) ${fields.join(" ")} 0`;
    },
  });
  assert.equal(linux, "linux-proc:987");
});
