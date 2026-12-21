import { execFile, execFileSync } from "node:child_process";
import { readFileSync, readlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { hostname as getHostname } from "node:os";

const COMMAND_TIMEOUT_MS = 5_000;
const execFileAsync = promisify(execFile);
const LINUX_TOKEN = /^\d+$/;
const DARWIN_TOKEN = new RegExp(
  "^ps-lstart:(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat) " +
    "(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) " +
    "(?:[1-9]|[12][0-9]|3[01]) (?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9] [0-9]{4}$",
);

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0;
}

function commandOutput(command, args, options = {}) {
  const exec = options.execFileSync ?? execFileSync;
  return exec(command, args, {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 16 * 1024,
    env: { ...process.env, ...(options.env ?? {}), LC_ALL: "C", TZ: "UTC" },
  });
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

function parseDarwinStartToken(pid, output) {
  const line = output.endsWith("\n") ? output.slice(0, -1) : output;
  const token = line.trim().replace(/\s+/g, " ");
  const match = token.match(
    new RegExp(
      "^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) " +
        "([1-9]|[12][0-9]|3[01]) ((?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]) ([0-9]{4})$",
    ),
  );
  if (/[\r\n]/.test(line) || !match)
    throw new Error(`Cannot read a valid process start time for PID ${pid}`);
  const month = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ].indexOf(match[2]);
  const day = Number(match[3]);
  const [hour, minute, second] = match[4].split(":").map(Number);
  const year = Number(match[5]);
  const date = new Date(Date.UTC(year, month, day, hour, minute, second));
  if (
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()] !== match[1]
  )
    throw new Error(`Cannot read a valid process start time for PID ${pid}`);
  return { startToken: `ps-lstart:${token}` };
}

function darwinStartToken(pid, options) {
  const output = String(commandOutput("ps", ["-o", "lstart=", "-p", String(pid)], options));
  return parseDarwinStartToken(pid, output);
}

function commandOptions(options) {
  return {
    encoding: "utf8",
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 16 * 1024,
    env: { ...process.env, ...(options.env ?? {}), LC_ALL: "C", TZ: "UTC" },
  };
}

/** Async equivalent for callers whose process readers are asynchronous. */
export async function readProcessIdentityAsync(pid, options = {}) {
  if (!validPid(pid)) throw new Error("Invalid process ID");
  const platform = options.platform ?? process.platform;
  if (platform === "linux") {
    const read = options.readFile ?? readFile;
    return parseLinuxStat(pid, String(await read(`/proc/${pid}/stat`, "utf8")));
  }
  if (platform === "darwin") {
    const exec = options.execFileAsync ?? execFileAsync;
    const result = await exec("ps", ["-o", "lstart=", "-p", String(pid)], commandOptions(options));
    return parseDarwinStartToken(pid, String(result.stdout));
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
  if (platform === "darwin") return darwinStartToken(pid, options);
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

function darwinEnvironment(options) {
  try {
    const output = String(
      commandOutput("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], options),
    );
    const machineId = output.match(/"IOPlatformUUID"\s*=\s*"([A-Fa-f0-9-]+)"/)?.[1] ?? "";
    const boot = String(commandOutput("sysctl", ["-n", "kern.boottime"], options));
    const match = boot.match(/\bsec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)\b/);
    if (!machineId || !match) throw new Error("Cannot verify macOS machine and boot identity");
    return {
      hostname: (options.hostname ?? getHostname)(),
      machineId,
      bootId: `darwin-boot:${match[1]}:${match[2]}`,
      pidNamespace: "darwin-host",
    };
  } catch {
    return {
      hostname: (options.hostname ?? getHostname)(),
      machineId: "",
      bootId: "",
      pidNamespace: "",
    };
  }
}

/** True only when both persisted values use a recognized, comparable token family. */
export function sameProcessStartTokenFamily(left, right) {
  return (
    (LINUX_TOKEN.test(left) && LINUX_TOKEN.test(right)) ||
    (DARWIN_TOKEN.test(left) && DARWIN_TOKEN.test(right))
  );
}

/** Host and boot identity used to qualify owner locks. Missing evidence stays empty. */
export function processIdentityEnvironment(options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform === "linux") return linuxEnvironment(options);
  if (platform === "darwin") return darwinEnvironment(options);
  return {
    hostname: (options.hostname ?? getHostname)(),
    machineId: "",
    bootId: "",
    pidNamespace: "",
  };
}
