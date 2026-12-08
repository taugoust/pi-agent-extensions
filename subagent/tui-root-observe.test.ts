import assert from "node:assert/strict";
import { test } from "node:test";
import { observeTerminal } from "./tui-root-observe.ts";

function fixture(advance: boolean) {
  let now = 0;
  return {
    job: "test-worker",
    idleMs: 60_000,
    now: () => now,
    sleep: async () => {
      now += 10_000;
    },
    observe: async () => ({
      value: now,
      terminal: now >= 180_000,
      // The public status stays running while worker events keep advancing.
      progress: JSON.stringify(["running", advance ? Math.floor(now / 30_000) : 0]),
    }),
  };
}

test("a slow worker can progress beyond the former total deadline", async () => {
  const options = fixture(true);
  assert.equal(await observeTerminal(options), 180_000);
});

test("worker progress cannot exceed the hard observation ceiling", async () => {
  const options = { ...fixture(true), maxMs: 120_000 };
  await assert.rejects(observeTerminal(options), { code: "ERR_ASSERTION" });
  assert.equal(options.now(), 120_000);
});

test("a stuck worker fails after one silence budget", async () => {
  const options = fixture(false);
  await assert.rejects(observeTerminal(options), { code: "ERR_ASSERTION" });
  assert.equal(options.now(), 60_000);
});

test("status transitions also renew the silence deadline", async () => {
  const options = fixture(true);
  options.observe = async () => ({
    value: options.now(),
    terminal: options.now() >= 180_000,
    progress: JSON.stringify([Math.floor(options.now() / 30_000), 0]),
  });
  assert.equal(await observeTerminal(options), 180_000);
});
