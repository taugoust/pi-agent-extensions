import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DeadlineError,
  deadlineSignal,
  settlesWithin,
  waitUntil,
  withDeadline,
} from "./deadline.ts";

const never = () => new Promise<never>(() => {});

test("withDeadline passes through results and rejections", async () => {
  assert.equal(await withDeadline(Promise.resolve(3), 50, { what: "Work" }), 3);
  await assert.rejects(withDeadline(Promise.reject(new Error("boom")), 50, { what: "Work" }), {
    message: "boom",
  });
});

test("withDeadline rejects stuck work with a DeadlineError and aborts its signal", async () => {
  let inner: AbortSignal | undefined;
  await assert.rejects(
    withDeadline(
      (signal) => {
        inner = signal;
        return never();
      },
      20,
      { what: "The reap", action: "Retry later." },
    ),
    (error: unknown) => error instanceof DeadlineError && error.code === "ETIMEDOUT",
  );
  assert.equal(inner?.aborted, true);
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

test("settlesWithin reports a timeout as false and passes on failures", async () => {
  assert.equal(await settlesWithin(Promise.resolve(), 50), true);
  assert.equal(await settlesWithin(never(), 10), false);
  await assert.rejects(settlesWithin(Promise.reject(new Error("boom")), 50), { message: "boom" });
});

test("deadlineSignal aborts with a DeadlineError", async () => {
  const { signal, dispose } = deadlineSignal(10, "The request");
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  assert.ok(signal.reason instanceof DeadlineError);
  dispose();
});

test("waitUntil resolves once the condition holds and fails plainly when it doesn't", async () => {
  let ready = false;
  setTimeout(() => (ready = true), 30);
  await waitUntil(() => ready, 2000, { what: "The fixture" });
  await assert.rejects(
    waitUntil(() => false, 50, { what: "The fixture" }),
    (error: unknown) => error instanceof DeadlineError,
  );
});
