import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { goalBackendSettings, localGoalDirectory } from "./goal-backend-settings.ts";

type Session = {
  getBranch?(): any[];
  getEntries?(): any[];
};
const REFERENCE = "goal-run-checkpoint";
function root(): string | undefined {
  const settings = goalBackendSettings();
  if (settings.backend !== "taskwarrior") return;
  const taskData = localGoalDirectory(settings.taskData);
  // Forked sessions inherit references, so immutable checkpoints share the host-wide root.
  return localGoalDirectory(join(taskData, "runs"));
}

/** Execution checkpoints belong to the harness. Only a small immutable reference
 * enters JSONL, preserving Pi's branch semantics without snapshotting the Goal there.
 */
export function appendGoalCheckpoint(
  pi: { appendEntry(type: string, data: unknown): void },
  customType: string,
  data: unknown,
) {
  const directory = root();
  if (!directory) return pi.appendEntry(customType, data);
  const id = randomUUID();
  const descriptor = openSync(join(directory, `${id}.json`), "wx", 0o600);
  try {
    writeFileSync(descriptor, JSON.stringify({ customType, data }));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  const parent = openSync(directory, "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
  pi.appendEntry(REFERENCE, { id });
}

/** Private read projection. These synthetic goal-state entries are never persisted by Pi. */
export function goalSessionBranch(session: Session): any[] {
  const branch = session.getBranch?.() ?? session.getEntries?.() ?? [];
  const directory = root();
  if (!directory) return branch;
  return branch.map((entry) => {
    if (entry.type !== "custom" || entry.customType !== REFERENCE) return entry;
    const checkpoint = JSON.parse(
      readFileSync(join(directory, `${encodeURIComponent(entry.data.id)}.json`), "utf8"),
    );
    return { ...entry, ...checkpoint };
  });
}
