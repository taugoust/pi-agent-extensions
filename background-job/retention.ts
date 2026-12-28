import type { BackgroundJobManager } from "./manager.ts";
import type { JobStore } from "./store.ts";
import type { JobRecord } from "./types.ts";

export const OUTPUT_RETENTION_MS = 5 * 60 * 1000;

/** Called by the single host maintainer, never by a Pi session timer. */
export async function maintainBackgroundJobs(
  manager: BackgroundJobManager,
  { now = Date.now(), signal }: { now?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const store = manager.store;
  await store.initialize(false);
  const inventory = await store.inventory();
  await store.cleanupPendingRemovals(inventory);
  await store.sweepWatchedOutput();
  const infrastructure: JobRecord[] = [];
  for (const id of inventory.ids) {
    signal?.throwIfAborted();
    try {
      const metadata = await store.readMetadata(id);
      if (metadata.infrastructure) infrastructure.push(await manager.get(id, false));
    } catch {
      /* Unreadable records cannot authorize removal. */
    }
  }
  await manager.prune(infrastructure, async () => signal?.throwIfAborted());
  await reapExpiredRetrieved(manager, store, now, signal, inventory.ids);
}

/** Inspect every retained ID, not just the session's bounded presentation list. */
export async function reapExpiredRetrieved(
  manager: BackgroundJobManager,
  store: JobStore,
  now = Date.now(),
  signal?: AbortSignal,
  ids?: string[],
): Promise<void> {
  for (const id of ids ?? (await store.listIds())) {
    if (signal?.aborted) return;
    try {
      await manager.reapExpired(id, now, OUTPUT_RETENTION_MS);
    } catch {
      /* Ownership/identity uncertainty or concurrent removal retains the job. */
    }
  }
}
