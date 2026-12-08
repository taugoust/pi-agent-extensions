/** Observations contain physical identity comparisons made by the shell, never paths to resolve. */
export type State = { phase: "inspect" | "preview" | "confirmed" | "ready" | "cancelled" };
export type Event =
  | { type: "owner"; aborted: boolean; current: boolean }
  | { type: "preview" }
  | { type: "confirm"; accepted: boolean }
  | {
      type: "target";
      registered: boolean;
      sameIdentity: boolean;
      bare: boolean;
      stale: boolean;
      exists: boolean;
      current: boolean;
    }
  | {
      type: "history";
      sameAdministrativePath: boolean;
      approved: readonly HistoryRisk[];
      latest: readonly HistoryRisk[];
    }
  | {
      type: "prune-preview";
      approved: string;
      latest: string;
      approvedHistory: readonly HistoryRisk[];
      latestHistory: readonly HistoryRisk[];
    }
  | { type: "removal-state"; main: boolean; locked: boolean; stale: boolean }
  | {
      type: "removal";
      approvedLoss: string;
      latestLoss: string;
      hasLosses: boolean;
      consentRequired: boolean;
      confirmedLoss: string | undefined;
      approvedIgnored: readonly string[];
      latestIgnored: readonly string[];
    }
  | {
      type: "prune-candidate";
      indexDirty: boolean;
      head: string | undefined;
      headRefs: readonly string[];
      branchRef: string | undefined;
      branchDurable: boolean;
    };
export interface HistoryRisk {
  label: string;
  oids: readonly string[];
}
export function normalizeHistory(risks: readonly HistoryRisk[]): HistoryRisk[] {
  return risks
    .map((risk) => ({ label: risk.label, oids: [...new Set(risk.oids)].sort() }))
    .filter((risk) => risk.oids.length > 0)
    .sort((left, right) => left.label.localeCompare(right.label));
}
export function sameHistory(left: readonly HistoryRisk[], right: readonly HistoryRisk[]): boolean {
  return JSON.stringify(normalizeHistory(left)) === JSON.stringify(normalizeHistory(right));
}
export type Rejection =
  | "aborted"
  | "superseded"
  | "phase"
  | "unregistered"
  | "identity"
  | "unavailable"
  | "index-dirty"
  | "head-not-durable"
  | "ref-not-durable"
  | "history-changed"
  | "preview-changed"
  | "removal-ineligible"
  | "repreview"
  | "ignored-changed";
export type Result = { state: State; rejection?: Rejection };
export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection });
  switch (event.type) {
    case "owner":
      if (event.aborted) return reject("aborted");
      if (!event.current) return reject("superseded");
      return { state };
    case "preview":
      return state.phase === "inspect" ? { state: { phase: "preview" } } : reject("phase");
    case "confirm":
      return state.phase === "preview"
        ? { state: { phase: event.accepted ? "confirmed" : "cancelled" } }
        : reject("phase");
    case "target":
      if (!event.registered) return reject("unregistered");
      if (!event.sameIdentity) return reject("identity");
      if (event.bare || event.stale || !event.exists || event.current) return reject("unavailable");
      return { state: { phase: "ready" } };
    case "history":
      if (!event.sameAdministrativePath || !sameHistory(event.approved, event.latest)) {
        return reject("history-changed");
      }
      return { state };
    case "prune-preview":
      if (
        event.approved !== event.latest ||
        !sameHistory(event.approvedHistory, event.latestHistory)
      )
        return reject("preview-changed");
      return { state: { phase: "ready" } };
    case "removal-state":
      if (event.main || event.locked || event.stale) return reject("removal-ineligible");
      return { state };
    case "removal":
      if (
        event.approvedLoss !== event.latestLoss ||
        (event.consentRequired && event.hasLosses && event.confirmedLoss !== event.approvedLoss)
      ) {
        return reject("repreview");
      }
      if (
        JSON.stringify([...new Set(event.approvedIgnored)].sort()) !==
        JSON.stringify([...new Set(event.latestIgnored)].sort())
      )
        return reject("ignored-changed");
      return { state: { phase: "ready" } };
    case "prune-candidate":
      if (event.indexDirty) return reject("index-dirty");
      if (event.head) {
        if (event.headRefs.length === 0) return reject("head-not-durable");
      } else if (!event.branchRef || !event.branchDurable) return reject("ref-not-durable");
      return { state };
  }
}
