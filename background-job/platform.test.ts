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

test("background-job token adapter preserves Linux and Darwin identities", async () => {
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

  const darwin = await processStartToken(42, {
    platform: "darwin",
    async execFileAsync(command, args, options) {
      assert.equal(command, "ps");
      assert.deepEqual(args, ["-o", "lstart=", "-p", "42"]);
      assert.equal(options.env.TZ, "UTC");
      return { stdout: "Mon Jun  8 12:34:56 2026\n" };
    },
    async readFile() {
      throw new Error("must not read procfs on Darwin");
    },
  });
  assert.equal(darwin, "ps-lstart:Mon Jun 8 12:34:56 2026");
});
