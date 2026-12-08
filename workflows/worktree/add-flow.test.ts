import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes("/workflows/worktree/")) {
      if (specifier === "@earendil-works/pi-coding-agent")
        return {
          shortCircuit: true,
          url: "data:text/javascript,export const SessionManager={}",
        };
      if (specifier.endsWith(".js")) return next(specifier.replace(/\.js$/, ".ts"), context);
    }
    return next(specifier, context);
  },
});
const { addFlow } = await import("./add-flow.ts");
const { listWorktrees } = await import("./git.ts");

test("explicit-base add survives unrelated main HEAD movement during input", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "add-explicit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "main");
  const target = join(root, "worker");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "--quiet", repo);
  git("-C", repo, "config", "user.name", "Test");
  git("-C", repo, "config", "user.email", "test@example.com");
  git("-C", repo, "commit", "--allow-empty", "--quiet", "-m", "initial");
  const approved = git("-C", repo, "rev-parse", "HEAD");
  const pi = {
    async exec(command: string, args: string[], options: { cwd: string }) {
      try {
        return {
          stdout: execFileSync(command, args, { cwd: options.cwd, encoding: "utf8" }),
          stderr: "",
          code: 0,
          killed: false,
        };
      } catch (error) {
        const failed = error as { stdout: string; stderr: string; status: number };
        return { stdout: failed.stdout, stderr: failed.stderr, code: failed.status, killed: false };
      }
    },
    appendEntry() {},
  } as unknown as ExtensionAPI;
  let input = 0;
  const ctx = {
    cwd: repo,
    sessionManager: { getSessionId: () => "source-session" },
    ui: {
      async input() {
        input++;
        if (input === 1) return "feat/explicit";
        if (input === 2) {
          git("-C", repo, "commit", "--allow-empty", "--quiet", "-m", "unrelated");
          return approved;
        }
        return target;
      },
      async confirm() {
        return true;
      },
      notify() {},
    },
  } as unknown as ExtensionCommandContext;
  await addFlow(pi, ctx, await listWorktrees(pi, repo), root, false);
  assert.notEqual(git("-C", repo, "rev-parse", "HEAD"), approved);
  assert.equal(git("-C", target, "rev-parse", "HEAD"), approved);
  assert.equal(git("-C", target, "branch", "--show-current"), "feat/explicit");

  const existingTarget = join(root, "existing-\u001b[31m");
  const notices: string[] = [];
  git("-C", repo, "branch", "feat/existing", approved);
  const inputs = ["feat/existing", existingTarget];
  const existingContext = {
    ...ctx,
    ui: {
      ...ctx.ui,
      async input() {
        return inputs.shift();
      },
      notify(message: string) {
        notices.push(message);
      },
    },
  } as ExtensionCommandContext;
  await addFlow(pi, existingContext, await listWorktrees(pi, repo), root, false);
  assert.deepEqual(inputs, []);
  assert.ok(notices.length > 0);
  assert.equal(
    notices.some((message) => message.includes("\u001b")),
    false,
  );
  assert.equal(git("-C", existingTarget, "rev-parse", "HEAD"), approved);
  assert.equal(git("-C", existingTarget, "branch", "--show-current"), "feat/existing");
});
