// Real installed Pi RPC process with an explicitly loaded immutable extension bundle.
// This helper intentionally supplies no inherited credentials or live Pi state roots.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

const forbiddenInheritedKeys = /(?:API_KEY|TOKEN|PASSWORD|CREDENTIAL|SSH_AUTH_SOCK|AGENTSH)/i;

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function isolateTmuxSession(values) {
  const pane = process.env.TMUX_PANE;
  if (!process.env.TMUX || !pane) {
    throw new Error("Run the real Pi Auto Goal integration from its owned tmux PTY pane");
  }
  const original = new Map();
  const remember = (key) => {
    if (original.has(key)) return;
    let output = "";
    try {
      output = execFileSync("tmux", ["show-environment", "-t", pane, key], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trimEnd();
    } catch (error) {
      if (error.status !== 1) throw error;
    }
    original.set(key, output.startsWith(`-${key}`) ? undefined : output.slice(key.length + 1));
  };
  try {
    const environment = execFileSync("tmux", ["show-environment", "-t", pane], {
      encoding: "utf8",
    });
    const inherited = environment
      .split("\n")
      .map((line) => /^([A-Z][A-Z0-9_]*)(?:=|$)/.exec(line)?.[1])
      .filter(Boolean);
    for (const key of inherited) {
      if (
        key.startsWith("PI_") ||
        key.startsWith("AGENTSH_") ||
        ["GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "FORGE_API_TOKEN", "SSH_AUTH_SOCK"].includes(
          key,
        )
      ) {
        remember(key);
        execFileSync("tmux", ["set-environment", "-u", "-t", pane, key]);
      }
    }
    for (const [key, value] of Object.entries(values)) {
      remember(key);
      execFileSync("tmux", ["set-environment", "-t", pane, key, value]);
    }
  } catch (error) {
    for (const [key, value] of original) {
      try {
        if (value === undefined) execFileSync("tmux", ["set-environment", "-u", "-t", pane, key]);
        else execFileSync("tmux", ["set-environment", "-t", pane, key, value]);
      } catch {}
    }
    throw error;
  }
  return () => {
    for (const [key, value] of original) {
      if (value === undefined) execFileSync("tmux", ["set-environment", "-u", "-t", pane, key]);
      else execFileSync("tmux", ["set-environment", "-t", pane, key, value]);
    }
  };
}

/** Guest-side assertion to run as a real Pi bash tool before any fixture work. */
export function guestEnvironmentProbeCommand(markerPath) {
  const marker = shellQuote(markerPath);
  return [
    "set -eu",
    'test -z "${PI_AUTO_GOAL_HOST_SENTINEL-}" || exit 91',
    "for key in GH_TOKEN GITHUB_TOKEN GITLAB_TOKEN FORGE_API_TOKEN AGENTSH_API_KEY " +
      "AGENTSH_APPROVER_KEY; do",
    '  if [[ -n "${!key-}" ]]; then',
    '    printf "unexpected guest credential: %s\\n" "$key" >&2; exit 92',
    "  fi",
    "done",
    `printf 'guest-no-host-credentials\\n' > ${marker}`,
  ].join("\n");
}

export class InstalledPiRpc {
  static async start({
    piBin,
    cwd,
    root,
    extensionPaths,
    providerPath,
    providerScript,
    workerBin,
    piAutoBin,
    agentshBin,
    profileFile,
    sudoShimPath,
    helperRuntime = "192h",
    hostSentinel,
    sessionFile,
    forgeInitialState = { default: {}, prs: {} },
    uiResponse = () => ({ cancelled: true }),
    timeoutMs = 20_000,
  }) {
    assert.ok(piBin, "PI_AUTO_GOAL_PI_BIN is required");
    assert.ok(cwd && root, "isolated cwd and root are required");
    assert.ok(Array.isArray(extensionPaths) && extensionPaths.length > 0);
    assert.ok(sessionFile, "a durable explicit parent session file is required");
    assert.ok(providerPath?.startsWith("/nix/store/"), "provider fixture must be immutable");
    assert.ok(workerBin?.startsWith("/nix/store/"), "Goal worker must be immutable");
    assert.ok(piAutoBin?.startsWith("/nix/store/"), "pi-auto executable must be immutable");
    assert.ok(agentshBin?.startsWith("/nix/store/"), "AgentSH binary must be immutable");
    assert.ok(profileFile?.startsWith("/nix/store/"), "pi-microvm profile must be immutable");
    assert.ok(sudoShimPath, "the own-bootstrap-only sudo shim is required");
    assert.ok(hostSentinel, "a test-only parent sentinel is required");
    const agentDir = join(root, "agent");
    const state = join(root, "state");
    const config = join(root, "config");
    const cache = join(root, "cache");
    const data = join(root, "data");
    const workerState = join(root, "tui-workers");
    const delegatedState = join(root, "delegated-goals");
    const scripts = join(root, "provider");
    const bin = join(root, "bin");
    const observerPath = join(root, "fixture-observer.ts");
    const workflowPath = extensionPaths.find((path) => path.endsWith("/workflows/index.ts"));
    assert.ok(workflowPath, "the selected workflow entry is required");
    const workflowContract = join(dirname(workflowPath), "service-contract.ts");
    await Promise.all(
      [agentDir, state, config, cache, data, workerState, delegatedState, scripts, bin].map(
        (path) => mkdir(path, { recursive: true, mode: 0o700 }),
      ),
    );
    const scriptPath = join(scripts, "responses.json");
    const providerLog = join(scripts, "requests.jsonl");
    const forgeStatePath = join(scripts, "forge-state.json");
    const forgePrPath = join(scripts, "forge-pr-fixture.mjs");
    await writeFile(scriptPath, `${JSON.stringify(providerScript)}\n`, { mode: 0o600 });
    await writeFile(providerLog, "", { mode: 0o600 });
    const sudoLog = join(scripts, "sudo.log");
    await writeFile(sudoLog, "", { mode: 0o600 });
    const realSudo = "/run/wrappers/bin/sudo";
    const sudoShim = join(bin, "sudo");
    await writeFile(
      sudoShim,
      `#!/usr/bin/env bash\nexec bash ${shellQuote(sudoShimPath)} ${shellQuote(realSudo)} ` +
        `${shellQuote(agentshBin)} ${process.getuid()} ${process.getgid()} ` +
        `${shellQuote(helperRuntime)} ${shellQuote(sudoLog)} "$@"\n`,
      { mode: 0o700 },
    );
    await chmod(sudoShim, 0o700);
    const agentshConfig = join(config, "agentsh.yml");
    await writeFile(
      agentshConfig,
      `sessions:\n  runtime:\n    default_profile: native\n` +
        `    enable_external_runners: true\n    profiles:\n` +
        `      native:\n        provider: native\n` +
        `      pi-microvm:\n        provider: microvm-external-runner\n` +
        `        profile_file: ${profileFile}\n`,
      { mode: 0o600 },
    );
    await writeFile(forgeStatePath, `${JSON.stringify(forgeInitialState)}\n`, { mode: 0o600 });
    await writeFile(
      forgePrPath,
      `#!/usr/bin/env node\n` +
        `import { basename, dirname } from "node:path";\n` +
        `import { readFileSync } from "node:fs";\n` +
        `import { watch } from "node:fs";\n` +
        `const args = process.argv.slice(2);\n` +
        `const fixturePath = process.env.PI_AUTO_GOAL_FORGE_STATE;\n` +
        `if (args.length === 4 && args[0] === "-R" && args[2] === "watch") {\n` +
        `  const key = args[1] + "#" + args[3];\n` +
        `  let lastEvent = "";\n` +
        `  const current = () => {\n` +
        `    const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));\n` +
        `    return fixture.prs[key] ?? fixture.default;\n` +
        `  };\n` +
        `  console.log(JSON.stringify({ event: "watching" }));\n` +
        `  watch(dirname(fixturePath), (_type, name) => {\n` +
        `    if (name && name.toString() !== basename(fixturePath)) return;\n` +
        `    try {\n` +
        `      const state = current();\n` +
        `      if (state.event && state.eventId && state.eventId !== lastEvent) {\n` +
        `        lastEvent = state.eventId;\n` +
        `        console.log(JSON.stringify({ ...state, event: state.event,\n` +
        `          watchEventId: state.eventId }));\n` +
        `      }\n` +
        `    } catch {}\n` +
        `  });\n` +
        `} else {\n` +
        `if (args.length !== 5 || args[0] !== "-R" || args[2] !== "check" ||\n` +
        `  args[4] !== "--ci-green") process.exit(64);\n` +
        `const fixture = JSON.parse(readFileSync(fixturePath, "utf8"));\n` +
        `const state = fixture.prs[args[1] + "#" + args[3]] ?? fixture.default;\n` +
        `if (!state) process.exit(65);\n` +
        `const verdict = state.state === "closed" ? "closed" :\n` +
        `  state.ci === "failed" ? "failed" :\n` +
        `  state.state === "merged" && state.ci === "green" ? "ok" : "pending";\n` +
        `console.log(JSON.stringify({ verdict, state: state.state, ci: state.ci,\n` +
        `  pr: state.pr, title: state.title, branch: state.branch,\n` +
        `  head: state.head, checks: state.checks ?? {} }));\n` +
        `}\n`,
      { mode: 0o700 },
    );
    await chmod(forgePrPath, 0o700);
    await writeFile(
      observerPath,
      extensionPaths
        .map((path, index) => `import extension${index} from ${JSON.stringify(path)};\n`)
        .join("") +
        `import provider from ${JSON.stringify(providerPath)};\n` +
        `import { workflowService } from ${JSON.stringify(workflowContract)};\n` +
        `import { appendFileSync } from "node:fs";\n` +
        `import { randomUUID } from "node:crypto";\n` +
        `const append = (key, value) => {\n` +
        `  const path = process.env[key];\n` +
        `  if (path) appendFileSync(path, JSON.stringify(value) + "\\n", { mode: 0o600 });\n` +
        `};\n` +
        `async function snapshot() {\n` +
        `  const service = workflowService;\n` +
        `  if (!service) throw new Error("host workflows service unavailable");\n` +
        `  return service.handle({ operation: "snapshot", sessionId: service.sessionId,\n` +
        `    serviceEpoch: service.serviceEpoch });\n` +
        `}\n` +
        `export default async function (pi) {\n` +
        extensionPaths.map((_path, index) => `  await extension${index}(pi);\n`).join("") +
        `  pi.on("session_start", async () => append("PI_AUTO_GOAL_EVENT_LOG", {\n` +
        `    type: "host-session-start", snapshot: await snapshot() }));\n` +
        `  for (const type of ["agent_start", "agent_settled", "tool_execution_end"]) {\n` +
        `    pi.on(type, async (event) => append("PI_AUTO_GOAL_EVENT_LOG", {\n` +
        `      type, event, snapshot: await snapshot() }));\n` +
        `  }\n` +
        `  pi.on("message_end", async (event) => {\n` +
        `    if (event.message?.customType === "harness-state") {\n` +
        `      append("PI_AUTO_GOAL_EVENT_LOG", { type: "host-wake", event,\n` +
        `        snapshot: await snapshot() });\n` +
        `    }\n` +
        `  });\n` +
        `  pi.events.on("workflows:saved-goal-pr-event", async (event) => {\n` +
        `    append("PI_AUTO_GOAL_EVENT_LOG", { type: "saved-pr-event", event,\n` +
        `      snapshot: await snapshot() });\n` +
        `  });\n` +
        `  pi.registerCommand("pi-auto-goal-test-pause", {\n` +
        `    description: "Test-only failure cleanup for a saved Goal",\n` +
        `    handler: async (args, ctx) => {\n` +
        `      const id = args.trim();\n` +
        `      const state = await snapshot();\n` +
        `      const entry = state.delegatedGoals.entries.find((item) => item.id === id);\n` +
        `      if (entry?.status === "active") {\n` +
        `        await workflowService.manageSavedGoal({\n` +
        `          scope: "saved", action: "pause", goal_id: id, request_id: randomUUID(),\n` +
        `        }, ctx);\n` +
        `      }\n` +
        `      append("PI_AUTO_GOAL_EVENT_LOG", { type: "failure-pause", goal_id: id,\n` +
        `        snapshot: await snapshot() });\n` +
        `    },\n` +
        `  });\n` +
        `  pi.registerCommand("pi-auto-goal-test-snapshot", {\n` +
        `    description: "Test-only host workflow snapshot",\n` +
        `    handler: async () => append("PI_AUTO_GOAL_SNAPSHOT_LOG", await snapshot()),\n` +
        `  });\n` +
        `  provider(pi);\n` +
        `}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      join(agentDir, "subagent.json"),
      `${JSON.stringify({
        defaultModel: "pi-auto-goal-fixture/offline-coordinator",
        defaultThinkingLevel: "off",
      })}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      join(agentDir, "model-tiers.json"),
      `${JSON.stringify({
        "pi-auto-goal-fixture": {
          cheap: "offline-coordinator",
          expensive: "offline-coordinator",
          superintelligence: "offline-coordinator",
        },
      })}\n`,
      { mode: 0o600 },
    );
    await writeFile(
      join(agentDir, "pi-goal.json"),
      `${JSON.stringify({
        experimental: { piAutoCoordinator: true },
        continuationLimits: { automaticTurns: 4, noProgressTurns: 3 },
      })}\n`,
      { mode: 0o600 },
    );

    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (forbiddenInheritedKeys.test(key) || key.startsWith("PI_")) continue;
      if (
        [
          "PATH",
          "TMPDIR",
          "LANG",
          "LC_ALL",
          "TERM",
          "NIX_SSL_CERT_FILE",
          "TMUX",
          "TMUX_PANE",
          "TMUX_TMPDIR",
        ].includes(key)
      ) {
        env[key] = value;
      }
    }
    const testPath =
      `${bin}:${agentshBin.slice(0, agentshBin.lastIndexOf("/"))}:` +
      `${piAutoBin.slice(0, piAutoBin.lastIndexOf("/"))}:${process.env.PATH ?? ""}`;
    Object.assign(env, {
      HOME: root,
      PATH: testPath,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: cache,
      XDG_DATA_HOME: data,
      XDG_STATE_HOME: state,
      PI_CODING_AGENT_DIR: agentDir,
      PI_TUI_WORKER_STATE_ROOT: workerState,
      PI_DELEGATED_GOALS_STATE_ROOT: delegatedState,
      PI_AUTO_STATE_DIR: join(root, "pi-auto-state"),
      PI_TUI_WORKER_LAUNCHER: piBin,
      PI_TUI_WORKER_LAUNCH_MODE: "none",
      PI_OWNER_LOCK_ROOT: join(root, "owner-locks"),
      PI_AUTO_GOAL_MOCK_SCRIPT: scriptPath,
      PI_AUTO_GOAL_MOCK_LOG: providerLog,
      PI_AUTO_GOAL_SNAPSHOT_LOG: join(scripts, "host-snapshots.jsonl"),
      PI_AUTO_GOAL_EVENT_LOG: join(scripts, "host-events.jsonl"),
      PI_AUTO_GOAL_HOST_SENTINEL: hostSentinel,
      AGENTSH_CONFIG: agentshConfig,
      AGENTSH_NETHELPER_SOCKET: join(root, "absent-helper", "nethelper.sock"),
      AGENTSH_NETHELPER_CREDENTIAL_FILE: join(root, "absent-helper", "credential"),
      PI_AUTO_GOAL_FORGE_STATE: forgeStatePath,
      PI_FORGE_PR_BIN: forgePrPath,
      PI_AUTO_GOAL_WORKER_BIN: workerBin,
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      PI_SKIP_VERSION_CHECK: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      TERM: "dumb",
    });
    assert.equal(env.PI_TUI_WORKER_STATE_ROOT, workerState);
    const permittedFixtureKeys = new Set([
      "AGENTSH_CONFIG",
      "AGENTSH_NETHELPER_SOCKET",
      "AGENTSH_NETHELPER_CREDENTIAL_FILE",
    ]);
    assert.ok(
      !Object.keys(env).some(
        (key) => forbiddenInheritedKeys.test(key) && !permittedFixtureKeys.has(key),
      ),
    );
    const restoreTmuxEnvironment = isolateTmuxSession({
      HOME: root,
      PATH: testPath,
      PI_AUTO_GOAL_HOST_SENTINEL: hostSentinel,
      AGENTSH_CONFIG: agentshConfig,
      AGENTSH_NETHELPER_SOCKET: join(root, "absent-helper", "nethelper.sock"),
      AGENTSH_NETHELPER_CREDENTIAL_FILE: join(root, "absent-helper", "credential"),
      XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: cache,
      XDG_DATA_HOME: data,
      XDG_STATE_HOME: state,
      PI_CODING_AGENT_DIR: agentDir,
      PI_TUI_WORKER_STATE_ROOT: workerState,
      PI_DELEGATED_GOALS_STATE_ROOT: delegatedState,
      PI_AUTO_STATE_DIR: join(root, "pi-auto-state"),
    });

    const args = [
      "--mode",
      "rpc",
      "--session",
      sessionFile,
      "--no-extensions",
      "--no-skills",
      "--extension",
      observerPath,
    ];
    args.push("--provider", "pi-auto-goal-fixture", "--model", "offline-coordinator");
    let child;
    try {
      child = spawn(piBin, args, {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      restoreTmuxEnvironment();
      throw error;
    }
    return new InstalledPiRpc(child, {
      providerLog,
      snapshotLog: join(scripts, "host-snapshots.jsonl"),
      eventLog: join(scripts, "host-events.jsonl"),
      sudoLog,
      forgeStatePath,
      workerStateRoot: workerState,
      receiptStateRoot: join(root, "pi-auto-state"),
      workerBin,
      piAutoBin,
      uiResponse,
      timeoutMs,
      root,
      restoreTmuxEnvironment,
    });
  }

  constructor(
    child,
    {
      providerLog,
      snapshotLog,
      eventLog,
      sudoLog,
      forgeStatePath,
      workerStateRoot,
      receiptStateRoot,
      workerBin,
      piAutoBin,
      uiResponse,
      timeoutMs,
      root,
      restoreTmuxEnvironment,
    },
  ) {
    this.child = child;
    this.providerLog = providerLog;
    this.snapshotLog = snapshotLog;
    this.eventLog = eventLog;
    this.sudoLog = sudoLog;
    this.forgeStatePath = forgeStatePath;
    this.workerStateRoot = workerStateRoot;
    this.receiptStateRoot = receiptStateRoot;
    this.workerBin = workerBin;
    this.piAutoBin = piAutoBin;
    this.uiResponse = uiResponse;
    this.restoreTmuxEnvironment = restoreTmuxEnvironment;
    this.timeoutMs = timeoutMs;
    this.root = root;
    this.events = [];
    this.stdout = "";
    this.stderr = "";
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.waiters = [];
    child.stdout.on("data", (chunk) => this.#consume(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => this.#rejectAll(error));
    child.on("close", (code, signal) => {
      this.exit = { code, signal };
      this.#rejectAll(new Error(`Installed Pi exited (${code ?? signal}): ${this.stderr}`));
    });
  }

  #consume(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const newline = this.buffer.indexOf(0x0a);
      if (newline < 0) break;
      const raw = this.buffer.subarray(0, newline);
      this.buffer = this.buffer.subarray(newline + 1);
      if (!raw.length) continue;
      const line = raw.toString("utf8");
      this.stdout += `${line}\n`;
      let record;
      try {
        record = JSON.parse(line);
      } catch (error) {
        this.#rejectAll(new Error(`Invalid Pi RPC JSONL: ${error.message}: ${line.slice(0, 300)}`));
        continue;
      }
      if (record.type === "extension_ui_request") {
        this.events.push(record);
        if (["confirm", "select", "input", "editor"].includes(record.method)) {
          const response = this.uiResponse(record);
          this.child.stdin.write(
            `${JSON.stringify({ type: "extension_ui_response", id: record.id, ...response })}\n`,
          );
        }
        this.#notify(record);
        continue;
      }
      if (record.type === "response" && record.id && this.pending.has(record.id)) {
        const pending = this.pending.get(record.id);
        this.pending.delete(record.id);
        clearTimeout(pending.timer);
        if (record.success) pending.resolve(record);
        else pending.reject(new Error(`RPC ${record.command} failed: ${record.error}`));
      } else {
        this.events.push(record);
        this.#notify(record);
      }
    }
  }

  #notify(record) {
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(record)) {
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(record);
      }
    }
  }

  #rejectAll(error) {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }

  request(type, fields = {}) {
    assert.ok(!this.exit, "Pi RPC process is already closed");
    const id = `fixture-${randomUUID()}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC ${type} timed out; stderr: ${this.stderr}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    });
  }

  waitFor(predicate, label, timeoutMs = this.timeoutMs, after = -1) {
    const existing = this.events.find((event, index) => index > after && predicate(event));
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          reject(new Error(`Timed out waiting for ${label}; stderr: ${this.stderr}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  async promptAndWait(message, timeoutMs = this.timeoutMs) {
    const after = this.events.length - 1;
    const settled = this.waitFor(
      (event) => event.type === "agent_settled",
      "agent_settled",
      timeoutMs,
      after,
    );
    const accepted = await this.request("prompt", { message });
    assert.equal(accepted.data?.disposition, "started");
    return settled;
  }

  async getState() {
    return (await this.request("get_state")).data;
  }

  async getEntries() {
    return (await this.request("get_entries")).data.entries;
  }

  async getCommands() {
    return (await this.request("get_commands")).data.commands;
  }

  async setForgePr(repository, number, state) {
    const fixture = JSON.parse(await readFile(this.forgeStatePath, "utf8"));
    fixture.prs[`${repository}#${number}`] = state;
    const temporary = `${this.forgeStatePath}.tmp-${randomUUID()}`;
    await writeFile(temporary, `${JSON.stringify(fixture)}\n`, { mode: 0o600 });
    await rename(temporary, this.forgeStatePath);
  }

  async sudoLogText() {
    return readFile(this.sudoLog, "utf8");
  }

  async pauseGoalForCleanup(goalId) {
    const before = (await this.hostEvents()).length;
    const result = await this.request("prompt", {
      message: `/pi-auto-goal-test-pause ${goalId}`,
    });
    assert.equal(result.data?.disposition, "handled");
    return this.waitForHostEvent(
      (event) =>
        event.type === "failure-pause" &&
        event.goal_id === goalId &&
        event.snapshot?.delegatedGoals?.entries?.some(
          (entry) => entry.id === goalId && entry.status !== "active",
        ),
      `failure cleanup pause (${before} prior host events)`,
      180_000,
    );
  }

  async findPiAutoGoalManifest(childId) {
    const workers = join(this.workerStateRoot, "workers");
    const entries = await readdir(workers, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const manifestPath = join(workers, entry.name, "manifest.json");
      const manifest = JSON.parse(await readFile(manifestPath, "utf8").catch(() => "null"));
      if (manifest?.childId !== childId) continue;
      assert.equal(
        manifest.piAutoGoal?.manifestPath,
        join(workers, entry.name, "pi-auto-goal-manifest.json"),
      );
      return { manifestPath, manifest };
    }
    throw new Error(`No exact pi-auto worker manifest found for child ${childId}`);
  }

  async goalStatus(childId) {
    const { manifestPath, manifest } = await this.findPiAutoGoalManifest(childId);
    const result = spawnSync(this.workerBin, ["--goal-status", manifest.piAutoGoal.manifestPath], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: this.root,
        XDG_CONFIG_HOME: join(this.root, "config"),
        XDG_CACHE_HOME: join(this.root, "cache"),
        XDG_DATA_HOME: join(this.root, "data"),
        XDG_STATE_HOME: join(this.root, "state"),
        PI_AUTO_STATE_DIR: this.receiptStateRoot,
        GIT_CONFIG_NOSYSTEM: "1",
      },
      timeout: 20_000,
    });
    assert.equal(result.status, 0, result.stderr);
    return { manifestPath, manifest, status: JSON.parse(result.stdout) };
  }

  async providerRequests() {
    return this.#readJsonl(this.providerLog);
  }

  async hostSnapshots() {
    return this.#readJsonl(this.snapshotLog);
  }

  async hostEvents() {
    return this.#readJsonl(this.eventLog);
  }

  async waitForHostEvent(predicate, label, timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const events = await this.hostEvents();
      const match = events.find(predicate);
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for host event ${label}; stderr: ${this.stderr}`);
  }

  async #readJsonl(path) {
    const { readFile } = await import("node:fs/promises");
    const contents = await readFile(path, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    return contents
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }

  async takeHostSnapshot() {
    const before = (await this.hostSnapshots()).length;
    const result = await this.request("prompt", { message: "/pi-auto-goal-test-snapshot" });
    assert.equal(result.data?.disposition, "handled");
    const deadline = Date.now() + this.timeoutMs;
    while (Date.now() < deadline) {
      const snapshots = await this.hostSnapshots();
      if (snapshots.length > before) return snapshots.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(
      `Host snapshot command did not write an ordinary snapshot; stderr: ${this.stderr}`,
    );
  }

  async close() {
    if (!this.child.stdin.destroyed) this.child.stdin.end();
    try {
      if (!this.exit) {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            this.child.kill("SIGTERM");
            const killTimer = setTimeout(() => this.child.kill("SIGKILL"), 3000);
            this.child.once("close", () => clearTimeout(killTimer));
            reject(new Error(`Pi did not shut down cleanly; stderr: ${this.stderr}`));
          }, 5000);
          this.child.once("close", (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
          });
        });
      }
      return this.exit;
    } finally {
      this.restoreTmuxEnvironment?.();
      this.restoreTmuxEnvironment = undefined;
    }
  }
}
