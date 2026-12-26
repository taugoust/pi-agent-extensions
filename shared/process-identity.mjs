import { readFileSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname as getHostname } from "node:os";

const LINUX_TOKEN = /^\d+$/;
function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function parseLinuxStat(pid, stat) {
  const close = stat.lastIndexOf(")");
  if (close < 0 || !stat.startsWith(`${pid} (`))
    throw new Error(`Cannot parse process identity for PID ${pid}`);
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const token = fields[19];
  if (!/^[A-Za-z]$/.test(fields[0] ?? ""))
    throw new Error(`Cannot read process state for PID ${pid}`);
  if (!/^\d+$/.test(token ?? "")) throw new Error(`Cannot read process start time for PID ${pid}`);
  return { startToken: `linux-proc:${token}`, state: fields[0] };
}

function linuxStartToken(pid, options) {
  const read = options.readFileSync ?? readFileSync;
  return parseLinuxStat(pid, String(read(`/proc/${pid}/stat`, "utf8")));
}

/** Async equivalent for callers whose process readers are asynchronous. */
export async function readProcessIdentityAsync(pid, options = {}) {
  if (!validPid(pid)) throw new Error("Invalid process ID");
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    const read = options.readFile ?? readFile;
    return parseLinuxStat(pid, String(await read(`/proc/${pid}/stat`, "utf8")));
  }
  throw new Error(`Process identity is unsupported on ${platform}`);
}

export async function processStartTokenAsync(pid, options = {}) {
  return (await readProcessIdentityAsync(pid, options)).startToken;
}

/** Linux process-group ID used to prove an exact pane process is its group leader. */
export async function processGroupIdAsync(pid, options = {}) {
  if (!validPid(pid)) throw new Error("Invalid process ID");
  if ((options.platform ?? process.platform) !== "linux")
    throw new Error("Process group identity is unsupported on this platform");
  const read = options.readFile ?? readFile;
  const stat = String(await read(`/proc/${pid}/stat`, "utf8"));
  const close = stat.lastIndexOf(")");
  if (close < 0 || !stat.startsWith(`${pid} (`))
    throw new Error(`Cannot parse process identity for PID ${pid}`);
  const fields = stat
    .slice(close + 2)
    .trim()
    .split(/\s+/);
  const group = fields[2];
  if (!/^\d+$/.test(group ?? "")) throw new Error(`Cannot read process group for PID ${pid}`);
  return Number(group);
}

/** Process birth identity and, where available, its kernel state. */
export function readProcessIdentity(pid, options = {}) {
  if (!validPid(pid)) throw new Error("Invalid process ID");
  const platform = options.platform ?? process.platform;
  if (platform === "linux") return linuxStartToken(pid, options);
  throw new Error(`Process identity is unsupported on ${platform}`);
}

/** Stable process birth token. Callers adapt it to their persisted legacy format. */
export function processStartToken(pid, options = {}) {
  return readProcessIdentity(pid, options).startToken;
}

function linuxEnvironment(options) {
  const read = options.readFileSync ?? readFileSync;
  const readlink = options.readlinkSync ?? readlinkSync;
  let machineId = "";
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      machineId = String(read(path, "utf8")).trim();
    } catch {}
    if (machineId) break;
  }
  let bootId = "";
  let pidNamespace = "";
  try {
    bootId = String(read("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    pidNamespace = String(readlink("/proc/self/ns/pid"));
  } catch {}
  return {
    hostname: (options.hostname ?? getHostname)(),
    machineId: machineId || (bootId ? `boot:${bootId}` : ""),
    bootId,
    pidNamespace,
  };
}

/** True only when both persisted values use a recognized, comparable token family. */
export function sameProcessStartTokenFamily(left, right) {
  return LINUX_TOKEN.test(left) && LINUX_TOKEN.test(right);
}

/** Host and boot identity used to qualify owner locks. Missing evidence stays empty. */
export function processIdentityEnvironment(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") return linuxEnvironment(options);
  return {
    hostname: (options.hostname ?? getHostname)(),
    machineId: "",
    bootId: "",
    pidNamespace: "",
  };
}
