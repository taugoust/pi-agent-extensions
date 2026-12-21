export type PendingAcceptanceAmendment = {
  expectedRevision: number;
  revision: number;
  acceptance: string[];
  reason: string;
  workerEpoch: string;
  attempt: number;
  requestId: string;
};

export type RetainedAcceptanceAudit = {
  revision: number;
  previous: string[];
  criteria: string[];
  reason: string;
  at: string;
  ownerSessionId: string;
  attempt: number;
  workerEpoch: string;
  requestId: string;
};

export type RetainedReceiptEvidence =
  | "absent"
  | "intent"
  | "failed"
  | "applied"
  | "ambiguous"
  | "digest-mismatch";

export type OfflineAmendmentEvidence = {
  identityMatches: boolean;
  scopeRevision?: number;
  scopeCriteria?: string[];
  audit?: RetainedAcceptanceAudit[];
  receipt: RetainedReceiptEvidence;
  receiptDigestMatches: boolean;
};

export function shouldResetVerificationForAmendmentRecovery(action: "apply" | "confirm"): boolean {
  return action === "apply";
}

export type OfflineAmendmentDecision =
  | { decision: "confirm-applied"; audit: RetainedAcceptanceAudit }
  | { decision: "abort-not-applied" }
  | { decision: "retain-pending"; reason: string };

/** Resolve a parent amendment only from the dead exact worker's durable scope and receipt. */
export function reconcilePendingAcceptanceAmendment(
  pending: PendingAcceptanceAmendment,
  previousCriteria: readonly string[],
  ownerSessionId: string,
  evidence: OfflineAmendmentEvidence,
): OfflineAmendmentDecision {
  if (!evidence.identityMatches)
    return { decision: "retain-pending", reason: "worker identity is not exact" };
  if (
    evidence.receipt === "digest-mismatch" ||
    !evidence.receiptDigestMatches ||
    evidence.scopeRevision === undefined ||
    !evidence.scopeCriteria ||
    !evidence.audit
  )
    return { decision: "retain-pending", reason: "retained evidence is incomplete or conflicting" };

  const matches = evidence.audit.filter((audit) => audit.requestId === pending.requestId);
  const audit = matches.at(-1);
  const exactAudit =
    matches.length === 1 &&
    evidence.scopeRevision === pending.revision &&
    JSON.stringify(evidence.scopeCriteria) === JSON.stringify(pending.acceptance) &&
    audit?.revision === pending.revision &&
    JSON.stringify(audit.previous) === JSON.stringify(previousCriteria) &&
    JSON.stringify(audit.criteria) === JSON.stringify(pending.acceptance) &&
    audit.reason === pending.reason &&
    audit.ownerSessionId === ownerSessionId &&
    audit.workerEpoch === pending.workerEpoch &&
    audit.attempt === pending.attempt &&
    typeof audit.at === "string" &&
    audit.at.length > 0;
  if (exactAudit && evidence.receipt !== "ambiguous" && evidence.receipt !== "digest-mismatch")
    return { decision: "confirm-applied", audit };

  if (matches.length > 0)
    return { decision: "retain-pending", reason: "retained audit does not match pending intent" };
  const unchangedScope =
    evidence.scopeRevision === pending.expectedRevision &&
    JSON.stringify(evidence.scopeCriteria) === JSON.stringify(previousCriteria);
  const receiptProvesNoEffect =
    evidence.receipt === "absent" || evidence.receipt === "intent" || evidence.receipt === "failed";
  if (unchangedScope && receiptProvesNoEffect) return { decision: "abort-not-applied" };
  return { decision: "retain-pending", reason: "retained worker state is ambiguous" };
}
