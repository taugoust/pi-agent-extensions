import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionLifetime } from "./runtime-lifetime.ts";

test("stop cancels timers, joins destructive work, then releases cleanups", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const event = {};
  const root = sessionLifetime(event);
  assert.equal(sessionLifetime(event), root);
  let calls = 0;
  root.every("poll", 100, () => calls++);
  root.after("retry", 100, () => calls++);
  let released = false;
  const lease = root.defer("lease", async (workSettled) => {
    await workSettled;
    released = true;
  });
  const removal = Promise.withResolvers<void>();
  const work = root.run("remove", () => removal.promise, { destructive: true });
  const stopped = root.stop({ reason: "reload", deadlineMs: 1000 });
  await assert.rejects(root.run("late", () => calls++));
  t.mock.timers.tick(1000);
  assert.deepEqual((await stopped).survivors, [
    { name: "remove", kind: "task" },
    { name: "lease", kind: "cleanup" },
  ]);
  assert.equal(released, false);
  removal.resolve();
  await work;
  await lease();
  assert.equal(released, true);
  assert.equal(calls, 0);
  assert.equal(root.reason, "reload");
});
