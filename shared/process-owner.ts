import { readFileSync, readlinkSync } from "node:fs";
import { hostname } from "node:os";
import { step, type EvidenceState, type ProcessLiveness } from "./process-owner-evidence.ts";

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
  return processOwnerLiveness(record, current, token) !== "dead";
}

export function processOwnerLiveness(
  record: any,
  current = processOwnerEnvironment(),
  token = processStartToken,
): ProcessLiveness {
  let state: EvidenceState = { phase: "unobserved" };
  const initial = step(state, { type: "identity", record, current });
  state = initial.state;
  for (;;) {
    switch (state.phase) {
      case "token":
        state = step(state, { type: "token", observed: token(state.pid) }).state;
        break;
      case "probe": {
        let result: ProcessLiveness = "alive";
        try {
          process.kill(state.pid, 0);
        } catch (error) {
          result = (error as NodeJS.ErrnoException).code === "ESRCH" ? "dead" : "unknown";
        }
        state = step(state, { type: "probe", result }).state;
        break;
      }
      case "done":
        return state.liveness;
      default:
        throw new Error("Invalid process evidence state");
    }
  }
}
