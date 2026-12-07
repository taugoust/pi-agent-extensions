#!/usr/bin/env node
// Replay focused model traces edge-by-edge against real managers and lock files.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const modelDir = join(root, "spec/delivery");
const loader = join(root, "spec/delivery/diff/lib/loader.mjs");
const worker = join(here, "worker.mjs");
const out = mkdtempSync(join(tmpdir(), "headless-owner-model-"));
const seed = option("--seed", "0x51a7e");
const traces = Number(option("--traces", "8"));
const maxSteps = Number(option("--steps", "16"));
const candidate = resolve(option("--candidate", join(root, "subagent/headless-foreground.ts")));
const scenarioFilter = option("--scenario", undefined);
const reportDir = option("--out", undefined);

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
}
function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, "#bigint")) return Number(value["#bigint"]);
  if (Object.hasOwn(value, "#set")) return value["#set"].map(decode);
  if (Object.hasOwn(value, "#tup")) return value["#tup"].map(decode);
  if (Object.hasOwn(value, "tag")) return value.tag;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "#meta")
      .map(([key, item]) => [key, decode(item)]),
  );
}
function quint(args) {
  return spawnSync("quint", args, {
    cwd: modelDir,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
}
function traceFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort()
    .map((name) => join(dir, name));
}
function readTrace(file) {
  const trace = decode(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(trace.vars.includes("s"), `Not a headless-owner trace ${file}`);
  return {
    name: file.slice(file.lastIndexOf("/") + 1).replace(/\.itf\.json$/, ""),
    states: trace.states.map((state) => decode(state.s)),
  };
}
function generateTraces() {
  const scenariosDir = join(out, "scenarios");
  const randomDir = join(out, "random");
  const staleDir = join(out, "stale");
  const witnessDir = join(out, "witness");
  mkdirSync(scenariosDir);
  mkdirSync(randomDir);
  mkdirSync(staleDir);
  mkdirSync(witnessDir);
  const scenarios = quint([
    "test",
    "headless-owner-scenarios.qnt",
    "--backend",
    "rust",
    "--out-itf",
    join(scenariosDir, "{test}_{seq}.itf.json"),
  ]);
  assert.equal(scenarios.status, 0, `${scenarios.stdout}\n${scenarios.stderr}`);
  const random = quint([
    "run",
    "headless-owner.qnt",
    "--mbt",
    "--step",
    "step",
    "--max-samples",
    String(traces),
    "--n-traces",
    String(traces),
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--invariants",
    "modelSafety",
    "boundedRecoverable",
    "--backend",
    "rust",
    "--out-itf",
    join(randomDir, "trace{seq}.itf.json"),
  ]);
  assert.equal(random.status, 0, `${random.stdout}\n${random.stderr}`);
  const stale = quint([
    "run",
    "headless-owner.qnt",
    "--init",
    "initStaleSelf",
    "--mbt",
    "--step",
    "step",
    "--max-samples",
    "1",
    "--n-traces",
    "1",
    "--max-steps",
    "8",
    "--seed",
    seed,
    "--invariants",
    "modelSafety",
    "boundedRecoverable",
    "--backend",
    "rust",
    "--out-itf",
    join(staleDir, "stale-self-{seq}.itf.json"),
  ]);
  assert.equal(stale.status, 0, `${stale.stdout}\n${stale.stderr}`);
  const witness = quint([
    "run",
    "headless-owner.qnt",
    "--init",
    "initStaleSelf",
    "--step",
    "step",
    "--max-samples",
    "1",
    "--n-traces",
    "1",
    "--max-steps",
    "1",
    "--seed",
    seed,
    "--invariant",
    "w_staleSelfLock",
    "--backend",
    "rust",
    "--out-itf",
    join(witnessDir, "stale-self-witness-{seq}.itf.json"),
  ]);
  assert.notEqual(witness.status, 0, `${witness.stdout}\n${witness.stderr}`);
  assert.ok(witness.stdout.includes("[violation]"), witness.stdout);
  return [
    ...traceFiles(scenariosDir).map(readTrace),
    ...traceFiles(randomDir).map(readTrace),
    ...traceFiles(staleDir).map(readTrace),
    ...traceFiles(witnessDir).map(readTrace),
  ];
}
function processToken(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z" || fields[0] === "X" || !/^\d+$/.test(fields[19] ?? "")) return null;
    return `${pid}:${fields[19]}`;
  } catch {
    return null;
  }
}
function startWorker(role, dataRoot) {
  const child = spawn(process.execPath, ["--import", loader, worker], {
    cwd: root,
    env: {
      ...process.env,
      HEADLESS_MODULE: candidate,
      HEADLESS_ROOT: dataRoot,
      HEADLESS_ROLE: role,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = [];
  const errors = [];
  child.stderr.on("data", (chunk) => errors.push(String(chunk)));
  lines.on("line", (line) => pending.shift()?.(JSON.parse(line)));
  return {
    pid: child.pid,
    root: dataRoot,
    request(action) {
      child.stdin.write(`${JSON.stringify({ action })}\n`);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Worker ${role} timeout on ${action}. ${errors.join("")}`)),
          10_000,
        );
        pending.push((response) => {
          clearTimeout(timer);
          resolve(response);
        });
      });
    },
    async stop() {
      lines.close();
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    },
  };
}
function roleOfPid(pid, owner, foreign) {
  if (pid === owner.pid) return "owner";
  if (foreign && pid === foreign.pid) return "foreign";
  return `pid:${pid}`;
}
function normalizeModel(state) {
  const managers = Object.fromEntries(state.managers.map((m) => [m.instance, m]));
  const processes = state.processes
    .map((p) => (p.pid === 10 ? "owner" : p.pid === 20 ? "foreign" : `pid:${p.pid}`))
    .sort();
  const locks = state.locks
    .map((lock) => ({
      role: lock.pid === 10 ? "owner" : lock.pid === 20 ? "foreign" : `pid:${lock.pid}`,
      tokenMatchesProcess: state.processes.some(
        (process) => process.pid === lock.pid && process.token === lock.token,
      ),
    }))
    .sort((a, b) => a.role.localeCompare(b.role));
  return {
    managers,
    processes,
    locks,
    sessionRole:
      state.sessionPid === 0
        ? "none"
        : state.sessionPid === 10
          ? "owner"
          : state.sessionPid === 20
            ? "foreign"
            : `pid:${state.sessionPid}`,
  };
}
function compareProjection(traceName, index, move, state, owner, foreign, ownerView, foreignView) {
  const expected = normalizeModel(state);
  const actualManagers = {
    old: ownerView.managers.old,
    new: ownerView.managers.new,
    foreign: foreignView?.managers.foreign ?? "Inactive",
  };
  const actualProcesses = ["owner", ...(foreign ? ["foreign"] : [])].sort();
  const actualLocks = [...ownerView.locks]
    .map((lock) => {
      const role = roleOfPid(lock.pid, owner, foreign);
      const process = role === "owner" ? ownerView.process : foreignView?.process;
      return { role, tokenMatchesProcess: !!process && lock.token === process.token };
    })
    .sort((a, b) => a.role.localeCompare(b.role));
  const actualSession = ["old", "new"].some(
    (name) => actualManagers[name] === "Active" || actualManagers[name] === "Closing",
  )
    ? "owner"
    : actualManagers.foreign === "Active" || actualManagers.foreign === "Closing"
      ? "foreign"
      : "none";
  const rules = [];
  for (const role of ["old", "new", "foreign"])
    if (expected.managers[role].status !== actualManagers[role])
      rules.push(`${move}:manager-${role}`);
  if (JSON.stringify(expected.processes) !== JSON.stringify(actualProcesses))
    rules.push(`${move}:processes`);
  if (JSON.stringify(expected.locks) !== JSON.stringify(actualLocks)) rules.push(`${move}:locks`);
  if (expected.sessionRole !== actualSession) rules.push(`${move}:session`);
  const expectedRecovered = state.serviceRecovered;
  const actualRecovered =
    actualSession !== "none" &&
    Object.entries(actualManagers).some(
      ([name, status]) =>
        status === "Active" &&
        actualSession !== "none" &&
        ownerView.locks.some(
          (lock) =>
            lock.pid ===
              (actualSession === "owner" ? ownerView.process.pid : foreignView?.process.pid) &&
            lock.token ===
              (name === "foreign" ? foreignView?.process.token : ownerView.process.token),
        ),
    );
  if (expectedRecovered !== actualRecovered) rules.push(`${move}:serviceRecovered`);
  return rules.map((rule) => ({ trace: traceName, index, move, rule }));
}
async function applyMove(move, owner, foreign) {
  if (move === "foreignProcessStart") {
    const peer = startWorker("foreign", owner.root);
    const initialized = await peer.request("snapshot");
    if (initialized.error) throw new Error(initialized.error);
    return { foreign: peer, accepted: true };
  }
  if (move === "foreignProcessStop") {
    if (!foreign) return { foreign, accepted: false };
    await foreign.stop();
    return { foreign: undefined, accepted: true };
  }
  if (
    move === "activateForeign" ||
    move === "stopForeignOwner" ||
    move === "refusedForeignActivation"
  ) {
    if (!foreign) return { foreign, accepted: false };
    const response = await foreign.request(move);
    return { foreign, accepted: response.accepted !== false, foreignView: response.projection };
  }
  const response = await owner.request(move);
  return { foreign, accepted: response.accepted !== false, ownerView: response.projection };
}
async function replayTrace(trace) {
  const first = trace.states[0];
  const stale =
    first.reloadPending &&
    first.locks.some((lock) => lock.pid === 10) &&
    first.managers.some((manager) => manager.instance === "old" && manager.status === "Inactive");
  const dataRoot = join(out, "roots", trace.name.replace(/[^a-zA-Z0-9._-]/g, "_"));
  const owner = startWorker("owner", dataRoot);
  let foreign;
  const mismatches = [];
  let edges = 0;
  try {
    const initialized = await owner.request(stale ? "initStaleSelf" : "init");
    if (initialized.error) throw new Error(initialized.error);
    let ownerView = initialized.projection;
    let foreignView;
    mismatches.push(
      ...compareProjection(trace.name, 0, "init", first, owner, foreign, ownerView, foreignView),
    );
    for (let index = 1; index < trace.states.length; index++) {
      const state = trace.states[index];
      const move = state.last;
      edges++;
      const applied = await applyMove(move, owner, foreign);
      foreign = applied.foreign;
      if (applied.ownerView) ownerView = applied.ownerView;
      if (applied.foreignView) foreignView = applied.foreignView;
      const expectedAccepted = !move.startsWith("refused");
      if (applied.accepted !== expectedAccepted)
        mismatches.push({ trace: trace.name, index, move, rule: `${move}:action-refused` });
      if (foreign && !applied.foreignView) {
        const snapshot = await foreign.request("snapshot");
        foreignView = snapshot.projection;
      }
      const ownerSnapshot = await owner.request("snapshot");
      ownerView = ownerSnapshot.projection;
      if (foreign) {
        const foreignSnapshot = await foreign.request("snapshot");
        foreignView = foreignSnapshot.projection;
      }
      mismatches.push(
        ...compareProjection(
          trace.name,
          index,
          move,
          state,
          owner,
          foreign,
          ownerView,
          foreignView,
        ),
      );
    }
  } finally {
    if (foreign) await foreign.stop();
    await owner.stop();
  }
  return { trace: trace.name, edges, mismatches };
}

async function main() {
  let walks = generateTraces();
  if (scenarioFilter) {
    walks = walks.filter((trace) => trace.name.startsWith(`${scenarioFilter}_`));
    assert.ok(walks.length > 0, `No generated trace matches scenario ${scenarioFilter}`);
  }
  const results = [];
  for (const trace of walks) results.push(await replayTrace(trace));
  const mismatches = results.flatMap((result) => result.mismatches);
  for (const mismatch of mismatches)
    console.log(
      `MISMATCH ${mismatch.trace} edge=${mismatch.index} move=${mismatch.move} ${mismatch.rule}`,
    );
  const report = {
    candidate,
    seed,
    traces: results.length,
    randomWalks: results.filter((result) => result.trace.startsWith("trace")).length,
    staleSelfTraces: results.filter((result) => result.trace.startsWith("stale-self")).length,
    edges: results.reduce((sum, result) => sum + result.edges, 0),
    mismatches,
  };
  console.log(
    `replayed ${report.traces} traces, ${report.edges} edges, ${mismatches.length} mismatches`,
  );
  if (reportDir) {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(
      join(reportDir, "headless-owner-conformance.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
  process.exitCode = mismatches.length === 0 ? 0 : 1;
}

try {
  await main();
} finally {
  rmSync(out, { recursive: true, force: true });
}
