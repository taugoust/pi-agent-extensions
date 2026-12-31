// Real offline Pi RPC parent and native subagent processes for named-profile acceptance.
import assert from "node:assert/strict";
import { spawn, execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const [binaryArg, extensionArg, fixtureArg] = process.argv.slice(2);
const binaryPath = binaryArg ?? process.env.PI_PROFILE_TEST_PI;
if (!binaryPath) throw new Error("Pass the immutable Pi runtime binary or set PI_PROFILE_TEST_PI");
const binary = resolve(binaryPath);
const extensionRoot = process.env.PI_PROFILE_TEST_EXTENSION_ROOT ?? resolve(here, "..");
const sourceRoot = process.env.PI_PROFILE_TEST_SOURCE_ROOT;
const extension = resolve(extensionArg ?? join(extensionRoot, "subagent/index.ts"));
const fixture = resolve(
  fixtureArg ??
    join(sourceRoot ? join(sourceRoot, "tests") : here, "subagent-profiles-native-fixture.ts"),
);
const profile = (model = "scout-v1", thinking = "high", body = "PROFILE_SCOUT_INSTRUCTION_V1") =>
  `---\nname: fixture-scout\ndescription: Offline named profile acceptance ` +
  `fixture\nmodel: ${model}\nthinking: ${thinking}\ntools: read, bash\n---\n${body}\n`;

const executeFile = promisify(execFile);
async function fixtureGit(cwd, ...args) {
  return executeFile("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    timeout: 10000,
    env: {
      PATH: process.env.PATH,
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
}
async function startParent(
  root,
  scenario,
  {
    projectTrust = false,
    agentSH = false,
    startupDefault = false,
    gitRepo = false,
    persist = false,
  } = {},
) {
  const home = join(root, "home"),
    agentDir = join(home, "agent"),
    cwd = join(root, "workspace");
  await mkdir(join(agentDir, "agents"), { recursive: true });
  await mkdir(join(agentDir, "extensions"), { recursive: true });
  await mkdir(join(agentDir, "defaults"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  // Goal checkpoints and the real parent registry share this instance's private local state.
  const goalTaskData = join(root, "taskwarrior");
  await mkdir(goalTaskData, { recursive: true, mode: 0o700 });
  await writeFile(
    join(agentDir, "defaults", "workflows.json"),
    JSON.stringify({ goals: { taskData: goalTaskData } }),
    { mode: 0o600 },
  );
  if (gitRepo) {
    await fixtureGit(cwd, "init", "-b", "main");
    await writeFile(join(cwd, "tracked"), "offline fixture\n");
    await fixtureGit(cwd, "add", "tracked");
    await fixtureGit(
      cwd,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "fixture",
    );
    await writeFile(
      join(agentDir, "pi-worktree.json"),
      JSON.stringify({ worktreeRoot: join(root, "worktrees") }),
    );
  }
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultModel: "gpt-6-astra",
      defaultProvider: "offline-profile-fixture",
      retry: { enabled: false },
      compaction: { enabled: false },
      defaultProjectTrust: "never",
    }),
  );
  await writeFile(
    join(agentDir, "model-tiers.json"),
    JSON.stringify({
      "offline-profile-fixture": { cheap: "gpt-6-luna", expensive: "gpt-6.1-sol" },
      "offline-routing-fixture": { cheap: "gpt-6-luna", expensive: "gpt-6.1-sol" },
    }),
  );
  await writeFile(join(agentDir, "agents", "fixture-scout.md"), profile());
  const extendedProfile = [
    "---",
    "name: fixture-extended",
    "description: Loaded extension tools",
    "tools: read, fetch, background_job, subagent",
    "---",
    "Inspect with extension tools.",
    "",
  ].join("\n");
  await writeFile(join(agentDir, "agents", "fixture-extended.md"), extendedProfile);
  const log = join(root, "dispatch.jsonl"),
    stateRoot = join(root, "worker-state");
  const launcher = process.env.PI_TUI_WORKER_LAUNCHER;
  if (!launcher)
    throw new Error(
      "Set PI_TUI_WORKER_LAUNCHER to the immutable Nix pi-tui-worker executable for native " +
        "acceptance tests",
    );
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    TMPDIR: root,
    // Inherit genuine placement from this driver's fixture-owned calling pane.
    ...(process.env.TMUX ? { TMUX: process.env.TMUX, TMUX_PANE: process.env.TMUX_PANE } : {}),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PROFILE_FIXTURE_LOG: log,
    PROFILE_SCENARIO: JSON.stringify(scenario),
    ...(process.env.PI_PROFILE_TEST_BRIDGE_EXTENSION
      ? { PI_PROFILE_TEST_BRIDGE_EXTENSION: process.env.PI_PROFILE_TEST_BRIDGE_EXTENSION }
      : {}),
    ...(process.env.PASEO_HOME ? { PASEO_HOME: process.env.PASEO_HOME } : {}),
    ...(process.env.PASEO_HOST ? { PASEO_HOST: process.env.PASEO_HOST } : {}),
    ...(process.env.PASEO_CLI ? { PASEO_CLI: process.env.PASEO_CLI } : {}),
    ...(process.env.PASEO_E2E_HOLD_CHILD
      ? { PASEO_E2E_HOLD_CHILD: process.env.PASEO_E2E_HOLD_CHILD }
      : {}),
    ...(process.env.PASEO_E2E_RELEASE_ROOT
      ? { PASEO_E2E_RELEASE_ROOT: process.env.PASEO_E2E_RELEASE_ROOT }
      : {}),
    ...(process.env.PASEO_E2E_REAP_HISTORY_ROOT
      ? { PASEO_E2E_REAP_HISTORY_ROOT: process.env.PASEO_E2E_REAP_HISTORY_ROOT }
      : {}),
    ...(process.env.PASEO_E2E_BRIDGE_TRACE
      ? { PASEO_E2E_BRIDGE_TRACE: process.env.PASEO_E2E_BRIDGE_TRACE }
      : {}),
    ...(process.env.PASEO_E2E_BRIDGE_RUNTIME_DIR
      ? { PASEO_E2E_BRIDGE_RUNTIME_DIR: process.env.PASEO_E2E_BRIDGE_RUNTIME_DIR }
      : {}),
    ...(process.env.PI_PASEO_BRIDGE_DEBUG
      ? { PI_PASEO_BRIDGE_DEBUG: process.env.PI_PASEO_BRIDGE_DEBUG }
      : {}),
    ...(process.env.PI_PROFILE_TEST_BRIDGE_EXTENSION
      ? {
          PI_PASEO_BRIDGE_FORCE: "1",
          PI_PASEO_BRIDGE_IMPORT_SESSIONS: "1",
          PI_PASEO_BRIDGE_GENERATE_TITLES: "0",
          PI_PASEO_BRIDGE_NO_TITLE: "1",
        }
      : {}),
    PI_TUI_WORKER_LAUNCHER: launcher,
    PI_SUBAGENT_BIN: launcher,
    PI_TUI_WORKER_LAUNCH_MODE: process.env.PI_TUI_WORKER_LAUNCH_MODE ?? "none",
    ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
    ...(process.env.DBUS_SESSION_BUS_ADDRESS
      ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS }
      : {}),
    ...(process.env.TMUX_TMPDIR ? { TMUX_TMPDIR: process.env.TMUX_TMPDIR } : {}),
    PI_TUI_WORKER_STATE_ROOT: stateRoot,
    ...(projectTrust ? { PROFILE_FIXTURE_UNTRUSTED_PROJECT: "1" } : {}),
    ...(agentSH ? { PI_AGENTSH_MOCK_SUPERVISOR: "fixture", PROFILE_FIXTURE_AGENTSH: "1" } : {}),
  };
  if (projectTrust) {
    await mkdir(join(cwd, ".pi", "agents"), { recursive: true });
    await writeFile(
      join(cwd, ".pi", "settings.json"),
      JSON.stringify({ retry: { enabled: false } }),
    );
    await writeFile(
      join(cwd, ".pi", "agents", "fixture-project.md"),
      `---\nname: fixture-project\ndescription: Project trust ` +
        `fixture\n---\nPROJECT_PROFILE_INSTRUCTION\n`,
    );
  }
  const bridgeExtension = process.env.PI_PROFILE_TEST_BRIDGE_EXTENSION;
  const entry = join(root, "parent-entry.ts");
  await writeFile(
    entry,
    `import fixture from ${JSON.stringify(fixture)};\n` +
      `import extensions from ${JSON.stringify(extension)};\n` +
      (bridgeExtension ? `import bridge from ${JSON.stringify(bridgeExtension)};\n` : "") +
      "export default async function (pi) { await fixture(pi); await extensions(pi); " +
      (bridgeExtension ? "bridge(pi); " : "") +
      "}\n",
  );
  const session = persist ? ["--session", join(root, "session.jsonl")] : ["--no-session"];
  const args = [
    "--mode",
    "rpc",
    "--offline",
    ...session,
    "--no-skills",
    "--no-extensions",
    "--extension",
    entry,
    ...(startupDefault ? [] : ["--provider", "offline-profile-fixture", "--model", "parent"]),
  ];
  const child = spawn(binary, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const events = [],
    errors = [],
    bus = new EventEmitter();
  let exited;
  const exitPromise = new Promise((resolveExit) =>
    child.once("exit", (code, signal) => {
      exited = { code, signal };
      bus.emit("change");
      resolveExit(exited);
    }),
  );
  const stdout = createInterface({ input: child.stdout }),
    stderr = createInterface({ input: child.stderr });
  stdout.on("line", (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      errors.push(line);
    }
    bus.emit("change");
  });
  stderr.on("line", (line) => {
    errors.push(line);
    bus.emit("change");
  });
  const timeoutDiagnostics = async () => {
    const workers = await taskRecords(stateRoot);
    return JSON.stringify(
      await Promise.all(
        workers.map(async ({ taskId, state, directory, error }) => ({
          taskId,
          state,
          error,
          startupFailure: directory
            ? await readFile(join(directory, "startup-failure.json"), "utf8").catch(() => undefined)
            : undefined,
        })),
      ),
    );
  };
  const wait = (predicate, label, timeoutMs = 20_000) =>
    new Promise((resolveWait, reject) => {
      const timer = setTimeout(() => {
        void timeoutDiagnostics()
          .catch(String)
          .then((diagnostics) =>
            finish(
              new Error(
                `Timeout waiting for ${label}: ${errors.join("\n")}; ` +
                  `events=${JSON.stringify(
                    events
                      .filter(
                        (event) =>
                          event.type.includes("tool") ||
                          event.type.includes("agent_") ||
                          event.message?.role === "toolResult",
                      )
                      .slice(-20),
                  )}; workers=${diagnostics}`,
              ),
            ),
          );
      }, timeoutMs);
      const check = () => {
        const value = predicate();
        if (value) finish(undefined, value);
        else if (exited)
          finish(new Error(`Pi exited ${JSON.stringify(exited)}: ${errors.join("\n")}`));
      };
      const finish = (error, value) => {
        clearTimeout(timer);
        bus.off("change", check);
        error ? reject(error) : resolveWait(value);
      };
      bus.on("change", check);
      check();
    });
  let requestId = 0;
  const rpc = async (type, fields = {}, timeoutMs = 20_000) => {
    const id = `profile-${++requestId}`;
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const response = await wait(
      () => events.find((event) => event.type === "response" && event.id === id),
      `${type} response`,
      timeoutMs,
    );
    assert.equal(response.success, true, JSON.stringify(response));
    return response.data;
  };
  // Pi's first reply waits for startup, which took over 20 s with many checks building at once.
  await rpc("get_state", {}, 90_000);
  // A cold worker may use the production 30-second readiness budget before it can settle.
  const promptAndWait = async (message, timeoutMs = 40_000) => {
    const start = events.length;
    // Completion notifications can start another parent turn between prompts.
    // Queue safely and await this user message's settlement, not an earlier turn.
    await rpc("prompt", { message, streamingBehavior: "followUp" });
    await wait(
      () => {
        const isThisPrompt = (event, index) =>
          index >= start &&
          event.type === "message_end" &&
          event.message?.role === "user" &&
          event.message.content?.some((part) => part.type === "text" && part.text === message);
        const user = events.findIndex(isThisPrompt);
        return user >= 0 && events.slice(user + 1).some((event) => event.type === "agent_settled");
      },
      "prompt settlement",
      timeoutMs,
    );
  };
  const close = async () => {
    if (!exited) child.kill("SIGTERM");
    await exitPromise;
    stdout.close();
    stderr.close();
  };
  return { agentDir, cwd, log, stateRoot, events, errors, rpc, promptAndWait, close };
}

