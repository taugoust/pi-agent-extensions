/** Observations contain physical identity comparisons made by the shell, never paths to resolve. */
export type State = {
  phase: "inspect" | "preview" | "confirmed" | "ready" | "cancelled";
  removal?: { loss: string; ignored: readonly string[]; hasLosses: boolean };
  history?: { administrativePath: string; risks: readonly HistoryRisk[] };
  prune?: { preview: string; risks: readonly HistoryRisk[] };
  candidates?: readonly Candidate[];
  selected?: string;
};
export interface Candidate {
  id: string;
  main: boolean;
  bare: boolean;
  current: boolean;
  stale: boolean;
  exists: boolean;
  locked: boolean;
}
export type Event =
  | {
      type: "approve-removal";
      loss: string;
      ignored: readonly string[];
      hasLosses: boolean;
      administrativePath: string;
      risks: readonly HistoryRisk[];
    }
  | {
      type: "recheck-removal";
      loss: string;
      ignored: readonly string[];
      consentRequired: boolean;
      confirmedLoss: string | undefined;
    }
  | { type: "recheck-history"; administrativePath: string; risks: readonly HistoryRisk[] }
  | { type: "prune-observed"; preview: string }
  | { type: "approve-prune"; preview: string; risks: readonly HistoryRisk[] }
  | { type: "recheck-prune"; preview: string; risks: readonly HistoryRisk[] }
  | { type: "prune-heads"; records: readonly { id: string; stale: boolean; detached: boolean }[] }
  | { type: "candidates"; action: "switch" | "remove"; candidates: readonly Candidate[] }
  | { type: "selection"; candidate: Candidate | undefined; required: boolean }
  | { type: "choose"; id: string | undefined; required: boolean; action: "switch" | "remove" }
  | { type: "removal-identity"; same: boolean }
  | { type: "removed"; stillRegistered: boolean }
  | { type: "history-observed"; commits: readonly { oid: string; refs: readonly string[] }[] }
  | { type: "detached"; detached: boolean; head: string | undefined; refs: readonly string[] }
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
  | "ignored-changed"
  | "selection"
  | "locked"
  | "stale"
  | "missing-head"
  | "still-registered";
export type Result = {
  state: State;
  rejection?: Rejection;
  candidates?: readonly string[];
  effect?: "observe-history" | "repreview";
  oids?: string[];
};
export function step(state: State, event: Event): Result {
  const reject = (rejection: Rejection): Result => ({ state, rejection });
  switch (event.type) {
    case "approve-removal":
      return {
        state: {
          ...state,
          removal: { loss: event.loss, ignored: event.ignored, hasLosses: event.hasLosses },
          history: { administrativePath: event.administrativePath, risks: event.risks },
        },
      };
    case "recheck-removal":
      if (!state.removal) return reject("phase");
      return step(state, {
        type: "removal",
        approvedLoss: state.removal.loss,
        latestLoss: event.loss,
        hasLosses: state.removal.hasLosses,
        consentRequired: event.consentRequired,
        confirmedLoss: event.confirmedLoss,
        approvedIgnored: state.removal.ignored,
        latestIgnored: event.ignored,
      });
    case "recheck-history":
      if (!state.history) return reject("phase");
      return step(state, {
        type: "history",
        sameAdministrativePath: state.history.administrativePath === event.administrativePath,
        approved: state.history.risks,
        latest: event.risks,
      });
    case "prune-observed":
      return event.preview
        ? { state, effect: "observe-history" }
        : { state: { ...state, phase: "cancelled" } };
    case "approve-prune":
      return { state: { ...state, prune: { preview: event.preview, risks: event.risks } } };
    case "recheck-prune":
      if (!state.prune) return reject("phase");
      return step(state, {
        type: "prune-preview",
        approved: state.prune.preview,
        latest: event.preview,
        approvedHistory: state.prune.risks,
        latestHistory: event.risks,
      });
    case "prune-heads":
      return {
        state,
        candidates: event.records
          .filter((record) => record.stale && record.detached)
          .map((record) => record.id),
      };
    case "candidates": {
      const candidates = event.candidates.filter(
        (candidate) =>
          !candidate.bare &&
          !candidate.current &&
          (event.action === "remove" ? !candidate.main : !candidate.stale && candidate.exists),
      );
      return {
        state: { ...state, candidates },
        candidates: candidates.map((candidate) => candidate.id),
      };
    }
    case "choose": {
      const candidate = state.candidates?.find((candidate) => candidate.id === event.id);
      if (event.action === "remove") {
        const result = step(state, { type: "selection", candidate, required: event.required });
        return { ...result, state: { ...result.state, selected: candidate?.id } };
      }
      if (!candidate)
        return event.required ? reject("selection") : { state: { ...state, phase: "cancelled" } };
      return { state: { ...state, selected: candidate.id } };
    }
    case "selection":
      if (!event.candidate)
        return event.required ? reject("selection") : { state: { phase: "cancelled" } };
      if (event.candidate.locked) return reject("locked");
      if (event.candidate.stale || !event.candidate.exists) return reject("stale");
      return { state, effect: "observe-history" };
    case "history-observed":
      return {
        state,
        oids: [
          ...new Set(
            event.commits.filter((commit) => commit.refs.length === 0).map((commit) => commit.oid),
          ),
        ].sort(),
      };
    case "removed":
      return event.stillRegistered ? reject("still-registered") : { state };
    case "removal-identity":
      return event.same ? { state } : { state: { phase: "inspect" }, effect: "repreview" };
    case "detached":
      if (!event.detached) return { state };
      if (!event.head) return reject("missing-head");
      if (event.refs.length === 0) return reject("head-not-durable");
      return { state };
    case "owner":
      if (event.aborted) return reject("aborted");
      if (!event.current) return reject("superseded");
      return { state };
    case "preview":
      return state.phase === "inspect"
        ? { state: { ...state, phase: "preview" } }
        : reject("phase");
    case "confirm":
      return state.phase === "preview"
        ? { state: { ...state, phase: event.accepted ? "confirmed" : "cancelled" } }
        : reject("phase");
    case "target":
      if (!event.registered) return reject("unregistered");
      if (!event.sameIdentity) return reject("identity");
      if (event.bare || event.stale || !event.exists || event.current) return reject("unavailable");
      return { state: { ...state, phase: "ready" } };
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
      return { state: { ...state, phase: "ready" } };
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
      return { state: { ...state, phase: "ready" } };
    case "prune-candidate":
      if (event.indexDirty) return reject("index-dirty");
      if (event.head) {
        if (event.headRefs.length === 0) return reject("head-not-durable");
      } else if (!event.branchRef || !event.branchDurable) return reject("ref-not-durable");
      return { state, effect: "observe-history" };
  }
}
