import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  type Identity,
  type TaskNameRecord,
  type Event,
  identityKeys as keys,
  identityOnly,
  sameIdentity as same,
  step,
} from "./task-name-machine.ts";
export type { TaskNameRecord } from "./task-name-machine.ts";
import { atomicPrivateJson, privateDirectory, readPrivateJson } from "./tui-worker-store.ts";
import { validateSubagentDisplayName } from "./tui-names.ts";
import { takeOwnerLockAsync } from "./owner-lock.ts";

/** Stable task metadata. Only the currently claimed attempt/epoch may rename.
 * The private root lock serializes claims, revisions and alias collision allocation.
 * The kernel releases the lock on close or process death. Its inode is never removed. */
export class TaskNameStore {
  readonly root: string;
  readonly path: string;
  readonly identity: Identity;
  constructor(workerDirectory: string, identity: Identity) {
    this.identity = identityOnly(identity);
    if (basename(dirname(workerDirectory)) !== "workers")
      throw new Error("Canonical name requires owned worker directory layout");
    this.root = join(dirname(dirname(workerDirectory)), "task-names");
    this.path = join(
      this.root,
      createHash("sha256")
        .update(JSON.stringify([identity.ownerSessionId, identity.taskId]))
        .digest("hex") + ".json",
    );
  }
  private async locked<T>(fn: () => T): Promise<T> {
    privateDirectory(this.root, true);
    const release = await takeOwnerLockAsync(join(this.root, ".write-lock"), { waitMs: 5000 });
    if (!release) throw new Error("Canonical name lock contention timed out");
    try {
      return fn();
    } finally {
      release();
    }
  }
  read(currentAttempt = true): TaskNameRecord | undefined {
    let record: TaskNameRecord;
    try {
      record = readPrivateJson(this.path) as TaskNameRecord;
    } catch (error: any) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (
      record.version !== 1 ||
      record.ownerSessionId !== this.identity.ownerSessionId ||
      record.taskId !== this.identity.taskId ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 1 ||
      !Number.isSafeInteger(record.attempt) ||
      record.attempt < 1 ||
      keys.some(
        (key) =>
          key !== "attempt" &&
          (typeof record[key] !== "string" || !record[key] || record[key].length > 512),
      ) ||
      !["parent", "pi", "paseo"].includes(record.source) ||
      validateSubagentDisplayName(record.displayName) !== record.displayName ||
      (record.previousName !== undefined &&
        validateSubagentDisplayName(record.previousName) !== record.previousName) ||
      typeof record.alias !== "string" ||
      record.alias.length > 40 ||
      !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(record.alias)
    )
      throw new Error("Invalid canonical task name metadata");
    if (currentAttempt && !same(record, this.identity))
      throw new Error("Stale canonical task name authority");
    return {
      ...identityOnly(record),
      version: 1,
      revision: record.revision,
      displayName: record.displayName,
      alias: record.alias,
      source: record.source,
      ...(record.previousName ? { previousName: record.previousName } : {}),
    };
  }
  private occupiedAliases(): string[] {
    const occupied: string[] = [];
    for (const file of readdirSync(this.root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file) || join(this.root, file) === this.path) continue;
      const record = readPrivateJson(join(this.root, file)) as TaskNameRecord;
      if (typeof record.alias === "string") occupied.push(record.alias);
    }
    return occupied;
  }
  private apply(prior: TaskNameRecord | undefined, event: Event): TaskNameRecord {
    let result = step(prior, event);
    if (!result.ok) throw new Error(result.reason);
    // Only inspect other records when step requests a fresh alias. Idempotent
    // claims and successor claims must not acquire new failure dependencies.
    if (result.allocateAlias) result = step(prior, { ...event, occupied: this.occupiedAliases() });
    if (!result.ok) throw new Error(result.reason);
    if (result.write) atomicPrivateJson(this.path, result.state);
    return result.state;
  }
  async claim(name: string): Promise<TaskNameRecord> {
    const displayName = validateSubagentDisplayName(name);
    if (!displayName) throw new Error("Canonical task name is required");
    return this.locked(() => {
      const prior = this.read(false);
      return this.apply(prior, {
        type: "claim",
        identity: this.identity,
        name: displayName,
        occupied: [],
      });
    });
  }
  async rename(
    name: string,
    expectedRevision: number,
    source: "pi" | "paseo",
  ): Promise<TaskNameRecord> {
    const displayName = validateSubagentDisplayName(name);
    if (!displayName) throw new Error("Canonical task name is required");
    return this.locked(() => {
      return this.apply(this.read(false), {
        type: "rename",
        identity: this.identity,
        name: displayName,
        expectedRevision,
        source,
        occupied: [],
      });
    });
  }
}
