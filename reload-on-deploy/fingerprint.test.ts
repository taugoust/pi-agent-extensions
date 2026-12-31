import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "bun:test";
import reloadOnDeploy from "./index.js";
import { ConfigChangeDetector, readConfigFingerprint } from "./fingerprint.js";

/**
 * A fake store with Pi packages, Home Manager generations that link to them,
 * and an agent directory linked to a generation, like Home Manager lays out.
 */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "reload-on-deploy-"));
  const store = join(root, "store");
  const file = (path: string) => {
    mkdirSync(dirname(join(store, path)), { recursive: true });
    writeFileSync(join(store, path), path);
    return join(store, path);
  };
  const generation = (name: string, files: Record<string, string>) => {
    for (const [path, target] of Object.entries(files)) {
      mkdirSync(dirname(join(store, name, path)), { recursive: true });
      symlinkSync(target, join(store, name, path));
    }
    return join(store, name);
  };
  const agent = join(root, "agent");
  const link = (generationDir: string, paths: string[]) => {
    for (const path of paths) {
      const at = join(agent, path);
      mkdirSync(dirname(at), { recursive: true });
      try {
        unlinkSync(at);
      } catch {}
      symlinkSync(join(generationDir, path), at);
    }
  };
  return { root, store: `${store}/`, agent, file, generation, link };
}

const PATHS = [
  "settings.json",
  "extensions/fetch/index.ts",
  "extensions/subagent/agents/worker.md",
];

