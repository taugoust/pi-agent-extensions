import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

const MAX_BYTES = 8192;

/** Fixture data only. Do not put live worker control capabilities in build logs. */
export function redactFixtureSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactFixtureSecrets);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      /token|capability/i.test(key) ? "[redacted]" : redactFixtureSecrets(item),
    ]),
  );
}

export async function fixtureFileTail(path: string): Promise<string> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const length = Math.min(size, MAX_BYTES);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, size - length);
    return buffer.subarray(0, bytesRead).toString("utf8").split("\n").slice(-50).join("\n");
  } finally {
    await file.close();
  }
}

async function fixtureJson(path: string): Promise<any> {
  const file = await open(path, "r");
  try {
    if ((await file.stat()).size > 1024 * 1024) throw new Error("Fixture JSON exceeds one MiB");
    return JSON.parse(await file.readFile("utf8"));
  } finally {
    await file.close();
  }
}

async function newest(directory: string, limit: number): Promise<string[]> {
  const names = await readdir(directory).catch(() => []);
  const entries = await Promise.all(
    names.map(async (name) => {
      const path = join(directory, name);
      const metadata = await stat(path).catch(() => undefined);
      return { path, time: metadata?.mtimeMs ?? 0 };
    }),
  );
  return entries
    .sort((a, b) => b.time - a.time)
    .slice(0, limit)
    .map((entry) => entry.path);
}

/** Bounded evidence survives Nix removing a failed sandbox. No manifest tokens. */
export async function rootFixtureDiagnostics(root: string): Promise<string> {
  const sections: string[] = [];
  const section = async (label: string, read: () => Promise<unknown>) => {
    try {
      const value = await read();
      const text = typeof value === "string" ? value : JSON.stringify(redactFixtureSecrets(value));
      sections.push(`${label}\n${text.slice(0, MAX_BYTES)}`);
    } catch (error) {
      sections.push(`${label}\nUnavailable. ${String(error).slice(0, 256)}`);
    }
  };
  await section("ROOT_PI_STDERR", () => fixtureFileTail(join(root, "pi.stderr.log")));
  await section("ROOT_STARTUP_PHASES", async () => {
    const events = (await fixtureFileTail(join(root, "startup.jsonl")))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const start = events[0]?.at ?? Date.now();
    let previous = start;
    return {
      elapsedMs: Date.now() - start,
      phases: events.map(({ at, ...event }) => {
        const phase = { ...event, elapsedMs: at - start, phaseMs: at - previous };
        previous = at;
        return phase;
      }),
      waitingMs: Date.now() - previous,
    };
  });
  await section("ROOT_SESSION_TAIL", () => fixtureFileTail(join(root, "parent-session.jsonl")));
  for (const group of await newest(join(root, "state", "groups"), 8))
    await section(`ROOT_GROUP ${group}`, () => fixtureJson(group));
  for (const worker of await newest(join(root, "state", "workers"), 8)) {
    await section(`WORKER_STATE ${worker}`, async () => {
      const value = await fixtureJson(join(worker, "state.json"));
      const { receipts: _receipts, ...state } = value;
      return state;
    });
    await section(`WORKER_RECEIPTS ${worker}`, async () => {
      const value = await fixtureJson(join(worker, "state.json"));
      return value.receipts;
    });
    await section(`WORKER_SESSION_TAIL ${worker}`, () =>
      fixtureFileTail(join(worker, "session.jsonl")),
    );
    for (const name of ["launch-intent.json", "launch-ready", "rpc.stderr.log", "rpc.stdout.log"])
      await section(`WORKER_ARTIFACT ${worker}/${name}`, () => fixtureFileTail(join(worker, name)));
  }
  return sections.join("\n");
}