// A resumed worker sends its request shortly after the resume call returns.
async function childRequestsAtLeast(instance, count) {
  const children = async () =>
    (await assertOffline(instance.log)).filter((row) => row.role === "child");
  let rows = await children();
  for (let waited = 0; rows.length < count && waited < 15_000; waited += 250) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    rows = await children();
  }
  return rows;
}
function lastToolResult(instance) {
  const result = instance.events.findLast(
    (event) => event.type === "message_end" && event.message?.role === "toolResult",
  );
  return JSON.stringify(result?.message?.content ?? null).slice(0, 2000);
}
async function dispatches(log) {
  try {
    return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}
async function taskRecords(stateRoot) {
  const root = join(stateRoot, "groups");
  const files = await readdir(root).catch((error) =>
    error?.code === "ENOENT" ? [] : Promise.reject(error),
  );
  const groups = await Promise.all(
    files
      .filter((file) => /^subagent-job-[a-f0-9]{24}\.json$/.test(file))
      .map(async (file) => JSON.parse(await readFile(join(root, file), "utf8"))),
  );
  return groups.flatMap((group) =>
    group.children.map((child) => ({ ...child, groupId: group.id, groupStatus: group.status })),
  );
}
async function captureFailedWorkerPane(instance) {
  const child = (await taskRecords(instance.stateRoot)).find((task) => task.spec?.assignedGoal);
  if (!child) return;
  const paneText = await readFile(join(child.directory, "launch-pane.json"), "utf8").catch(
    (error) => (error?.code === "ENOENT" ? undefined : Promise.reject(error)),
  );
  if (!paneText) return;
  const pane = JSON.parse(paneText);
  let output;
  try {
    output = execFileSync(
      "tmux",
      ["-S", pane.socketPath, "capture-pane", "-p", "-t", pane.paneId],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
  } catch (error) {
    if (String(error?.stderr ?? "").includes("can't find pane")) return;
    throw error;
  }
  await writeFile(`${instance.log}.native-worker-pane`, output, { mode: 0o600 });
  return output;
}
async function cleanup(instance) {
  try {
    const records = await taskRecords(instance.stateRoot);
    const attemptsByGroup = new Map();
    for (const task of records)
      attemptsByGroup.set(
        task.groupId,
        Math.max(attemptsByGroup.get(task.groupId) ?? 0, task.attempt ?? 1),
      );
    const groups = [...attemptsByGroup.keys()].sort(
      (left, right) => attemptsByGroup.get(right) - attemptsByGroup.get(left),
    );
    const assertPromptToolSucceeded = (fromIndex, description) => {
      const result = instance.events
        .slice(fromIndex)
        .findLast((event) => event.type === "message_end" && event.message?.role === "toolResult");
      assert(result, `missing tool result for ${description}`);
      assert.notEqual(result.message.isError, true, `${description}: ${lastToolResult(instance)}`);
    };
    for (const groupId of groups) {
      const unsettled = (await taskRecords(instance.stateRoot)).filter(
        (task) =>
          task.groupId === groupId &&
          ["pending", "launching", "running", "waiting"].includes(task.state),
      );
      if (unsettled.length) {
        const releaseRoot = process.env.PASEO_E2E_RELEASE_ROOT;
        if (releaseRoot) {
          for (const task of unsettled) {
            const releaseFile = join(releaseRoot, `${task.taskId}-${task.childId}`);
            let release = await readFile(releaseFile, "utf8").catch(() => "");
            if (!release.includes("rows observed; waiting for child transcript")) continue;
            const deadline = Date.now() + 15_000;
            while (!release.includes("PASEO rows and timeline observed") && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 100));
              release = await readFile(releaseFile, "utf8").catch(() => "");
            }
          }
        }
        let fromIndex = instance.events.length;
        await instance.promptAndWait(`cancel-group: ${groupId}`);
        assertPromptToolSucceeded(fromIndex, `cancel-group ${groupId}`);
        const deadline = Date.now() + 15_000;
        let remaining = unsettled;
        while (remaining.length && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          remaining = (await taskRecords(instance.stateRoot)).filter(
            (task) =>
              task.groupId === groupId &&
              ["pending", "launching", "running", "waiting"].includes(task.state),
          );
        }
        assert.equal(remaining.length, 0, `cancel-group ${groupId} did not settle every child`);
      }
      let fromIndex = instance.events.length;
      await instance.promptAndWait(`reap-group: ${groupId}`);
      assertPromptToolSucceeded(fromIndex, `reap-group ${groupId}`);
      if (
        process.env.PROFILE_NATIVE_ACCEPTANCE_ONLY === "1" &&
        process.env.PASEO_E2E_REAP_HISTORY_ROOT
      ) {
        fromIndex = instance.events.length;
        await instance.promptAndWait(`wait-for-paseo-reap-history: ${groupId}`);
        assertPromptToolSucceeded(fromIndex, `PASEO reap history ${groupId}`);
      }
    }
  } finally {
    await instance.close();
  }
}
function activeTools(request) {
  const active = new Set();
  for (const system of request.systems ?? []) {
    for (const name of system.toolsRemoved ?? []) active.delete(name);
    for (const name of system.toolsAdded ?? []) active.add(name);
  }
  return [...active].sort();
}
async function assertOffline(log) {
  const rows = await dispatches(log);
  assert.equal(
    rows.some((row) => row.network !== false),
    false,
    "fixture attempted network I/O",
  );
  return rows;
}

