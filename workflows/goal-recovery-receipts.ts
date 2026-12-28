import { createHash } from "node:crypto";
import type { HumanForgetCommitReceipt } from "./delegated-goal-contract.ts";

export function humanForgetReceiptDigest(
  receipt: Omit<HumanForgetCommitReceipt, "receiptDigest">,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        receipt.owner,
        receipt.entryId,
        receipt.expectedRevision,
        receipt.child,
        receipt.pendingIntent,
        receipt.entryDigest,
        receipt.removedRegistryRevision,
      ]),
    )
    .digest("hex");
}

/** The same exact receipt authenticates registry recovery and Taskwarrior removal projection. */
export function validHumanForgetReceipt(
  receipt: HumanForgetCommitReceipt,
  owner: string,
  registryRevision: number,
): boolean {
  if (!receipt || typeof receipt !== "object") return false;
  const intent = receipt.pendingIntent;
  const child = receipt.child;
  const { receiptDigest: _digest, ...base } = receipt;
  return (
    receipt.owner === owner &&
    /^[0-9a-f]{64}$/.test(receipt.entryDigest) &&
    receipt.receiptDigest === humanForgetReceiptDigest(base) &&
    !!receipt.entryId &&
    Number.isSafeInteger(receipt.expectedRevision) &&
    receipt.expectedRevision > 0 &&
    Number.isSafeInteger(receipt.removedRegistryRevision) &&
    receipt.removedRegistryRevision > 0 &&
    receipt.removedRegistryRevision <= registryRevision &&
    (child === null ||
      (!!child &&
        !!child.taskId &&
        !!child.childId &&
        !!child.jobId &&
        Number.isSafeInteger(child.attempt) &&
        child.attempt > 0)) &&
    (intent === null || (intent !== undefined && intent.entryId === receipt.entryId))
  );
}