test("a deploy that changes a Pi file changes the fingerprint", () => {
  const f = fixture();
  try {
    const settings = f.file("aaa-settings/settings.json");
    const fetchOld = f.file("bbb-bundle/fetch/index.ts");
    const worker = f.file("bbb-bundle/subagent/agents/worker.md");
    const files = (fetch: string) => ({
      "settings.json": settings,
      "extensions/fetch/index.ts": fetch,
      "extensions/subagent/agents/worker.md": worker,
    });
    f.link(f.generation("gen1", files(fetchOld)), PATHS);
    const before = readConfigFingerprint(f.agent, f.store);
    f.link(f.generation("gen2", files(f.file("ccc-bundle/fetch/index.ts"))), PATHS);
    assert.notEqual(readConfigFingerprint(f.agent, f.store), before);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a deploy that changes nothing in Pi keeps the fingerprint", () => {
  const f = fixture();
  try {
    const files = {
      "settings.json": f.file("aaa-settings/settings.json"),
      "extensions/fetch/index.ts": f.file("bbb-bundle/fetch/index.ts"),
      "extensions/subagent/agents/worker.md": f.file("bbb-bundle/subagent/agents/worker.md"),
    };
    f.link(f.generation("gen1", files), PATHS);
    const before = readConfigFingerprint(f.agent, f.store);
    // A new Home Manager generation with the same Pi files
    f.link(f.generation("gen2", files), PATHS);
    assert.equal(readConfigFingerprint(f.agent, f.store), before);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("files Pi writes itself don't change the fingerprint", () => {
  const f = fixture();
  try {
    f.link(f.generation("gen1", { "settings.json": f.file("aaa-settings/settings.json") }), [
      "settings.json",
    ]);
    const before = readConfigFingerprint(f.agent, f.store);
    mkdirSync(join(f.agent, "sessions"), { recursive: true });
    writeFileSync(join(f.agent, "crashes.json"), "{}");
    writeFileSync(join(f.agent, "sessions", "s.jsonl"), "{}");
    symlinkSync(f.file("ddd-other/x"), join(f.agent, "sessions", "not-a-resource"));
    assert.equal(readConfigFingerprint(f.agent, f.store), before);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test("a missing agent directory has an empty fingerprint", () => {
  assert.equal(readConfigFingerprint(join(tmpdir(), "reload-on-deploy-missing")), "");
});

test("a change is reported only after it has settled", () => {
  const detector = new ConfigChangeDetector("old");
  assert.equal(detector.observe("old"), false);
  assert.equal(detector.observe("half"), false);
  assert.equal(detector.observe("new"), false);
  assert.equal(detector.observe("new"), true);
  // Still pending until the reload accepts it
  assert.equal(detector.observe("new"), true);
  detector.accept("new");
  assert.equal(detector.observe("new"), false);
});

test("a change that is undone before it settles is not reported", () => {
  const detector = new ConfigChangeDetector("old");
  assert.equal(detector.observe("new"), false);
  assert.equal(detector.observe("old"), false);
  assert.equal(detector.observe("old"), false);
});

test("workers reload after a deploy like normal Pi", async () => {
  const previousWorker = process.env.PI_SUBAGENT_ID;
  const previousSetInterval = globalThis.setInterval;
  const previousClearInterval = globalThis.clearInterval;
  const previousObserve = ConfigChangeDetector.prototype.observe;
  let poll: (() => void) | undefined;
  globalThis.setInterval = ((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  ConfigChangeDetector.prototype.observe = () => true;

  const run = async (worker: boolean) => {
    if (worker) process.env.PI_SUBAGENT_ID = "test-worker";
    else delete process.env.PI_SUBAGENT_ID;
    let sessionStart: ((event: unknown, ctx: any) => Promise<void>) | undefined;
    let reloadRequest = 0;
    const notices: string[] = [];
    const pi = {
      on: (event: string, handler: (event: unknown, ctx: any) => Promise<void>) => {
        if (event === "session_start") sessionStart = handler;
      },
      registerCommand: () => {},
      sendUserMessage: () => reloadRequest++,
    };
    reloadOnDeploy(pi as any);
    const ctx = {
      isIdle: () => true,
      hasPendingMessages: () => false,
      hasUI: true,
      ui: { notify: (message: string) => notices.push(message) },
    };
    await sessionStart?.({}, ctx);
    poll?.();
    assert.equal(reloadRequest, 1);
    assert.equal(notices.length, 0);
  };

  try {
    await run(true);
    await run(false);
  } finally {
    ConfigChangeDetector.prototype.observe = previousObserve;
    globalThis.setInterval = previousSetInterval;
    globalThis.clearInterval = previousClearInterval;
    if (previousWorker === undefined) delete process.env.PI_SUBAGENT_ID;
    else process.env.PI_SUBAGENT_ID = previousWorker;
  }
});

test("a Pi that is busy at every timer tick reloads once a run settles", async () => {
  const previousSetInterval = globalThis.setInterval;
  const previousClearInterval = globalThis.clearInterval;
  const previousObserve = ConfigChangeDetector.prototype.observe;
  let poll: (() => void) | undefined;
  globalThis.setInterval = ((callback: TimerHandler) => {
    poll = callback as () => void;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as typeof setInterval;
  globalThis.clearInterval = (() => {}) as typeof clearInterval;
  ConfigChangeDetector.prototype.observe = () => true;
  // This test is about Main. A worker keeps to the timer.
  const previousManifest = process.env.PI_TUI_WORKER_MANIFEST;
  delete process.env.PI_TUI_WORKER_MANIFEST;
  try {
    const handlers = new Map<string, (event: unknown, ctx: any) => Promise<void>>();
    let reloadRequest = 0;
    let idle = false;
    reloadOnDeploy({
      on: (event: string, handler: (event: unknown, ctx: any) => Promise<void>) =>
        handlers.set(event, handler),
      registerCommand: () => {},
      sendUserMessage: () => reloadRequest++,
    } as any);
    const ctx = { isIdle: () => idle, hasPendingMessages: () => false, hasUI: false };
    await handlers.get("session_start")?.({}, ctx);
    // Busy whenever the timer fires.
    poll?.();
    poll?.();
    assert.equal(reloadRequest, 0);
    // The run settles: Pi is idle now.
    idle = true;
    await handlers.get("agent_settled")?.({}, ctx);
    assert.equal(reloadRequest, 1);
  } finally {
    if (previousManifest !== undefined) process.env.PI_TUI_WORKER_MANIFEST = previousManifest;
    ConfigChangeDetector.prototype.observe = previousObserve;
    globalThis.setInterval = previousSetInterval;
    globalThis.clearInterval = previousClearInterval;
  }
});