const root = await mkdtemp(join(tmpdir(), "pf-"));
let parent;
try {
  if (process.env.PROFILE_SKIP_BUN_LOCK_PROBE !== "1") {
    const bunLockProbe = await startParent(join(root, "bun-lock-probe"), { worktreeLockBun: true });
    try {
      const rows = await assertOffline(bunLockProbe.log);
      const probe = rows.find((row) => row.event === "bun_worktree_lock_probe");
      const probeEvidence = probe
        ? JSON.stringify(probe).slice(0, 768)
        : JSON.stringify({ missingProbe: true, errors: bunLockProbe.errors.slice(-8) }).slice(
            0,
            1200,
          );
      assert(probe?.passed === true, `Bun worktree lock probe failed: ${probeEvidence}`);
      assert(
        typeof probe.runtime === "string" && probe.runtime !== "unknown",
        `Bun version missing from probe evidence: ${probeEvidence}`,
      );
      console.log(`PASS compiled Pi/Bun worktree lock probe ${JSON.stringify(probe)}`);
    } finally {
      await cleanup(bunLockProbe);
    }
  }

  // Pi owns the top-level default. Changing a startup preference does not
  // require an extension to forcibly rewrite selected or resumed sessions.
  for (const startupDefault of [true, false]) {
    const instance = await startParent(
      join(root, `top-level-${startupDefault}`),
      { params: { operation: "profiles" } },
      { startupDefault },
    );
    try {
      await instance.promptAndWait("inspect top-level selection");
      const requests = (await assertOffline(instance.log)).filter((row) => row.role === "parent");
      assert(requests.length > 0);
      assert(requests.every((row) => row.model === (startupDefault ? "gpt-6-astra" : "parent")));
    } finally {
      await cleanup(instance);
    }
  }
  // Exercise the actual dedicated-goal launch/resume path, not just profile
  // overlays and executor unit seams. Its child Goal engines and state are
  // disposable, with this fixture's deterministic in-process provider only.
  // Run once following the session and once with the subagent provider set.
  const dedicatedProviders =
    process.env.PROFILE_NATIVE_ACCEPTANCE_ONLY === "1"
      ? ["offline-profile-fixture"]
      : ["offline-profile-fixture", "offline-routing-fixture"];
  for (const provider of dedicatedProviders) {
    const routed = provider === "offline-routing-fixture";
    const dir = join(root, routed ? "goal-set" : "goal-own");
    const instance = await startParent(
      dir,
      { dedicated: true },
      { persist: process.env.PASEO_HOME !== undefined },
    );
    try {
      if (routed) await instance.rpc("prompt", { message: `/subagent-provider ${provider}` });
      await instance.promptAndWait("run dedicated coordinator probe", 60_000);
      const rows = await assertOffline(instance.log);
      const proof = rows.find((row) => row.event === "dedicated_probe");
      const result = instance.events.findLast(
        (event) =>
          event.type === "message_end" &&
          event.message?.role === "toolResult" &&
          event.message.toolName === "fixture_dedicated_probe",
      );
      assert(
        proof,
        `dedicated proof absent: ${JSON.stringify(result)}; ` +
          `errors=${instance.errors.join("\\n")}; child=${await readFile(
            `${instance.log}.stderr`,
            "utf8",
          ).catch(() => "no stderr")}`,
      );
      assert.notEqual(result?.message?.isError, true);
      assert.equal(proof.exactChildFencing, true);
      assert.equal(proof.verifiedStopped, true);
      assert.equal(proof.sameTask, true);
      assert.equal(proof.activationChanged, true);
      for (const sample of [proof.first, proof.resumed]) {
        const request = rows.filter(
          (row) => row.role === "child" && row.childId === sample.child.childId,
        )[sample.dispatchIndex];
        assert(
          request,
          `missing actual dedicated request for ${sample.child.childId} at ${sample.dispatchIndex}`,
        );
        assert.equal(request.provider, provider);
        assert.equal(request.model, "gpt-6.1-sol");
        assert.equal(request.reasoning, "high");
        assert.doesNotMatch(
          JSON.stringify(request),
          /CHANGED_COORDINATOR_MUST_NOT_REPLACE_RETAINED/,
        );
      }
      console.log(
        "PASS dedicated coordinator. Expensive/high launch and same-task Resume in a new " +
          "attempt after profile edit. Distinct Goal activation and exact task/child/attempt " +
          "fencing. Both activations verified stopped",
      );
    } catch (error) {
      const pane = await captureFailedWorkerPane(instance);
      if (pane) console.error(`Dedicated worker pane output:\n${pane}`);
      throw error;
    } finally {
      await cleanup(instance);
    }
  }

  // Session controls route new workers without moving the parent. Changing the
  // choice while a completed worker remains alive must not reroute it.
  {
    const dir = join(root, "subagent-provider");
    const params = { task: "route worker tier", acceptance: ["report completion"], model: "cheap" };
    const instance = await startParent(dir, { params }, { persist: true });
    const childRows = async () => {
      const rows = await assertOffline(instance.log);
      return rows.filter((row) => row.role === "child");
    };
    try {
      await instance.rpc("prompt", { message: "/subagent-provider offline-routing-fixture" });
      await instance.promptAndWait("launch routed tier");

      const sessionText = await readFile(join(dir, "session.jsonl"), "utf8");
      const saved = sessionText.trim().split("\n").map(JSON.parse);
      const setting = saved.findLast((entry) => entry.customType === "pi-subagent-routing-v1");
      const expected = { providerId: "offline-routing-fixture", accountId: null };
      assert.deepEqual(setting.data.selection, expected);

      const rows = await assertOffline(instance.log);
      const parentRows = rows.filter((row) => row.role === "parent");
      assert(parentRows.every((row) => row.provider === "offline-profile-fixture"));
      const initialChildren = await childRequestsAtLeast(instance, 1);
      const child = initialChildren[0];
      assert.equal(child?.provider, "offline-routing-fixture");
      assert.equal(child.model, "gpt-6-luna");
      const record = (await taskRecords(instance.stateRoot))[0];
      await instance.rpc("prompt", { message: "/subagent-provider clear" });
      await instance.promptAndWait(`resume-task: ${record.taskId}`);
      const resumed = await childRequestsAtLeast(instance, 2);
      assert.equal(resumed.length, 2, `resume result: ${lastToolResult(instance)}`);
      for (const row of resumed) {
        assert.equal(row.provider, "offline-routing-fixture");
        assert.equal(row.model, "gpt-6-luna");
      }

      if (process.env.PROFILE_NATIVE_ACCEPTANCE_ONLY !== "1") {
        const childCountBeforeClear = (await childRows()).length;
        await instance.promptAndWait("launch after clearing provider");
        const latest = (await childRequestsAtLeast(instance, childCountBeforeClear + 1)).at(-1);
        assert.equal(latest.provider, "offline-profile-fixture");
        assert.equal(latest.model, "gpt-6-luna");
      }
      console.log("PASS subagent provider setting routes new workers and keeps running ones");
    } finally {
      await cleanup(instance);
    }
  }

  if (process.env.PROFILE_NATIVE_ACCEPTANCE_ONLY === "1") {
    console.log("PASS private worker and Goal acceptance profiles");
    process.exit(0);
  }

  // A narrowed launch stays inside the profile ceiling. This is a real child Pi
  // model request, not a mock of profile resolution or backend dispatch.
  parent = await startParent(join(root, "single"), {
    params: {
      task: "inspect offline fixture",
      acceptance: ["inspect fixture acceptance"],
      agent: "fixture-scout",
      tools: ["read"],
    },
  });
  await parent.promptAndWait("launch fixture profile");
  const rows = await assertOffline(parent.log);
  const childRequest = rows.find((row) => row.role === "child");
  assert(
    childRequest,
    `no actual native child provider request was recorded; rows=${JSON.stringify(rows)}; ` +
      `toolEvents=${JSON.stringify(
        parent.events.filter(
          (event) => event.type.includes("tool") || event.message?.role === "toolResult",
        ),
      )}; stderr=${parent.errors.join("\\n")}`,
  );
  assert.equal(childRequest.provider, "offline-profile-fixture");
  assert.equal(childRequest.model, "scout-v1");
  assert.equal(childRequest.reasoning, "high");
  assert.deepEqual(
    activeTools(childRequest),
    ["notify_parent", "read", "request_guidance", "task_outcome"].sort(),
  );
  const requestText = JSON.stringify(childRequest);
  assert.match(requestText, /PROFILE_SCOUT_INSTRUCTION_V1/);
  assert.match(requestText, /inspect fixture acceptance/);
  const record = (await taskRecords(parent.stateRoot))[0];
  assert(record);
  assert.equal(record.spec.model, "offline-profile-fixture/scout-v1:high");
  assert.deepEqual(record.spec.tools, ["read"]);
  assert.match(record.spec.systemPrompt, /PROFILE_SCOUT_INSTRUCTION_V1/);
  assert.deepEqual(record.spec.acceptance, ["inspect fixture acceptance"]);
  assert.equal(record.spec.cleanupWorktreesOnReap, false);

  // Editing the profile after completion must not change the retained spec or
  // actual resumed request. The same parent RPC session owns both attempts.
  await writeFile(
    join(parent.agentDir, "agents", "fixture-scout.md"),
    profile("offline-profile-fixture/changed-v2", "low", "PROFILE_SCOUT_INSTRUCTION_V2"),
  );
  await parent.promptAndWait(`resume-task: ${record.taskId}`);
  const childRequests = await childRequestsAtLeast(parent, 2);
  assert.equal(childRequests.length, 2, `resume result: ${lastToolResult(parent)}`);
  const resumed = childRequests[1];
  assert.equal(resumed.model, "scout-v1");
  assert.equal(resumed.reasoning, "high");
  assert.deepEqual(
    activeTools(resumed),
    ["notify_parent", "read", "request_guidance", "task_outcome"].sort(),
  );
  assert.match(JSON.stringify(resumed), /PROFILE_SCOUT_INSTRUCTION_V1/);
  assert.doesNotMatch(JSON.stringify(resumed), /PROFILE_SCOUT_INSTRUCTION_V2/);
  const resumedRecord = (await taskRecords(parent.stateRoot))[0];
  assert.equal(resumedRecord.attempt, 1, "live resume retains the same task attempt");
  assert.equal(resumedRecord.spec.model, record.spec.model);
  assert.equal(resumedRecord.spec.systemPrompt, record.spec.systemPrompt);
  assert.deepEqual(resumedRecord.spec.tools, record.spec.tools);
  assert.equal(resumedRecord.spec.cleanupWorktreesOnReap, false);
  await cleanup(parent);
  parent = undefined;

  // Native dispatch supports named profiles for single, parallel, and chain items.
  for (const [label, params, count] of [
    [
      "zero-tools",
      {
        task: "report without business tools",
        acceptance: ["report fixture completion"],
        agent: "fixture-scout",
        tools: [],
      },
      1,
    ],
    [
      "parallel",
      {
        tasks: [
          { task: "parallel scout A", acceptance: ["A acceptance"], agent: "fixture-scout" },
          { task: "parallel scout B", acceptance: ["B acceptance"], agent: "fixture-scout" },
        ],
      },
      2,
    ],
    [
      "chain",
      {
        chain: [
          { task: "chain scout A", acceptance: ["chain A acceptance"], agent: "fixture-scout" },
          {
            task: "chain scout B {previous}",
            acceptance: ["chain B acceptance"],
            agent: "fixture-scout",
          },
        ],
      },
      2,
    ],
  ]) {
    const instance = await startParent(join(root, label), { params });
    try {
      await instance.promptAndWait(`launch ${label}`);
      const actual = (await assertOffline(instance.log)).filter((row) => row.role === "child");
      assert.equal(actual.length, count, `${label} did not dispatch every named-profile child`);
      assert(
        actual.every((row) => row.model === "scout-v1" && row.reasoning === "high"),
        `${label} child model/thinking differs`,
      );
      assert(
        actual.every((row) => /PROFILE_SCOUT_INSTRUCTION_V1/.test(JSON.stringify(row))),
        `${label} missed profile instruction`,
      );
      if (label === "zero-tools")
        assert.deepEqual(
          activeTools(actual[0]),
          ["notify_parent", "request_guidance", "task_outcome"].sort(),
          "empty native profile allowlist must not inherit business tools",
        );
    } finally {
      await cleanup(instance);
    }
  }

  // Loaded extension tools survive profile resolution and actual worker activation.
  for (const [label, tools, expected] of [
    ["extension-defaults", undefined, ["read", "fetch", "background_job", "subagent"]],
    ["extension-narrowed", ["fetch"], ["fetch"]],
  ]) {
    const instance = await startParent(join(root, label), {
      params: {
        task: "inspect extension tools",
        acceptance: ["record active extension tools"],
        agent: "fixture-extended",
        ...(tools ? { tools } : {}),
      },
    });
    try {
      await instance.promptAndWait(`launch ${label}`);
      const actual = (await assertOffline(instance.log)).filter((row) => row.role === "child");
      assert.equal(actual.length, 1);
      const reporting = ["notify_parent", "request_guidance", "task_outcome"];
      assert.deepEqual(activeTools(actual[0]), [...expected, ...reporting].sort());
      const [retained] = await taskRecords(instance.stateRoot);
      assert.deepEqual(retained.spec.tools, expected);
    } finally {
      await cleanup(instance);
    }
  }

  // Actual bundled role defaults travel through native dispatch, without
  // changing the owning synthetic provider/account. Explicit models win.
  for (const [label, params, model, thinking] of [
    ["default-implementer", {}, "gpt-6-luna", "low"],
    ["named-implementer", { agent: "worker" }, "gpt-6-luna", "high"],
    ["named-coordinator", { agent: "coordinator" }, "gpt-6.1-sol", "high"],
    [
      "explicit-role-override",
      { agent: "coordinator", model: "gpt-6-astra:low" },
      "gpt-6-astra",
      "low",
    ],
  ]) {
    const instance = await startParent(join(root, label), {
      params: { task: "offline role dispatch", acceptance: ["record selected role"], ...params },
    });
    try {
      await instance.promptAndWait(`launch ${label}`);
      const actual = (await assertOffline(instance.log)).filter((row) => row.role === "child");
      assert.equal(actual.length, 1, `${label} must dispatch exactly one worker`);
      assert.equal(actual[0].provider, "offline-profile-fixture");
      assert.equal(actual[0].model, model);
      assert.equal(actual[0].reasoning, thinking);
      const [retained] = await taskRecords(instance.stateRoot);
      assert.equal(retained.spec.cleanupWorktreesOnReap, params.agent === "coordinator");
      if (params.agent === "worker") {
        assert.deepEqual(retained.spec.tools, ["read", "bash", "edit", "write", "fetch"]);
        assert.ok(!activeTools(actual[0]).includes("background_job"));
        assert.ok(!activeTools(actual[0]).includes("subagent"));
      }
    } finally {
      await cleanup(instance);
    }
  }

  // Actual isolated coordinator Pi must evacuate only its own reserved cwd,
  // remove its registered root before reap, and preserve its branch/source.
  {
    const instance = await startParent(
      join(root, "isolated-coordinator"),
      {
        params: {
          task: "offline isolated coordinator",
          acceptance: ["record isolated role"],
          agent: "coordinator",
          worktree: {},
        },
      },
      { gitRepo: true },
    );
    let closed = false;
    try {
      await instance.promptAndWait("launch isolated coordinator");
      const [record] = await taskRecords(instance.stateRoot);
      assert(
        record?.spec.worktreeInfo,
        `isolated coordinator absent: ${JSON.stringify(instance.events)}`,
      );
      const { path, branch } = record.spec.worktreeInfo;
      assert.equal(record.spec.cleanupWorktreesOnReap, true);
      assert.ok(await stat(path));
      await cleanup(instance);
      closed = true;
      const audits = instance.events.filter(
        (event) =>
          event.type === "message_end" &&
          event.message?.role === "toolResult" &&
          event.message.toolName === "subagent",
      );
      assert.notEqual(audits.at(-1).message.isError, true, JSON.stringify(audits.at(-1)));
      await assert.rejects(stat(path), { code: "ENOENT" });
      const sourceOid = (await fixtureGit(instance.cwd, "rev-parse", "HEAD")).stdout.trim();
      assert.equal(
        (
          await fixtureGit(instance.cwd, "show-ref", "--verify", `refs/heads/${branch}`)
        ).stdout.trim(),
        `${sourceOid} refs/heads/${branch}`,
      );
      assert.equal(await readFile(join(instance.cwd, "tracked"), "utf8"), "offline fixture\n");
      console.log(
        "PASS actual isolated coordinator: guarded root removal before reap; source and branch " +
          "preserved",
      );
    } finally {
      if (!closed) await cleanup(instance);
    }
  }

  // Profile-only arguments are removed before the AgentSH adapter boundary,
  // after profiles are resolved and expanded. The stub adapter logs received
  // params; a child provider request would indicate an unsafe native fallback.
  {
    const instance = await startParent(
      join(root, "adapter"),
      {
        params: {
          agentScope: "user",
          tasks: [
            {
              task: "adapter scout A",
              acceptance: ["adapter A acceptance"],
              agent: "fixture-scout",
              tools: ["read"],
            },
            {
              task: "adapter scout B",
              acceptance: ["adapter B acceptance"],
              agent: "fixture-scout",
              tools: ["read"],
            },
          ],
        },
      },
      { agentSH: true },
    );
    try {
      await instance.promptAndWait("dispatch through AgentSH adapter");
      const rows = await assertOffline(instance.log);
      const adapterCall = rows.find((row) => row.event === "adapter_call");
      assert(
        adapterCall,
        `selected AgentSH backend did not invoke the adapter; ` +
          `toolResults=${JSON.stringify(
            instance.events.filter(
              (event) => event.type === "message" + "_end" && event.message?.role === "toolResult",
            ),
          )}; errors=${instance.errors.join("\\n")}`,
      );
      assert.equal(Object.hasOwn(adapterCall.args, "agent"), false);
      assert.equal(Object.hasOwn(adapterCall.args, "agentScope"), false);
      assert(
        adapterCall.args.tasks.every(
          (task) => !Object.hasOwn(task, "agent") && !Object.hasOwn(task, "agentScope"),
        ),
      );
      assert(
        adapterCall.args.tasks.every(
          (task) =>
            task.model === "offline-profile-fixture/scout-v1:high" && task.tools[0] === "read",
        ),
      );
      assert.equal(
        rows.filter((row) => row.role === "child").length,
        0,
        "AgentSH adapter test launched native workers",
      );
    } finally {
      await cleanup(instance);
    }
  }

  // Profiles catalogue operation is local and returns profile metadata without launching a worker.
  {
    const instance = await startParent(join(root, "catalogue"), {
      params: { operation: "profiles", agentScope: "user" },
    });
    try {
      await instance.promptAndWait("list profiles");
      assert.equal(
        (await assertOffline(instance.log)).filter((row) => row.role === "child").length,
        0,
      );
      const toolResult = instance.events.find(
        (event) =>
          event.type === "message_end" &&
          event.message?.role === "toolResult" &&
          event.message?.toolName === "subagent",
      );
      assert(toolResult, "profiles operation produced no subagent tool result");
    } finally {
      await cleanup(instance);
    }
  }

  // Invalid profile selection, malformed catalogue input, trust failures, and
  // attempts to widen the declared profile tool ceiling all fail before launch.
  const rejectedCases = [
    {
      name: "unavailable-model",
      params: {
        task: "must not launch",
        acceptance: ["no fallback"],
        agent: "coordinator",
        model: "nonexistent-role-model",
      },
    },
    {
      name: "unknown",
      params: { task: "must not launch", acceptance: ["required"], agent: "missing-profile" },
    },
    {
      name: "widen",
      params: {
        task: "must not launch",
        acceptance: ["required"],
        agent: "fixture-scout",
        tools: ["write"],
      },
    },
    {
      name: "malformed",
      params: { task: "must not launch", acceptance: ["required"], agent: "fixture-scout" },
      malformed: true,
    },
    {
      name: "missing-acceptance",
      params: { task: "must not launch", agent: "fixture-scout" },
    },
    {
      name: "agentsh-empty-tools",
      agentSH: true,
      params: {
        task: "must not inherit defaults",
        acceptance: ["no dispatch"],
        agent: "fixture-scout",
        tools: [],
      },
    },
    {
      name: "trust",
      params: {
        task: "must not launch",
        acceptance: ["required"],
        agent: "fixture-project",
        agentScope: "project",
      },
      projectTrust: true,
    },
  ];
  for (const scenario of rejectedCases) {
    const instance = await startParent(
      join(root, scenario.name),
      { params: scenario.params },
      { projectTrust: scenario.projectTrust, agentSH: scenario.agentSH },
    );
    try {
      if (scenario.malformed)
        await writeFile(
          join(instance.agentDir, "agents", "fixture-scout.md"),
          "---\nname: fixture-scout\ndescription: broken\nunsupported: true\n---\nBROKEN\n",
        );
      await instance.promptAndWait(`rejected ${scenario.name}`);
      const invocation = instance.events.find(
        (event) => event.type === "tool_execution_start" && event.toolName === "subagent",
      );
      assert.deepEqual(
        invocation?.args,
        scenario.params,
        `${scenario.name} did not reach the extension with the requested parameters`,
      );
      const rejectedRows = await assertOffline(instance.log);
      assert.equal(
        rejectedRows.filter((row) => row.role === "child").length,
        0,
        `${scenario.name} launched a worker`,
      );
      assert.equal(
        rejectedRows.filter((row) => row.event === "adapter_call").length,
        0,
        `${scenario.name} reached an adapter despite failed validation`,
      );
      const toolResult = instance.events.findLast(
        (event) =>
          event.type === "message_end" &&
          event.message?.role === "toolResult" &&
          event.message?.toolName === "subagent",
      );
      assert(
        toolResult?.message?.isError,
        `${scenario.name} did not produce a failed subagent tool result`,
      );
      const callRow = (await dispatches(instance.log)).find((row) => row.event === "subagent_call");
      if (scenario.name === "trust") {
        const rows = await dispatches(instance.log);
        assert.equal(
          callRow?.cwd,
          instance.cwd,
          `project trust checked against unexpected cwd: ${JSON.stringify(rows)}`,
        );
        assert.equal(
          callRow?.processCwd,
          instance.cwd,
          `Pi process cwd mismatch: ${JSON.stringify(rows)}`,
        );
        assert.equal(
          callRow?.projectTrusted,
          false,
          `test project unexpectedly trusted: ${JSON.stringify(rows)}`,
        );
        assert(
          rows.some(
            (row) =>
              row.event === "project_trust" &&
              row.cwd === instance.cwd &&
              row.processCwd === instance.cwd &&
              row.decision === "no",
          ),
          `personal project_trust handler was not observed: ${JSON.stringify(rows)}`,
        );
      }
    } finally {
      await cleanup(instance);
    }
  }

  console.log(
    "PASS native Pi named-profile acceptance: actual offline child requests, saved/resumed " +
      "contract, single/parallel/chain dispatch, and fail-before-launch boundaries",
  );
} finally {
  if (parent) await parent.close();
  // Workers can still write their last state while they exit, so retry the removal.
  // A failed removal must not hide the error that ended the test.
  if (process.env.PROFILE_ACCEPTANCE_KEEP === "1") {
    console.error(`Retained private profile fixture at ${root}`);
  } else {
    await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }).catch(
      (error) => console.error(`Could not remove ${root}.\n${error.message}`),
    );
  }
}
