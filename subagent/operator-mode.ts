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

const workers = (count: number, kind = "") =>
  `${count} ${kind}${count === 1 ? "worker" : "workers"}`;

/** Sentences about the workers that were updated or skipped. */
function deliverySummary(delivery: ModeDelivery): string[] {
  const lines: string[] = [];
  if (delivery.applied.length)
    lines.push(`Permission mode updated for ${workers(delivery.applied.length)}.`);
  else if (!delivery.failed.length) lines.push("No running workers to update.");
  if (delivery.stopped.length)
    lines.push(`Skipped ${workers(delivery.stopped.length, "stopped ")}.`);
  return lines;
}

/** The operator notice for a finished delivery, or undefined when there were no children. */
export function modeDeliveryNotice(
  delivery: ModeDelivery,
): { text: string; level: "info" | "error" } | undefined {
  const total = delivery.applied.length + delivery.stopped.length + delivery.failed.length;
  if (!total) return undefined;
  if (!delivery.failed.length) return { text: deliverySummary(delivery).join(" "), level: "info" };
  const failed = delivery.failed.length;
  const lines = [`Permission mode not updated for ${failed} of ${workers(total)}.`];
  for (const failure of delivery.failed.slice(0, 3))
    lines.push(`Worker ${failure.childId} failed. ${failure.error}`);
  if (failed > 3) lines.push(`${failed - 3} more failed.`);
  const summary = deliverySummary(delivery);
  if (summary.length) lines.push(summary.join(" "));
  return { text: lines.join("\n"), level: "error" };
}
