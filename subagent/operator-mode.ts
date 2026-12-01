/** Per-child outcome of a permission prompt mode change sent to retained workers. */
export type ModeDelivery = {
  applied: string[];
  /** Workers whose recorded process identity is verifiably gone; nothing to deliver to. */
  stopped: string[];
  failed: { childId: string; error: string }[];
};

export type ModeTarget = {
  childId: string;
  send: () => Promise<void>;
  /** True only when the worker's own pid and start token prove it has exited. */
  stopped: () => Promise<boolean>;
};

/**
 * Sends the mode to every target and reports each one. A worker counts as stopped only by its
 * process identity, never by missing activity; any other failure stays visible as failed.
 */
export async function deliverMode(targets: ModeTarget[]): Promise<ModeDelivery> {
  const result: ModeDelivery = { applied: [], stopped: [], failed: [] };
  await Promise.all(
    targets.map(async (target) => {
      if (await target.stopped().catch(() => false)) {
        result.stopped.push(target.childId);
        return;
      }
      try {
        await target.send();
        result.applied.push(target.childId);
      } catch (error) {
        if (await target.stopped().catch(() => false)) result.stopped.push(target.childId);
        else
          result.failed.push({
            childId: target.childId,
            error: String(error instanceof Error ? error.message : error).slice(0, 200),
          });
      }
    }),
  );
  return result;
}

export function mergeModeDeliveries(deliveries: (ModeDelivery | undefined)[]): ModeDelivery {
  const merged: ModeDelivery = { applied: [], stopped: [], failed: [] };
  for (const delivery of deliveries) {
    if (!delivery) continue;
    merged.applied.push(...delivery.applied);
    merged.stopped.push(...delivery.stopped);
    merged.failed.push(...delivery.failed);
  }
  return merged;
}

/** The operator notice for a finished delivery, or undefined when there were no children. */
export function modeDeliveryNotice(
  delivery: ModeDelivery,
): { text: string; level: "info" | "error" } | undefined {
  const applied = delivery.applied.length;
  const stopped = delivery.stopped.length;
  const failed = delivery.failed.length;
  if (!applied && !stopped && !failed) return undefined;

  const sentences: string[] = [];
  if (failed) sentences.push(`Could not update permission mode for ${workerCount(failed)}.`);
  else if (applied) sentences.push(`Permission mode updated for ${workerCount(applied)}.`);
  else sentences.push("No running workers to update.");

  if (failed) {
    for (const failure of delivery.failed.slice(0, 3)) {
      sentences.push(formatFailure(failure));
    }
    const remaining = failed - Math.min(failed, 3);
    if (remaining)
      sentences.push(
        `There ${remaining === 1 ? "is" : "are"} ${remaining} additional failure${
          remaining === 1 ? "" : "s"
        } not shown.`,
      );
    if (applied) sentences.push(`Permission mode updated for ${workerCount(applied)}.`);
  }
  if (stopped)
    sentences.push(`Skipped ${stopped} stopped ${stopped === 1 ? "worker" : "workers"}.`);

  return { text: sentences.join("\n"), level: failed ? "error" : "info" };
}

function formatFailure(failure: ModeDelivery["failed"][number]): string {
  const childId = plainText(failure.childId) || "Unknown worker";
  const errors = failure.error
    .split(/\r?\n/)
    .map((line) => plainText(line).replace(/^Error\s+/i, ""))
    .filter(Boolean);
  const details = errors.length ? errors : ["the reason is unavailable"];
  return [`Worker ${childId} could not be updated.`, ...details.map((error) => `  ${error}`)].join(
    "\n",
  );
}

function plainText(value: string): string {
  return value
    .replace(/[:;—]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?]+$/, "");
}

function workerCount(count: number): string {
  return `${count} worker${count === 1 ? "" : "s"}`;
}
