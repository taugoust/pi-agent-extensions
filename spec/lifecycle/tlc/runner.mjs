import { execFile, spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Each step is bounded by the work it does, not by the wall clock, so builder load cannot decide
// the result. The kernel stops any process of a step that uses more than its CPU budget. A step
// whose processes together use less than stallCpuSeconds of CPU for stallSeconds is blocked and
// is killed. The checker only judges stalls while it samples on time itself.

// SIGXCPU at the budget, SIGKILL one second later. The shell records its children's CPU time.
const budgeted =
  'ulimit -c 0 && ulimit -S -t "$1" && ulimit -H -t "$(($1 + 1))" || exit 125; cpu=$2; shift 2; ' +
  '"$@"; status=$?; times >"$cpu"; exit "$status"';

function seconds(text) {
  const [days, clock] = text.includes("-") ? text.split("-") : ["0", text];
  return clock.split(":").reduce((sum, part) => sum * 60 + Number(part), Number(days) * 86400);
}

function processes() {
  return new Promise((resolveList, reject) => {
    execFile("ps", ["-A", "-o", "pid=,ppid=,pgid=,time="], (error, stdout) => {
      if (error) return reject(new Error(`Cannot sample step CPU time with ps. ${error.message}`));
      resolveList(
        stdout
          .trim()
          .split("\n")
          .map((line) => line.trim().split(/\s+/))
          .map(([pid, ppid, pgid, time]) => ({
            pid: Number(pid),
            ppid: Number(ppid),
            pgid: Number(pgid),
            cpu: seconds(time),
          })),
      );
    });
  });
}

function members(list, leader) {
  const found = new Set(
    list.filter((p) => p.pgid === leader || p.pid === leader).map((p) => p.pid),
  );
  for (let size = 0; size !== found.size; ) {
    size = found.size;
    for (const p of list) if (found.has(p.ppid)) found.add(p.pid);
  }
  return list.filter((p) => found.has(p.pid));
}

export function createRunner({
  out,
  steps = {},
  stallSeconds = 120,
  stallCpuSeconds = 2,
  sampleSeconds = 10,
}) {
  const active = new Set();
  let timer;
  let sampling = false;
  let sampledAt = 0;

  function kill(step) {
    try {
      process.kill(-step.pid, "SIGKILL");
    } catch {
      /* Already exited. */
    }
  }

  async function sample() {
    if (sampling) return;
    sampling = true;
    try {
      const list = await processes();
      const now = Date.now();
      // A blocked checker event loop cannot tell a stalled step from a late sample.
      const late = now - sampledAt > 2 * sampleSeconds * 1000;
      sampledAt = now;
      for (const step of active) {
        if (step.exited) continue;
        for (const p of members(list, step.pid))
          step.seen.set(p.pid, Math.max(step.seen.get(p.pid) ?? 0, p.cpu));
        const cpu = [...step.seen.values()].reduce((sum, value) => sum + value, 0);
        if (late || cpu - step.markCpu >= stallCpuSeconds) {
          step.markCpu = cpu;
          step.markAt = now;
        } else if (now - step.markAt >= stallSeconds * 1000) {
          step.stalled = true;
          kill(step);
        }
      }
    } catch (error) {
      for (const step of active) {
        step.error = error;
        kill(step);
      }
    } finally {
      sampling = false;
    }
  }

  return function run(command, args, label, cpuSeconds, extraEnv = {}) {
    return new Promise((resolveRun, reject) => {
      const logPath = join(out, `${label}.log`);
      const cpuPath = join(out, `${label}.cpu`);
      // Quint exits immediately after stdout.write. A pipe can truncate its TLA+ output.
      const fd = openSync(logPath, "w");
      const started = Date.now();
      const child = spawn(
        "sh",
        ["-c", budgeted, "sh", String(cpuSeconds), cpuPath, command, ...args],
        {
          cwd: out,
          detached: true,
          stdio: ["ignore", fd, fd],
          env: { ...process.env, ...extraEnv },
        },
      );
      closeSync(fd);
      const step = { pid: child.pid, seen: new Map(), markCpu: 0, markAt: started };
      active.add(step);
      if (!timer) {
        sampledAt = Date.now();
        timer = setInterval(sample, sampleSeconds * 1000);
      }
      const finish = () => {
        active.delete(step);
        if (!active.size) {
          clearInterval(timer);
          timer = undefined;
        }
      };
      child.on("exit", () => {
        step.exited = true;
      });
      child.on("error", (error) => {
        finish();
        reject(error);
      });
      child.on("close", (status, signal) => {
        finish();
        const output = readFileSync(logPath, "utf8");
        let cpuMilliseconds;
        try {
          const times = [...readFileSync(cpuPath, "utf8").matchAll(/(\d+)m([\d.]+)s/g)];
          cpuMilliseconds = Math.round(
            times.slice(-2).reduce((sum, [, m, s]) => sum + Number(m) * 60 + Number(s), 0) * 1000,
          );
        } catch {
          /* Killed before the shell recorded its children's CPU time. */
        }
        steps[label] = { wallMilliseconds: Date.now() - started, cpuMilliseconds, cpuSeconds };
        if (step.error) reject(step.error);
        else if (step.stalled)
          reject(
            new Error(
              `${label} used under ${stallCpuSeconds} s of CPU in ${stallSeconds} s and was ` +
                `stopped as hung. Its log follows.\n${output}`,
            ),
          );
        else if (signal) reject(new Error(`${label} ended with ${signal}`));
        // The shell reports a child stopped by SIGXCPU as 152. Other failures keep their status.
        else if (status === 152)
          reject(
            new Error(
              `${label} exceeded its ${cpuSeconds} s CPU budget. Its log follows.\n${output}`,
            ),
          );
        else resolveRun({ status, output });
      });
    });
  };
}
