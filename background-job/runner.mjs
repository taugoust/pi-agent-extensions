#!/usr/bin/env node
import {
  fstatSync,
  linkSync,
  openSync,
  closeSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { isatty } from "node:tty";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { step } from "./execution-machine.mjs";

const [, , jobDir, shell, maximumRaw = "1048576"] = process.argv;
const maximum = Number(maximumRaw);
if (
  !jobDir ||
  !shell ||
  !Number.isSafeInteger(maximum) ||
  maximum < 65536 ||
  maximum > 16 * 1024 * 1024
) {
  process.stderr.write("invalid background-job runner arguments\n");
  process.exit(125);
}

const commandPath = join(jobDir, "command");
const environmentPath = join(jobDir, "environment");
const outputPath = join(jobDir, "output.log");
// Where output.log's bounded tail sits in the job's whole output, so watchers
// can follow the job across log rewrites without replaying or skipping lines.
const outputPositionPath = join(jobDir, "output-position.json");
const stdoutPath = join(jobDir, "stdout.log");
const stderrPath = join(jobDir, "stderr.log");
const processPath = join(jobDir, "process.json");
const resultPath = join(jobDir, "result.json");
const cancelPath = join(jobDir, "cancel-requested");
const launchReadyPath = join(jobDir, "launch-ready");
const runnerReadyPath = join(jobDir, "runner-ready");
const metadataPath = join(jobDir, "metadata.json");
const supervisedOutcomePath = join(jobDir, "supervised-outcome.json");
// Whether the job can use the pane as its controlling terminal, and why not.
const terminalPath = join(jobDir, "terminal.json");
// Supervised jobs run this client instead of the shell. It asks AgentSH to run
// the command and relays its output, so the job's own process is the client.
const supervisedClientPath = fileURLToPath(new URL("./supervised-client.mjs", import.meta.url));

function supervisedOutcome() {
  try {
    const outcome = JSON.parse(readFileSync(supervisedOutcomePath, "utf8"));
    return typeof outcome?.reason === "string" && outcome.reason
      ? { reason: outcome.reason.slice(0, 1024) }
      : {};
  } catch {
    return {};
  }
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function waitForLaunchReady() {
  const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
  const deadline = Date.now() + 120_000;
  for (;;) {
    const probe = execution.launchProbe ?? "ready";
    const facts =
      probe === "controller"
        ? { ...controllerIdentity(metadata.ownerPid), expectedToken: metadata.ownerToken }
        : {
            present:
              probe === "deadline"
                ? Date.now() >= deadline
                : markerPresent(
                    { ready: launchReadyPath, cancel: cancelPath, result: resultPath }[probe],
                  ),
          };
    const transition = step(execution, { type: "launch-probe", probe, ...facts });
    if (transition.rejected) throw new Error(transition.rejected);
    execution = transition.state;
    if (transition.effect === "launch-ready") return;
    if (transition.effect === "launch-error") throw new Error(execution.launchError);
    if (transition.effect === "wait-launch") await sleep(25);
  }
}

function markerPresent(path) {
  try {
    readFileSync(path);
    return true;
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return false;
  }
}

function controllerIdentity(pid) {
  if (process.platform === "linux") {
    try {
      const text = readFileSync(`/proc/${pid}/stat`, "utf8"),
        close = text.lastIndexOf(")");
      const fields = text
        .slice(close + 2)
        .trim()
        .split(/\s+/);
      return { actualToken: fields[19] ? `linux-proc:${fields[19]}` : undefined };
    } catch {
      return { unreadable: true };
    }
  }
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  return {
    actualToken: result.stdout?.trim()
      ? `ps-lstart:${result.stdout.trim().replace(/\s+/g, " ")}`
      : undefined,
  };
}

function parseEnvironment(bytes) {
  const env = {};
  for (const entry of bytes.toString("utf8").split("\0")) {
    if (!entry) continue;
    const separator = entry.indexOf("=");
    if (separator <= 0) throw new Error("malformed environment entry");
    const name = entry.slice(0, separator);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error("invalid environment name");
    env[name] = entry.slice(separator + 1);
  }
  return env;
}

let tail = Buffer.alloc(0);
let outputBytes = 0;
let stdoutTail = Buffer.alloc(0),
  stderrTail = Buffer.alloc(0);
let dirty = false;
let flushTimer;
let sequence = 0;
let loggerFailed = false;
// When output arrives, to tell the parent if it only showed up at exit (as with | tail).
let commandStartedAt;
let recentOutput = [];

function recordOutputTime(length) {
  const now = Date.now();
  recentOutput.push([now, length]);
  while (recentOutput.length && recentOutput[0][0] < now - 1000) recentOutput.shift();
}

function outputTiming() {
  const finishedAt = Date.now();
  const finalSecondBytes = recentOutput
    .filter(([time]) => time >= finishedAt - 1000)
    .reduce((sum, [, length]) => sum + length, 0);
  return {
    bytes: outputBytes,
    finalSecondBytes,
    durationMs: finishedAt - (commandStartedAt ?? finishedAt),
  };
}

function flush() {
  if (!dirty) return;
  dirty = false;
  const id = `${process.pid}-${++sequence}`;
  let outputInode;
  for (const [path, data] of [
    [outputPath, tail],
    [stdoutPath, stdoutTail],
    [stderrPath, stderrTail],
  ]) {
    const temporary = `${path}.tmp-${id}`;
    const fd = openSync(temporary, "w", 0o600);
    try {
      writeSync(fd, data);
      if (path === outputPath) outputInode = fstatSync(fd).ino;
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  }
  // Published after the log it describes; readers match it by inode and size.
  const position = {
    schemaVersion: 1,
    inode: outputInode,
    start: outputBytes - tail.length,
    size: tail.length,
  };
  const temporary = `${outputPositionPath}.tmp-${id}`;
  writeFileSync(temporary, `${JSON.stringify(position)}\n`, { mode: 0o600 });
  renameSync(temporary, outputPositionPath);
}

function tryFlush() {
  try {
    flush();
  } catch (error) {
    loggerFailed = true;
    process.stderr.write(
      `background-job log flush failed: ` +
        `${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = undefined;
    tryFlush();
  }, 250);
  flushTimer.unref();
}

function capture(chunk, descriptor) {
  const data = Buffer.from(chunk);
  try {
    writeSync(descriptor, data);
  } catch {}
  outputBytes += data.length;
  recordOutputTime(data.length);
  tail = tail.length === 0 ? data : Buffer.concat([tail, data]);
  if (tail.length > maximum) tail = tail.subarray(tail.length - maximum);
  let stream = descriptor === 1 ? stdoutTail : stderrTail;
  stream = stream.length === 0 ? data : Buffer.concat([stream, data]);
  if (stream.length > maximum) stream = stream.subarray(stream.length - maximum);
  if (descriptor === 1) stdoutTail = stream;
  else stderrTail = stream;
  dirty = true;
  scheduleFlush();
}

function processStartToken(pid) {
  if (process.platform === "linux") {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = text.lastIndexOf(")");
    const fields =
      close < 0
        ? []
        : text
            .slice(close + 2)
            .trim()
            .split(/\s+/);
    if (!fields[19] || !/^[0-9]+$/.test(fields[19]))
      throw new Error("cannot read command process identity");
    return `linux-proc:${fields[19]}`;
  }
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" });
  const token = result.stdout?.trim().replace(/\s+/g, " ");
  if (!token) throw new Error("cannot read command process identity");
  return `ps-lstart:${token}`;
}

/** The controlling terminal of this process, 0 when it has none (/proc stat tty_nr). */
function controllingTerminal() {
  const text = readFileSync("/proc/self/stat", "utf8");
  const fields = text
    .slice(text.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  return Number(fields[4]);
}

/**
 * The job takes the pane as its controlling terminal when the runner has none: the
 * release-terminal helper gave it up before exec'ing this runner. Records the answer.
 */
function terminalHandoff() {
  let state;
  if (!isatty(0)) state = { controlling: false, reason: "standard input is not a terminal" };
  else if (process.platform !== "linux" || controllingTerminal() !== 0)
    state = {
      controlling: false,
      reason: "the runner kept the pane terminal because the python3 helper was unavailable",
    };
  else state = { controlling: true };
  const temporary = `${terminalPath}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, ...state })}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  renameSync(temporary, terminalPath);
  return state.controlling;
}

function publishProcess(pid) {
  const temporary = `${processPath}.tmp-${process.pid}`;
  writeFileSync(
    temporary,
    `${JSON.stringify({
      schemaVersion: 1,
      pid,
      startToken: processStartToken(pid),
      startedAt: new Date().toISOString(),
    })}\n`,
    { mode: 0o600, flag: "wx" },
  );
  renameSync(temporary, processPath);
}

function cancelRequested() {
  try {
    readFileSync(cancelPath);
    return true;
  } catch {
    return false;
  }
}

function publishResult(result) {
  const temporary = `${resultPath}.candidate-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(result)}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temporary, resultPath);
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

let execution = step({ status: "empty" }, { type: "reserve" }).state;
let child;
let childClosed;
let requestedSignal;
// The supervised client exits by itself 10 seconds after an unconfirmed cancel.
const SUPERVISED_KILL_GRACE_MS = 12_000;
let supervisedKillTimer;
try {
  const runnerIdentity = {
    schemaVersion: 1,
    pid: process.pid,
    startToken: processStartToken(process.pid),
    startedAt: new Date().toISOString(),
  };
  const readyTemporary = `${runnerReadyPath}.tmp-${process.pid}`;
  writeFileSync(readyTemporary, `${JSON.stringify(runnerIdentity)}\n`, { mode: 0o600, flag: "wx" });
  // Logs exist from launch, so a job can be watched before it writes anything.
  dirty = true;
  tryFlush();
  renameSync(readyTemporary, runnerReadyPath);
  await waitForLaunchReady();
  const guarded = step(execution, { type: "prelaunch-cancel", present: markerPresent(cancelPath) });
  if (guarded.rejected) throw new Error(guarded.rejected);
  execution = guarded.state;
  if (guarded.effect === "launch-error") throw new Error(execution.launchError);
  const environment = parseEnvironment(readFileSync(environmentPath));
  // The actual tmux-created runner pane wins over the controller snapshot.
  if (process.env.TMUX) environment.TMUX = process.env.TMUX;
  if (process.env.TMUX_PANE) environment.TMUX_PANE = process.env.TMUX_PANE;
  const command = readFileSync(commandPath, "utf8");
  const supervised = JSON.parse(readFileSync(metadataPath, "utf8")).supervised !== undefined;
  rmSync(environmentPath, { force: true });
  rmSync(commandPath, { force: true });
  // Hold the command behind stdin until its process identity is durably saved.
  // The gate avoids SIGCONT-before-SIGSTOP scheduling races entirely.
  const gateToken = randomBytes(24).toString("hex");
  const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;
  const quotedToken = `'${gateToken}'`;
  const target = supervised
    ? `exec ${quote(process.execPath)} ${quote(supervisedClientPath)} ${quote(jobDir)}`
    : `exec ${quote(shell)} -c ${quote(command)} background-job`;
  // The job is a session leader without a terminal, so opening the pane's tty
  // makes it the controlling terminal and puts the job in its foreground.
  const takeTerminal =
    !supervised && terminalHandoff() ? "[ -t 0 ] && true 9<>/proc/self/fd/0 2>/dev/null; " : "";
  execution = step(execution, { type: "spawn" }).state;
  child = spawn(
    shell,
    [
      "-c",
      `IFS= read -r gate <&3 || exit 125; exec 3<&-; [ \"$gate\" = ${quotedToken} ] || exit 125; ` +
        takeTerminal +
        target,
    ],
    {
      cwd: process.cwd(),
      env: environment,
      detached: true,
      stdio: ["inherit", "pipe", "pipe", "pipe"],
    },
  );
  if (!child.pid) throw new Error("command process has no PID");
  commandStartedAt = Date.now();
  childClosed = new Promise((resolve) => child.once("close", resolve));
  child.on("error", (error) =>
    capture(Buffer.from(`background-job spawn failed: ${error.message}\\n`), 2),
  );
  child.stdout.on("data", (chunk) => capture(chunk, 1));
  child.stderr.on("data", (chunk) => capture(chunk, 2));
  publishProcess(child.pid);
  execution = step(execution, { type: "release-gate", cancelled: false }).state;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      requestedSignal = signal;
      try {
        process.kill(-child.pid, signal);
      } catch {}
    });
  }
  process.on("SIGUSR2", () => {
    requestedSignal = "SIGKILL";
    if (supervised && !supervisedKillTimer) {
      // The supervised client cancels the request, and AgentSH kills the command's group.
      // Killing the client only drops its connection, so it gets time to confirm first.
      try {
        process.kill(-child.pid, "SIGUSR2");
      } catch {}
      supervisedKillTimer = setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, SUPERVISED_KILL_GRACE_MS);
      supervisedKillTimer.unref();
      return;
    }
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
  });
  // A cancel counts only if it was requested before the command exited (#395). The runner
  // learns of the exit here, while its output may still be draining before close.
  child.once("exit", () => {
    execution = step(execution, { type: "command-exit", cancelled: cancelRequested() }).state;
  });
  child.on("close", (code, signal) => {
    if (flushTimer) clearTimeout(flushTimer);
    try {
      flush();
    } catch {
      loggerFailed = true;
    }
    // A command that never spawned has no exit event.
    const decision = step(execution, {
      type: "command-close",
      code,
      signal,
      loggerFailed,
      cancelled: execution.cancelledBeforeExit ?? cancelRequested(),
    });
    execution = decision.state;
    const { status, exitCode: effectiveCode } = execution.candidate;
    publishResult({
      schemaVersion: 1,
      status,
      exitCode: effectiveCode,
      ...(signal || requestedSignal ? { signal: signal || requestedSignal } : {}),
      finishedAt: new Date().toISOString(),
      output: outputTiming(),
      ...supervisedOutcome(),
      ...(loggerFailed ? { reason: "bounded output logger failed" } : {}),
    });
    process.exit(status === "completed" ? 0 : (effectiveCode ?? 128));
  });
  await new Promise((resolve, reject) => {
    child.stdio[3].once("error", reject);
    child.stdio[3].end(`${gateToken}\n`, resolve);
  });
} catch (error) {
  if (child?.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {}
    try {
      child.kill("SIGKILL");
    } catch {}
    if (childClosed) await childClosed;
  }
  rmSync(environmentPath, { force: true });
  rmSync(commandPath, { force: true });
  rmSync(join(jobDir, "supervised-request.json"), { force: true });
  capture(
    Buffer.from(
      `background-job runner failed: ${error instanceof Error ? error.message : String(error)}\n`,
    ),
    2,
  );
  try {
    flush();
  } catch {}
  const cancelled = (() => {
    try {
      readFileSync(cancelPath);
      return true;
    } catch {
      return false;
    }
  })();
  const decision = step(execution, {
    type: "launch-failed",
    cancelled,
    reason: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512),
  });
  publishResult({
    schemaVersion: 1,
    ...decision.state.candidate,
    ...(cancelled ? { signal: "SIGTERM" } : {}),
    finishedAt: new Date().toISOString(),
    reason: error instanceof Error ? error.message.slice(0, 512) : String(error).slice(0, 512),
  });
  process.exit(125);
}
