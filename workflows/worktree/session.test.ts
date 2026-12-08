import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

// Keep the Pi SDK as an explicit seam. Exercise real file preparation and Git worktrees.
let fixtureRoot: string;
let sequence = 0;
const SessionManager = {
  create(cwd: string) {
    const path = join(fixtureRoot, `session-${sequence++}.jsonl`);
    return { getSessionFile: () => path, getHeader: () => ({ type: "session", cwd }) };
  },
  open(path: string) {
    const header = JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
    return { getCwd: () => header.cwd, getLeafId: () => null };
  },
};
(globalThis as any).__worktreeSessionSdk = SessionManager;
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/worktree/session.ts")) {
      if (specifier === "@earendil-works/pi-coding-agent")
        return {
          shortCircuit: true,
          url: "data:text/javascript,export const SessionManager=globalThis.__worktreeSessionSdk",
        };
      if (specifier.endsWith(".js")) return next(specifier.replace(/\.js$/, ".ts"), context);
    }
    return next(specifier, context);
  },
});
const { switchToWorktree } = await import("./session.ts");
const { bindCommand, commandFor } = await import("./command-runtime.ts");
const { listWorktrees } = await import("./git.ts");

test("cancel retains preparation across separate linked worktrees", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "worktree-session-"));
  fixtureRoot = root;
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = join(root, "main");
  const harness = join(root, "harness");
  const worker = join(root, "worker");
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
  git("-C", main, "worktree", "add", "--quiet", "-b", "worker", worker);
  const harnessAdmin = git("-C", harness, "rev-parse", "--absolute-git-dir");
  const workerAdmin = git("-C", worker, "rev-parse", "--absolute-git-dir");
  assert.notEqual(harnessAdmin, workerAdmin);
  let prepared: string | undefined;
  const source = {
    getSessionFile: () => undefined,
    getEntries: () => [],
    getBranch: () => [],
    getLeafId: () => null,
    getCwd: () => harness,
  };
  const context = {
    cwd: harness,
    sessionManager: source,
    ui: { notify() {} },
    async switchSession(sessionPath: string) {
      prepared = sessionPath;
      assert.equal(existsSync(sessionPath), true);
      assert.equal(SessionManager.open(sessionPath).getCwd(), worker);
      return { cancelled: true };
    },
  } as unknown as ExtensionCommandContext;
  const boundContext = bindCommand({} as any, context);
  assert.equal(await switchToWorktree(boundContext, worker), "cancelled");
  assert.ok(prepared);
  assert.deepEqual(commandFor(boundContext).state.session, {
    phase: "cancelled",
    sessionPath: prepared,
  });
  t.after(() => rm(prepared!, { force: true }));
  assert.equal(existsSync(prepared), true);
  assert.equal(source.getCwd(), harness);
  assert.equal(git("-C", harness, "rev-parse", "--absolute-git-dir"), harnessAdmin);
  assert.equal(git("-C", worker, "rev-parse", "--absolute-git-dir"), workerAdmin);

  const pi = {
    async exec(command: string, args: string[], options: { cwd: string }) {
      return {
        stdout: execFileSync(command, args, { cwd: options.cwd, encoding: "utf8" }),
        stderr: "",
        code: 0,
        killed: false,
      };
    },
  } as any;
  const staleContext = bindCommand(pi, {
    ...context,
    async switchSession(sessionPath: string) {
      prepared = sessionPath;
      git("-C", main, "worktree", "remove", worker);
      return { cancelled: true };
    },
  } as ExtensionCommandContext);
  commandFor(staleContext).target(
    (await listWorktrees(pi, harness)).find((record) => record.path === worker)!,
  );
  assert.equal(await switchToWorktree(staleContext, worker), "failed");
  assert.equal(commandFor(staleContext).state.phase, "cancelled");
  assert.deepEqual(commandFor(staleContext).state.session, {
    phase: "failed",
    sessionPath: prepared,
  });
  assert.equal(existsSync(prepared!), true);
});
