// Read only the disposable database and checkpoints created by setup.sh.
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

export function savedGoalState(root) {
  const sessions = [];
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith(".jsonl")) {
        const header = JSON.parse(readFileSync(file, "utf8").split("\n")[0]);
        sessions.push(header.id);
      }
    }
  };
  walk(join(root, "sessions"));
  const backend = new URL("../../../workflows/taskwarrior-goal-backend.ts", import.meta.url).href;
  const settings = JSON.parse(readFileSync(join(root, "agent/defaults/workflows.json"), "utf8"));
  const source = `
    const {TaskwarriorGoalBackend} = await import(process.argv[1]);
    const stores = JSON.parse(process.argv[2]).map(session =>
      new TaskwarriorGoalBackend(session, JSON.parse(process.argv[3])));
    console.log(JSON.stringify({entries: stores.flatMap(store => store.load().entries),
      intents: stores.flatMap(store => store.loadIntent())}));
  `;
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--experimental-transform-types",
        "--input-type=module",
        "-e",
        source,
        backend,
        JSON.stringify(sessions),
        JSON.stringify({ ...settings.goals, taskData: join(root, "goals") }),
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { PATH: process.env.PATH, HOME: join(root, "home") },
      },
    ),
  );
}

export function projectGoalEntries(root, entries) {
  return entries.map((entry) =>
    entry.type === "custom" && entry.customType === "goal-run-checkpoint"
      ? {
          ...entry,
          ...JSON.parse(readFileSync(join(root, "goals/runs", `${entry.data.id}.json`), "utf8")),
        }
      : entry,
  );
}
