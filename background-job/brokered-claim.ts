import type { JobClaimSource } from "../shared/quiet-state.ts";

/** A worker's brokered job lives in Main's store, not the worker's, so its completion would
 * read as already delivered there. Main pushed it once, so the worker sends it. */
export function claimWithBrokered(brokered: ReadonlySet<string>, local: JobClaimSource) {
  const claim: JobClaimSource = (ctx, id) => (brokered.has(id) ? "send" : local(ctx, id));
  return claim;
}
