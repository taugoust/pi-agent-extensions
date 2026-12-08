import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { CommandRuntime, bindCommand, commandFor } from "./command-runtime.ts";
import { listWorktrees } from "./git.ts";
import type { Wait } from "./command-machine.ts";

test("real linked harness and target preserve freshness after every wait", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "command-waits-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, "main");
  const harness = join(root, "harness");
  const target = join(root, "worker");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "--quiet", main);
  git(
    "-C",
    main,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "initial",
  );
  git("-C", main, "worktree", "add", "--quiet", "-b", "harness", harness);
  const pi = {
    async exec(command: string, args: string[], options: { cwd: string }) {
      return {
        stdout: execFileSync(command, args, { cwd: options.cwd, encoding: "utf8" }),
        stderr: "",
        code: 0,
        killed: false,
      };
    },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: harness,
    ui: {
      async input() {
        return "value";
      },
    },
  } as unknown as ExtensionCommandContext;
  for (const kind of ["input", "confirm", "selection", "idle", "session"] as Wait[]) {
    git("-C", main, "worktree", "add", "--quiet", "--detach", target);
    const record = (await listWorktrees(pi, harness)).find((record) => record.path === target)!;
    const runtime = new CommandRuntime(pi, ctx);
    runtime.target(record);
    await assert.rejects(
      runtime.wait(kind, async () => {
        git("-C", main, "worktree", "remove", target);
        return { cancelled: true };
      }),
    );
    assert.equal(runtime.state.phase, "cancelled");
    assert.equal(runtime.state.target, target);
  }
  const bound = bindCommand(pi, ctx);
  assert.equal(await bound.ui.input("input"), "value");
  assert.equal(commandFor(bound).state.revision, 1);
  assert.equal(bindCommand(pi, bound), bound);
  const runtime = new CommandRuntime(pi, ctx);
  await assert.rejects(
    runtime.wait("session", async () => {
      throw new Error("io");
    }),
  );
  assert.equal(runtime.state.phase, "active");
  let prompted = false;
  const superseded = new CommandRuntime(pi, ctx, () => false);
  await assert.rejects(
    superseded.wait("input", async () => {
      prompted = true;
      return "value";
    }),
  );
  assert.equal(prompted, false);
  const action = new AbortController();
  const cancelled = new CommandRuntime(pi, ctx);
  cancelled.includeSignal(action.signal);
  await assert.rejects(
    cancelled.wait("input", async () => {
      action.abort();
      return "value";
    }),
  );
  assert.equal(cancelled.state.phase, "cancelled");
  const brokenPi = {
    async exec() {
      throw new Error("git unavailable");
    },
  };
  const broken = new CommandRuntime(brokenPi as unknown as ExtensionAPI, ctx);
  broken.target({ path: target, isMain: false, bare: false, detached: true });
  await assert.rejects(broken.wait("confirm", async () => true));
  assert.equal(broken.state.phase, "active");
});
