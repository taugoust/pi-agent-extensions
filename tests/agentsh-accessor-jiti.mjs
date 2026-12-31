// Run: node tests/agentsh-accessor-jiti.mjs <stock-pi-package-root>
// Pi's extension loader gives importers a snapshot of `export let`, so readers use an accessor.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const sdk = resolve(process.argv[2] ?? "node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
const api = JSON.stringify(fileURLToPath(new URL("../sandbox/api.ts", import.meta.url)));
const root = mkdtempSync(join(tmpdir(), "pi-agentsh-accessor-"));

// pi-auto loads the extension bundle and then the Goal helper (subagent/pi-auto-goal-worker.ts)
// as separate extension entries. Pi gives each entry its own module graph, so only the
// bundle's graph sees the bridge its sandbox installs. A worker the helper starts can never
// prove VM command authority, and the controller fails with "not connected to its VM
// supervisor". The bundle's worker entry must start it, and the helper must see that.
async function piAutoGoalHelperGraph() {
  const { discoverAndLoadExtensions } = await import(pathToFileURL(join(sdk, "dist/index.js")));
  const source = (path) => JSON.stringify(fileURLToPath(new URL(`../${path}`, import.meta.url)));
  const bundle = join(root, "bundle.ts");
  const helper = join(root, "helper.ts");
  writeFileSync(
    bundle,
    `import { currentAgentSH, installAgentSH } from ${api}; ` +
      `import worker from ${source("subagent/tui-worker-extension.ts")}; ` +
      "export default async (pi: never) => { const graphs = (globalThis as any).piAutoGraphs; " +
      "installAgentSH(graphs.bridge); graphs.bundle = currentAgentSH(); await worker(pi); };",
  );
  writeFileSync(
    helper,
    `import { currentAgentSH } from ${api}; ` +
      `import { tuiWorkerStartedInProcess } from ${source("subagent/tui-worker-extension.ts")}; ` +
      "export default () => { const graphs = (globalThis as any).piAutoGraphs; " +
      "graphs.helper = currentAgentSH(); graphs.started = tuiWorkerStartedInProcess(); };",
  );
  const names = ["PI_TUI_WORKER_MANIFEST", "PI_AUTO_GOAL_WORKER", "PI_CODING_AGENT_DIR"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  const graphs = { bridge: {} };
  globalThis.piAutoGraphs = graphs;
  try {
    mkdirSync(join(root, "agent"));
    mkdirSync(join(root, "cwd"));
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    process.env.PI_TUI_WORKER_MANIFEST = join(root, "worker", "manifest.json");
    process.env.PI_AUTO_GOAL_WORKER = "1";
    const loaded = await discoverAndLoadExtensions(
      [bundle, helper],
      join(root, "cwd"),
      join(root, "agent"),
    );
    assert.deepEqual(loaded.errors, []);
    assert.equal(graphs.bundle, graphs.bridge, "the bundle's graph holds the sandbox bridge");
    assert.equal(graphs.helper, undefined, "the helper's graph never sees that bridge");
    assert.equal(graphs.started, true, "the bundle's worker entry started the Goal worker");
  } finally {
    delete globalThis.piAutoGraphs;
    delete globalThis[Symbol.for("pi-agent-extensions.tui-worker-started")];
    for (const name of names)
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
  }
}

try {
  const reader = join(root, "reader.ts");
  const entry = join(root, "index.ts");
  writeFileSync(
    reader,
    `import { currentAgentSH } from ${api}; export const read = currentAgentSH;`,
  );
  writeFileSync(
    entry,
    `import { read } from ${JSON.stringify(reader)}; import { installAgentSH } from ${api}; ` +
      "export default (fake: never) => { read(); installAgentSH(fake); return read(); };",
  );
  // The same options as Pi's extension loader.
  const run = await createJiti(import.meta.url, { moduleCache: false, tryNative: false }).import(
    entry,
    { default: true },
  );
  const fake = {};
  assert.equal(run(fake), fake, "a reader imported before installation must see the new API");
  console.log("PASS AgentSH API readers see installations made after their import");

  // A child's job completion reaches the worker that owns it after /new or /resume.
  const local = JSON.stringify(
    fileURLToPath(new URL("../shared/local-subagents.ts", import.meta.url)),
  );
  const localEntry = join(root, "local.ts");
  writeFileSync(
    localEntry,
    `import { currentLocalSubagents, installLocalSubagents } from ${local}; ` +
      "export default (first: never, second: never) => { const release = " +
      "installLocalSubagents(first); currentLocalSubagents(); release(); " +
      "const gone = currentLocalSubagents(); installLocalSubagents(second); " +
      "return [gone, currentLocalSubagents()]; };",
  );
  const runLocal = await createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
  }).import(localEntry, { default: true });
  const second = {};
  assert.deepEqual(runLocal({}, second), [undefined, second]);
  console.log("PASS local subagent readers see a replacement controller");

  // Goal settings read the delegated executor installed by a later session.
  const settings = JSON.stringify(
    fileURLToPath(new URL("../workflows/goal/experimental-settings.ts", import.meta.url)),
  );
  const execution = JSON.stringify(
    fileURLToPath(new URL("../workflows/goal-execution.ts", import.meta.url)),
  );
  const goalEntry = join(root, "goal.ts");
  writeFileSync(
    goalEntry,
    `import { piAutoCoordinatorEnabled } from ${settings}; ` +
      `import { installDelegatedGoalExecutor } from ${execution}; ` +
      "export default () => { const before = piAutoCoordinatorEnabled(undefined); " +
      "const release = installDelegatedGoalExecutor({ sessionId: 's', " +
      "hasLocalAuthenticatedFullBridge: () => true } as never); " +
      "const during = piAutoCoordinatorEnabled(undefined); release(); " +
      "return [before, during, piAutoCoordinatorEnabled(undefined)]; };",
  );
  const runGoal = await createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
  }).import(goalEntry, { default: true });
  assert.deepEqual(runGoal(), [false, true, false]);
  console.log("PASS Goal settings see delegated executors installed after their import");

  await piAutoGoalHelperGraph();
  console.log("PASS the Pi Auto Goal worker starts in the graph that holds the AgentSH bridge");
} finally {
  rmSync(root, { recursive: true, force: true });
}
