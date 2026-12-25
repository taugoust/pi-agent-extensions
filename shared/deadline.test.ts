import assert from "node:assert/strict";
import { test } from "node:test";
import { DeadlineError, withDeadline } from "./deadline.ts";

const never = () => new Promise<never>(() => {});

test("withDeadline passes through results and rejections", async () => {
  assert.equal(await withDeadline(Promise.resolve(3), 50, { what: "Work" }), 3);
  await assert.rejects(withDeadline(Promise.reject(new Error("boom")), 50, { what: "Work" }), {
    message: "boom",
  });
});

test("withDeadline rejects when the caller's signal aborts", async () => {
  const controller = new AbortController();
  const pending = withDeadline(never(), 10_000, { what: "Work", signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => !(error instanceof DeadlineError));
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(withDeadline(never(), 10_000, { what: "Work", signal: aborted.signal }));
});
