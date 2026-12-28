import assert from "node:assert/strict";
import { test } from "node:test";
import backgroundJob from "./index.ts";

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
