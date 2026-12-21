import type { BackgroundJobManager } from "./manager.ts";
import type { JobRecord } from "./types.ts";
import type { QuietUpdate } from "../shared/quiet-state.ts";

/** A durable quiet-state receipt must exist before suppressing later polls or reloads. */
export async function deliverJobStall(
  service: BackgroundJobManager,
  record: JobRecord,
  enqueue: (update: QuietUpdate) => boolean,
): Promise<void> {
  if (!(await service.observeProgress(record))) return;
  const stall = record.stall!;
  if (
    enqueue({
      kind: "notification",
      id: `${record.metadata.id}:stall:${stall.since}`,
      job_id: record.metadata.id,
      state: "stalled",
      wake_parent: true,
      stall,
      message:
        "Background job has no output or command process-tree CPU progress for 5 minutes. " +
        "It has not been stopped. Inspect it before deciding what to do.",
    })
  )
    await service.markStallNotified(record.metadata.id, stall.since);
}
