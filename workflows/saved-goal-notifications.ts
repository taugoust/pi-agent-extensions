import { createHash } from "node:crypto";

/** Stable retry key for one distinct host watcher event, not merely its event type/state. */
export function savedGoalPrNotificationToolCallId(entryId: string, ref: string, eventId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([entryId, ref, eventId]))
    .digest("hex")
    .slice(0, 40);
  return `saved-pr-${digest}`;
}
