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
