/**
 * Read the user's gh and glab tokens inside the Pi process, so that redaction can mask their exact
 * values and encoded forms. Nothing is printed, persisted or returned to a model. A missing or
 * unreadable config is skipped quietly.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registerKnownSecretValues } from "./redact-command.ts";

type Env = Readonly<Record<string, string | undefined>>;

export interface ForgeCredentials {
  tokens: string[];
  users: string[];
}

/** The gh and glab config files, resolved as their CLIs resolve them. */
export function forgeConfigFiles(env: Env = process.env, home: string = homedir()): string[] {
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, ".config");
  return [
    join(env.GH_CONFIG_DIR || join(xdgConfig, "gh"), "hosts.yml"),
    join(env.GLAB_CONFIG_DIR || join(xdgConfig, "glab-cli"), "config.yml"),
  ];
}

function plainValue(raw: string): string {
  const quoted = /^(["'])(.*)\1$/.exec(raw);
  return quoted ? quoted[2]! : raw.replace(/\s+#.*$/, "").trim();
}

/**
 * Minimal YAML reader for `user`, `username`, `token` and `oauth_token` values. Mapping keys
 * under a `users:` key are read as user names, as gh writes them for several accounts.
 */
export function parseForgeCredentials(yaml: string): ForgeCredentials {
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
      continue;
    }
    if (key === "user" || key === "username") users.add(value);
    if (key === "oauth_token" || key === "token") tokens.add(value);
  }
  return { tokens: [...tokens], users: [...users] };
}

/** Read every configured gh and glab token. Returns nothing when a config is absent. */
export function loadForgeCredentials(env: Env = process.env, home?: string): ForgeCredentials {
  const credentials: ForgeCredentials = { tokens: [], users: [] };
  for (const file of forgeConfigFiles(env, home)) {
    try {
      const parsed = parseForgeCredentials(readFileSync(file, "utf8"));
      credentials.tokens.push(...parsed.tokens);
      credentials.users.push(...parsed.users);
    } catch {
      // A missing or unreadable config means no known values from that CLI.
    }
  }
  return credentials;
}

/** Register the user's forge token values for redaction. Call once at extension start. */
export function registerForgeTokenRedactions(env: Env = process.env, home?: string): void {
  try {
    const { tokens, users } = loadForgeCredentials(env, home);
    registerKnownSecretValues(tokens, users);
  } catch {
    // Redaction still works with its rules when the configs cannot be read.
  }
}
