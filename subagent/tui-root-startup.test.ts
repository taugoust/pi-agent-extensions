import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { rootFixtureDiagnostics } from "./tui-root-diagnostics.ts";
import { readRootStartupReady, waitForRootStartup } from "./tui-root-startup.ts";

const missing = () => Object.assign(new Error("Not written yet"), { code: "ENOENT" });

test("startup waits for the current lifecycle without session or pane output", async () => {
  const files = new Map<string, string>();
  const read = async (path: string) => {
    if (!files.has(path)) throw missing();
    return files.get(path)!;
  };
  assert.equal(await readRootStartupReady("root", read), false);
  files.set("root.ready", "previous-runtime");
  assert.equal(await readRootStartupReady("root", read), false);
  files.set("root.epoch", "current-runtime");
  assert.equal(await readRootStartupReady("root", read), false);
  files.set("root.ready", "");
  assert.equal(await readRootStartupReady("root", read), false);

  let now = 0;
  let observations = 0;
  let captures = 0;
  await waitForRootStartup("root", {
    readPaneStatus: async () => ({ dead: false }),
    capturePane: async () => {
      captures++;
      return "";
    },
    readValue: async () => {
      observations++;
      if (observations === 3) files.set("root.ready", "current-runtime");
      return readRootStartupReady("root", read);
    },
    now: () => now,
    sleep: async () => {
      now += 31_000;
    },
  });
  assert.equal(observations, 3);
  assert.equal(captures, 0);
});

test("startup still fails when the root exits or its hard deadline expires", async () => {
  for (const dead of [true, false]) {
    let now = 0;
    let captures = 0;
    await assert.rejects(
      waitForRootStartup("root", {
        readPaneStatus: async () => ({ dead, exitStatus: "1" }),
        capturePane: async () => {
          captures++;
          return "fixture startup evidence";
        },
        readValue: async () => false,
        now: () => now,
        sleep: async () => {
          now = 180_000;
        },
      }),
      (error: Error) => error.message.includes("fixture startup evidence"),
    );
    assert.equal(captures, 1);
  }
});

test("startup does not hide an unexpected file access error", async () => {
  await assert.rejects(
    readRootStartupReady("root", async () => {
      throw Object.assign(new Error("Unreadable fixture file"), { code: "EACCES" });
    }),
    { code: "EACCES" },
  );
});

test("failure diagnostics retain stderr and elapsed startup phases", async () => {
  const root = await mkdtemp(join(tmpdir(), "root-startup-diagnostics-"));
  try {
    await writeFile(join(root, "pi.stderr.log"), "fixture stderr evidence\n");
    await writeFile(
      join(root, "startup.jsonl"),
      [
        { at: 100, phase: "launch-requested" },
        { at: 125, phase: "extensions-loading" },
      ]
        .map((event) => JSON.stringify(event) + "\n")
        .join(""),
    );
    const diagnostics = await rootFixtureDiagnostics(root);
    assert.ok(diagnostics.includes("fixture stderr evidence"));
    const phases = JSON.parse(diagnostics.split("ROOT_STARTUP_PHASES\n")[1].split("\n")[0]);
    assert.deepEqual(phases.phases, [
      { phase: "launch-requested", elapsedMs: 0, phaseMs: 0 },
      { phase: "extensions-loading", elapsedMs: 25, phaseMs: 25 },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
