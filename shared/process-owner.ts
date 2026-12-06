import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";

export function processStartToken(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return `${pid}:${stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]}`;
  } catch {
    return undefined;
  }
}

export function processOwnerEnvironment() {
  let machineId = "";
  for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      machineId = readFileSync(path, "utf8").trim();
    } catch {}
    if (machineId) break;
  }
  let bootId = "";
  let pidNamespace = "";
  try {
    bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    pidNamespace = readlinkSync("/proc/self/ns/pid");
  } catch {}
  return {
    hostname: hostname(),
    machineId: machineId || (bootId ? `boot:${bootId}` : ""),
    bootId,
    pidNamespace,
  };
}

export function processOwnerIdentity() {
  const environment = processOwnerEnvironment();
  const processToken = processStartToken(process.pid);
  if (!processToken || !environment.machineId || !environment.bootId || !environment.pidNamespace)
    throw new Error("Process owner identity unavailable");
  return { ...environment, pid: process.pid, processToken };
}

/** Unknown hosts, namespaces and unreadable process evidence remain live. */
export function processOwnerIsLive(
  record: any,
  current = processOwnerEnvironment(),
  token = processStartToken,
): boolean {
  if (
    !record ||
    record.hostname !== current.hostname ||
    record.machineId !== current.machineId ||
    !record.machineId ||
    !record.bootId ||
    !record.pidNamespace ||
    !Number.isSafeInteger(record.pid) ||
    record.pid <= 0 ||
    typeof record.processToken !== "string"
  )
    return true;
  if (record.bootId !== current.bootId) return false;
  if (record.pidNamespace !== current.pidNamespace) return true;
  const observed = token(record.pid);
  if (observed) return observed === record.processToken;
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
