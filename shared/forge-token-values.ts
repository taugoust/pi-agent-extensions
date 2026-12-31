import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerKnownSecretValues } from "./redact-command.ts";

let registered = false;

export function registerForgeTokenRedactions(env = process.env, home = homedir()): void {
  if (registered) return;
  registered = true;
  const envTokens = [
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "GH_ENTERPRISE_TOKEN",
    "GITLAB_TOKEN",
    "GLAB_TOKEN",
  ].map((key) => env[key] ?? "");
  registerKnownSecretValues(envTokens);
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const files = [
    join(env.GH_CONFIG_DIR || join(config, "gh"), "hosts.yml"),
    join(env.GLAB_CONFIG_DIR || join(config, "glab-cli"), "config.yml"),
  ];
  for (const file of files) {
    let yaml: string;
    try {
      yaml = readFileSync(file, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      console.warn(`Secret masking could not read ${file} (${code}).`);
      continue;
    }
    const { tokens, users } = parseForgeCredentials(yaml);
    registerKnownSecretValues([...tokens, ...envTokens], users);
  }
}

function plainValue(raw: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(raw);
  return quoted ? quoted[2]! : raw.replace(/\s+#.*$/, "").trim();
}

export function parseForgeCredentials(yaml: string): { tokens: string[]; users: string[] } {
  const tokens = new Set<string>();
  const users = new Set<string>();
  const parents: Array<{ indent: number; key: string }> = [];
  for (const line of yaml.split(/\r?\n/)) {
    const match = /^(\s*)(?:-\s+)?("[^"]*"|'[^']*'|[A-Za-z0-9_.-]+)\s*:(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const indent = match[1]!.length;
    const key = plainValue(match[2]!);
    const value = plainValue(match[3] ?? "");
    while (parents.length > 0 && parents.at(-1)!.indent >= indent) parents.pop();
    const parent = parents.at(-1)?.key;
    if (value === "") {
      if (parent === "users") users.add(key);
      parents.push({ indent, key });
    } else {
      if (key === "user" || key === "username") users.add(value);
      if (key === "oauth_token" || key === "token") tokens.add(value);
    }
  }
  return { tokens: [...tokens], users: [...users] };
}
