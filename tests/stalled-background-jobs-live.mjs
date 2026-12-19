// Real systemd + native TUI worker proof for #797. No deployed wrapper or Paseo is used.
// node tests/stalled-background-jobs-live.mjs IMMUTABLE_RAW_PI TREE [SECONDS=390] [stall|absent]
// Use the raw Nix Pi binary, never the deployed pi or pi-tui-worker wrapper.
// Evidence and private state are retained in the printed directory. All owned units and the
// private tmux server are stopped explicitly after recording the non-termination assertion.
import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { watch } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const exec = promisify(execFile);
const self = fileURLToPath(import.meta.url);
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const rows = async (path) =>
  (await readFile(path, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map(JSON.parse);
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const updates = (row) => row.message?.details?.updates ?? [];
const ownerStalled = (row) => updates(row).some((u) => u.state === "stalled" && u.stall);
const parentStalled = (row) =>
  updates(row).some((u) => u.state === "waiting-on-stalled-jobs" && u.stalled_jobs?.length);
async function until(test, label, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await test();
    if (value) return value;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
async function runtimeHashes(tree) {
  const hashes = {};
  async function visit(relative) {
    for (const entry of await readdir(join(tree, relative), { withFileTypes: true })) {
      const path = join(relative, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (/\.(ts|mjs|js)$/.test(path) && !path.includes(".test."))
        hashes[path] = createHash("sha256")
          .update(await readFile(join(tree, path)))
          .digest("hex");
    }
  }
  for (const directory of ["background-job", "subagent", "shared"]) await visit(directory);
  return hashes;
}
async function command(file, args, options = {}) {
  try {
    const result = await exec(file, args, { timeout: 15_000, ...options });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

if (process.argv[2] !== "--inside") {
  const [piArg, treeArg, seconds = "390", expected = "stall"] = process.argv.slice(2);
  assert(piArg && treeArg, "Pass immutable raw Pi and production tree");
  const pi = await realpath(piArg);
  assert(pi.startsWith("/nix/store/"), "Runtime must be immutable");
  assert(["stall", "absent"].includes(expected));
  assert(Number(seconds) >= 1 && Number(seconds) <= 900);
  // Reject deployed wrappers that set real state or connect to a daemon.
  const wrapper = await readFile(pi, "utf8");
  assert(!/PASEO_HOST|PI_CODING_AGENT_DIR=|permission-gate run/.test(wrapper));
  const root = await mkdtemp(join(tmpdir(), "stall-live-"));
  const home = join(root, "home");
  const agentDir = join(home, "agent");
  for (const dir of [home, agentDir, join(root, "workspace"), join(root, "runtime")])
    await mkdir(dir, { recursive: true, mode: 0o700 });
  const fixture = join(dirname(self), "stalled-background-jobs-live-fixture.ts");
  const tree = await realpath(treeArg);
  await writeFile(
    join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "offline-stall-proof",
      defaultModel: "fake",
      defaultProjectTrust: "never",
      retry: { enabled: false },
      compaction: { enabled: false },
      extensions: [fixture, join(tree, "background-job/index.ts"), join(tree, "subagent/index.ts")],
    }),
    { mode: 0o600 },
  );
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TERM: "xterm-256color",
    LANG: "C.UTF-8",
    TMPDIR: root,
    // systemctl's user transport needs the real runtime bus. Job runtime directories are
    // separately keyed by the private agent root, never by deployed state.
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid()}`,
    DBUS_SESSION_BUS_ADDRESS:
      process.env.DBUS_SESSION_BUS_ADDRESS ?? `unix:path=/run/user/${process.getuid()}/bus`,
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    PI_CODING_AGENT_DIR: agentDir,
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
    PI_TUI_WORKER_STATE_ROOT: join(root, "workers"),
    PI_TUI_WORKER_LAUNCHER: pi,
    PI_TUI_WORKER_LAUNCH_MODE: "none",
    PI_SKIP_VERSION_CHECK: "1",
    PI_TELEMETRY: "0",
    PI_OFFLINE: "1",
    STALL_PROOF_LOG: join(root, "fixture.jsonl"),
  };
  const shellPath = await realpath((await exec("bash", ["-c", "command -v bash"])).stdout.trim());
  env.SHELL = shellPath;
  const tmuxConfig = join(root, "tmux.conf");
  // Host zshenv replaces PATH using HOME. Use a non-login immutable bash instead.
  await writeFile(tmuxConfig, `set-option -g default-shell ${quote(shellPath)}\n`);
  const socket = join(root, "tmux.sock");
  const envArgs = ["-i", ...Object.entries(env).map(([k, v]) => `${k}=${v}`)];
  const args = [self, "--inside", root, pi, tree, seconds, expected];
  const shell =
    [process.execPath, ...args].map(quote).join(" ") +
    ` >${quote(join(root, "driver.stdout"))} 2>${quote(join(root, "driver.stderr"))}`;
  const beforeHashes = await runtimeHashes(tree);
  await writeFile(
    join(root, "production-hashes-before.json"),
    JSON.stringify(beforeHashes, null, 2),
  );
  const revision = await command("git", ["-C", tree, "rev-parse", "HEAD"]);
  const dirty = await command("git", ["-C", tree, "status", "--porcelain"]);
  await writeFile(
    join(root, "isolation.json"),
    JSON.stringify({ env, socket, pi, tree, revision, dirty }, null, 2),
  );
  console.log(JSON.stringify({ event: "started", root, socket, seconds, expected }));
  let watcher;
  let timer;
  let result;
  let heartbeatAt = 0;
  try {
    const started = await command("env", [
      ...envArgs,
      "tmux",
      "-S",
      socket,
      "-f",
      tmuxConfig,
      "new-session",
      "-d",
      "-s",
      "stall-proof",
      "-x",
      "160",
      "-y",
      "50",
      shell,
    ]);
    assert.equal(started.code, 0, JSON.stringify(started));
    result = await new Promise((done, reject) => {
      let reading = false;
      const check = async () => {
        if (reading) return;
        reading = true;
        try {
          const samples = await json(join(root, "accounting.json")).catch(() => []);
          const latest = samples.at(-1);
          if (latest && latest.at !== heartbeatAt) {
            heartbeatAt = latest.at;
            console.log(JSON.stringify({ event: "accounting", root, ...latest }));
          }
          done(await json(join(root, "result.json")));
        } catch (error) {
          if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) reject(error);
        } finally {
          reading = false;
        }
      };
      watcher = watch(root, check);
      timer = setTimeout(
        () => reject(new Error("Probe exceeded its outer bound")),
        (Number(seconds) + 150) * 1000,
      );
      void check();
    });
  } finally {
    watcher?.close();
    clearTimeout(timer);
    const afterHashes = await runtimeHashes(tree);
    await writeFile(
      join(root, "production-hashes-after.json"),
      JSON.stringify(afterHashes, null, 2),
    );
    const drift = [...new Set([...Object.keys(beforeHashes), ...Object.keys(afterHashes)])]
      .filter((path) => beforeHashes[path] !== afterHashes[path])
      .map((path) => ({ path, before: beforeHashes[path], after: afterHashes[path] }));
    await writeFile(join(root, "production-drift.json"), JSON.stringify(drift, null, 2));
    // An outer timeout must not leave a detached systemd command behind.
    const ownedJobs = join(agentDir, "state/background-jobs-v1/jobs");
    const emergencyCleanup = [];
    for (const name of await readdir(ownedJobs).catch(() => [])) {
      if (!/^job-[a-f0-9]{24}$/.test(name)) continue;
      const launch = await json(join(ownedJobs, name, "launch.json")).catch(() => null);
      if (launch?.unit !== `pi-job-${name}.service`) continue;
      const stop = await command("env", [...envArgs, "systemctl", "--user", "stop", launch.unit]);
      const after = await command("env", [
        ...envArgs,
        "systemctl",
        "--user",
        "show",
        launch.unit,
        "--property=ActiveState,MainPID",
      ]);
      emergencyCleanup.push({ unit: launch.unit, stop, after });
      assert(
        !after.stdout.split("\n").includes("ActiveState=active"),
        "Owned systemd unit survived outer cleanup",
      );
    }
    await writeFile(
      join(root, "outer-unit-cleanup.json"),
      JSON.stringify(emergencyCleanup, null, 2),
    );
    // Only the exact private server is addressed, even on a failed launch.
    const cleanup = await command("env", [...envArgs, "tmux", "-S", socket, "kill-server"]);
    const absent = await command("env", [...envArgs, "tmux", "-S", socket, "list-sessions"]);
    await writeFile(join(root, "tmux-cleanup.json"), JSON.stringify({ cleanup, absent }, null, 2));
    assert.notEqual(absent.code, 0, "Private tmux server survived cleanup");
  }
  console.log(
    JSON.stringify({
      event: "result",
      root,
      passed: result?.passed,
      expected,
      job: result?.job?.id,
      elapsedMs: result?.elapsedMs,
      ownerStall: result?.ownerStall,
      parentStall: result?.parentStall,
      remainedActiveBeforeExplicitCleanup: result?.remainedActiveBeforeExplicitCleanup,
      cleanup: result?.cleanup,
      error: result?.error,
    }),
  );
  process.exitCode = result?.passed ? 0 : 1;
} else {
  const [root, pi, tree, secondsArg, expected] = process.argv.slice(3);
  const seconds = Number(secondsArg);
  const log = process.env.STALL_PROOF_LOG;
  const jobRoot = join(process.env.PI_CODING_AGENT_DIR, "state/background-jobs-v1/jobs");
  const child = spawn(
    pi,
    [
      "--mode",
      "rpc",
      "--offline",
      "--session",
      join(root, "parent.jsonl"),
      "--no-skills",
      "--provider",
      "offline-stall-proof",
      "--model",
      "fake",
    ],
    {
      cwd: join(root, "workspace"),
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const events = [];
  const errors = [];
  const stdout = createInterface({ input: child.stdout });
  stdout.on("line", (line) => {
    try {
      events.push(JSON.parse(line));
    } catch {
      errors.push(line);
    }
  });
  child.stderr.on("data", (part) => errors.push(String(part)));
  const exit = new Promise((done) => child.once("exit", (code, signal) => done({ code, signal })));
  let id = 0;
  const rpc = async (type, fields = {}) => {
    const requestId = `proof-${++id}`;
    child.stdin.write(JSON.stringify({ id: requestId, type, ...fields }) + "\n");
    const result = await until(
      () => events.find((e) => e.type === "response" && e.id === requestId),
      type,
      90_000,
    );
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  };
  const toolResults = (list) =>
    list.filter((r) => r.event === "message_end" && r.message?.role === "toolResult");
  const status = async () => {
    const start = events.length;
    await rpc("prompt", { message: "PROOF_STATUS", streamingBehavior: "followUp" });
    return until(
      () =>
        events
          .slice(start)
          .find(
            (e) =>
              e.type === "message_end" &&
              e.message?.role === "toolResult" &&
              e.message.toolName === "subagent",
          ),
      "parent status",
    );
  };
  let job;
  let result = { passed: false, expected, tree };
  const samples = [];
  const accounting = async () => {
    const unit = job.launch.unit;
    const systemd = await command("systemctl", [
      "--user",
      "show",
      unit,
      "--property=ActiveState,SubState,MainPID,InvocationID,CPUUsageNSec,ControlGroup",
    ]);
    const cgroup = /^ControlGroup=(.+)$/m.exec(systemd.stdout)?.[1];
    assert(cgroup?.startsWith("/user.slice/") && !cgroup.includes(".."));
    const cpuStat = await readFile(join("/sys/fs/cgroup", cgroup, "cpu.stat"), "utf8");
    const procs = await readFile(join("/sys/fs/cgroup", cgroup, "cgroup.procs"), "utf8");
    const processes = await Promise.all(
      procs
        .trim()
        .split("\n")
        .filter(Boolean)
        .map(async (pid) => ({
          pid,
          command: (await readFile(`/proc/${pid}/cmdline`, "utf8")).replaceAll("\0", " "),
          threads: await Promise.all(
            (await readdir(`/proc/${pid}/task`)).map(async (tid) => ({
              tid,
              name: (await readFile(`/proc/${pid}/task/${tid}/comm`, "utf8")).trim(),
              schedstat: (await readFile(`/proc/${pid}/task/${tid}/schedstat`, "utf8")).trim(),
            })),
          ),
        })),
    );
    const output = await readFile(join(job.directory, "output.log"));
    const sample = {
      at: Date.now(),
      unit,
      systemd,
      cpuStat,
      processes,
      outputBytes: output.length,
    };
    samples.push(sample);
    await writeFile(join(root, "accounting.json"), JSON.stringify(samples, null, 2));
    console.log(JSON.stringify({ event: "accounting", ...sample }));
    return sample;
  };
  try {
    await rpc("get_state");
    await rpc("prompt", { message: "Launch the isolated stalled-job proof." });
    job = await until(
      async () => {
        for (const name of await readdir(jobRoot).catch(() => [])) {
          if (!/^job-[a-f0-9]{24}$/.test(name)) continue;
          const directory = join(jobRoot, name);
          try {
            const launch = await json(join(directory, "launch.json"));
            if (launch.unit) return { id: name, directory, launch };
          } catch {}
        }
      },
      "real systemd job",
      90_000,
    );
    assert.match(job.launch.unit, /^pi-job-job-[a-f0-9]{24}\.service$/);
    const waiting = await until(async () => {
      const data = await rows(log);
      return toolResults(data).find(
        (r) => r.role === "worker" && r.message.details?.action === "yield",
      );
    }, "worker production yield");
    const firstStatus = await status();
    assert.equal(firstStatus.message.isError, false);
    assert.equal(firstStatus.message.details.group.children[0].status, "waiting");
    const started = Date.now();
    const first = await accounting();
    assert.match(first.systemd.stdout, /ActiveState=active/);
    while (Date.now() - started < seconds * 1000) {
      await delay(Math.min(30_000, seconds * 1000 - (Date.now() - started)));
      await accounting();
      if (expected === "stall") {
        const data = await rows(log);
        const ownerStall = data.some((r) => r.role === "worker" && ownerStalled(r));
        const parentStall = data.some((r) => r.role === "parent" && parentStalled(r));
        if (ownerStall && parentStall) break;
      }
    }
    const finalStatus = await status();
    const finalRows = await rows(log);
    const ownerMessages = finalRows.filter(
      (r) =>
        r.role === "worker" &&
        r.event === "message_end" &&
        r.message.customType === "harness-state",
    );
    const parentMessages = finalRows.filter(
      (r) =>
        r.role === "parent" &&
        r.event === "message_end" &&
        r.message.customType === "harness-state",
    );
    const ownerStall = ownerMessages.some(ownerStalled);
    const parentStall = parentMessages.some(parentStalled);
    const ownerAlerts = ownerMessages.flatMap(updates).filter((u) => u.state === "stalled");
    const parentAlerts = parentMessages
      .flatMap(updates)
      .filter((u) => u.state === "waiting-on-stalled-jobs");
    const final = await accounting();
    result = {
      ...result,
      job,
      elapsedMs: Date.now() - started,
      firstStatus,
      finalStatus,
      waiting,
      ownerMessages,
      parentMessages,
      ownerStall,
      parentStall,
      ownerAlertCount: ownerAlerts.length,
      parentAlertCount: parentAlerts.length,
      remainedActiveBeforeExplicitCleanup: final.systemd.stdout.includes("ActiveState=active\n"),
      samples,
    };
    assert.equal(finalStatus.message.isError, false);
    const finalWorker = finalStatus.message.details.group.children[0];
    assert.equal(finalWorker.status, "waiting", "Worker must remain alive and waiting");
    assert.equal(final.systemd.code, 0);
    assert.equal(result.remainedActiveBeforeExplicitCleanup, true, "Stall must not stop the job");
    assert.equal(final.outputBytes, first.outputBytes, "Hung command unexpectedly emitted output");
    assert(final.processes.some((p) => p.command.trim() === "sleep infinity"));
    assert(finalRows.filter((r) => r.event === "dispatch").every((r) => r.network === false));
    if (expected === "stall") {
      assert.equal(finalWorker.stalled_jobs?.length, 1);
      assert.equal(finalWorker.stalled_jobs[0].job_id, job.id);
      assert(finalWorker.stalled_jobs[0].stall.durationMs >= 300_000);
      assert.equal(finalWorker.stalled_jobs[0].stall.outputBytes, 0);
      const stalled = finalWorker.stalled_jobs[0].stall;
      assert(Number.isFinite(stalled.cpuUsec) && stalled.cpuUsec >= 0);
      assert.equal(typeof stalled.identity, "string");
      assert(stalled.identity.length > 0, "Stall evidence must retain an observation identity");
      const command = (sample) =>
        sample.processes.find((p) => p.command.trim() === "sleep infinity");
      const firstCommand = command(first);
      assert(firstCommand);
      for (const sample of samples) {
        const observed = command(sample);
        assert.equal(observed?.pid, firstCommand.pid);
        assert.deepEqual(
          observed.threads.map((t) => t.schedstat.split(" ")[0]),
          firstCommand.threads.map((t) => t.schedstat.split(" ")[0]),
          "Hung command consumed CPU during the proof",
        );
      }
      assert.equal(ownerAlerts[0].job_id, job.id);
      assert.deepEqual(ownerAlerts[0].stall, stalled, "Parent must retain actual owner evidence");
      assert.deepEqual(parentAlerts[0].stalled_jobs[0].stall, stalled);
      assert.equal(parentAlerts[0].child_id, finalWorker.child_id);
    }
    assert.equal(
      ownerAlerts.length,
      expected === "stall" ? 1 : 0,
      "Owner must receive one alert per stalled episode",
    );
    assert.equal(
      parentAlerts.length,
      expected === "stall" ? 1 : 0,
      "Parent must receive one alert per stalled episode",
    );
    assert.equal(ownerStall, expected === "stall", "Owner stall notification differs");
    assert.equal(parentStall, expected === "stall", "Parent stall notification differs");
    result.passed = true;
  } catch (error) {
    result.error = error.stack;
  } finally {
    // Explicit cleanup happens only after the active-job evidence above is saved.
    const units = [];
    for (const name of await readdir(jobRoot).catch(() => [])) {
      if (!/^job-[a-f0-9]{24}$/.test(name)) continue;
      const launch = await json(join(jobRoot, name, "launch.json")).catch(() => null);
      if (!launch?.unit || launch.unit !== `pi-job-${name}.service`) continue;
      const before = await command("systemctl", [
        "--user",
        "show",
        launch.unit,
        "--property=ActiveState,MainPID",
      ]);
      const stop = await command("systemctl", ["--user", "stop", launch.unit]);
      const after = await command("systemctl", [
        "--user",
        "show",
        launch.unit,
        "--property=ActiveState,MainPID",
      ]);
      units.push({ unit: launch.unit, before, stop, after });
      if (/ActiveState=active\n/.test(after.stdout)) result.passed = false;
    }
    child.kill("SIGTERM");
    const stopDeadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const parentExit = await exit;
    clearTimeout(stopDeadline);
    stdout.close();
    result.cleanup = { units, parentExit };
    await writeFile(join(root, "rpc-events.json"), JSON.stringify(events, null, 2));
    await writeFile(join(root, "rpc-errors.json"), JSON.stringify(errors, null, 2));
    await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2));
  }
}
