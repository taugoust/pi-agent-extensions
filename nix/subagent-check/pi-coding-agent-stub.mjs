import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
export function getAgentDir() {
  if (process.env.PI_CODING_AGENT_DIR) return process.env.PI_CODING_AGENT_DIR;
  if (!process.env.PI_SUBAGENT_TEST_AGENT_DIR)
    throw new Error("Tests must pass an isolated agent directory");
  return process.env.PI_SUBAGENT_TEST_AGENT_DIR;
}
export function parseSessionEntries(content) {
  return content
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line));
}
export class SessionManager {
  static inMemory(cwd, _options, entries) {
    const header = entries.find((entry) => entry.type === "session");
    return {
      getSessionId: () => header?.id ?? "",
      getCwd: () => resolve(cwd ?? header?.cwd ?? process.cwd()),
      getSessionFile: () => undefined,
      getBranch: () => entries.filter((entry) => entry.type !== "session"),
    };
  }
  static open(path, sessionDir, cwdOverride) {
    const sessionFile = resolve(path);
    let content = readFileSync(sessionFile, "utf8");
    if (!content) {
      const cwd = resolve(cwdOverride ?? process.cwd());
      const header = {
        type: "session",
        version: 3,
        id: randomUUID(),
        timestamp: new Date().toISOString(),
        cwd,
      };
      writeFileSync(sessionFile, `${JSON.stringify(header)}\n`);
      content = readFileSync(sessionFile, "utf8");
    }
    const header = JSON.parse(content.split("\n", 1)[0]);
    return {
      getSessionId: () => header.id,
      getSessionFile: () => sessionFile,
      getCwd: () => resolve(cwdOverride ?? header.cwd),
      getSessionDir: () => resolve(sessionDir ?? process.cwd()),
      getBranch: () => [],
    };
  }
}
export async function compact() {
  throw new Error("Native compaction is not available in the test double");
}
export class ProjectTrustStore {
  constructor(agentDir) {
    this.path = join(agentDir, "trust.json");
  }
  get(cwd) {
    let current = resolve(cwd);
    let entries = {};
    try {
      entries = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    while (true) {
      if (Object.hasOwn(entries, current)) return entries[current];
      const parent = dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
  set(cwd, decision) {
    let entries = {};
    try {
      entries = JSON.parse(readFileSync(this.path, "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    entries[resolve(cwd)] = decision;
    writeFileSync(this.path, JSON.stringify(entries, null, 2), { mode: 0o600 });
  }
}
export class SettingsManager {
  static create(_cwd, agentDir) {
    let settings = {};
    try {
      settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    const configured = settings.defaultProjectTrust;
    const policy = configured === "always" || configured === "never" ? configured : "ask";
    return { getDefaultProjectTrust: () => policy };
  }
}
