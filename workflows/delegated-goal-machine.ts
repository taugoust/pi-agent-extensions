import type {
  DelegatedGoalEntry,
  DelegatedGoalStopProof,
  DelegatedGoalIntent,
  DelegatedGoalRequest,
  DelegatedGoalChild,
  DelegatedGoalObservation,
  DelegatedGoals,
} from "./delegated-goals.ts";
import { resolveGoalTransitionStatus, type GoalStatus } from "../shared/goal-model.ts";

import { control, type ControlEvent, type ControlResult } from "./delegated-goal-control.ts";
import {
  applyEntryAction,
  applyEntryEvent,
  createEntry,
  validateDelegatedGoals,
  validateRequestFields,
  applyObservedFields,
  mergeObservedMetadata,
  OBSERVED_FIELDS,
  nextStatus,
  bumpPolicyRevision,
  controlFingerprint,
  normalizeTaskDescriptions,
  type MutationFacts,
} from "./delegated-goal-transitions.ts";

export type IntentPhase = "pending" | "in_flight" | "committed" | "retryable" | "unresolved";
export type State = {
  requests: Record<string, string>;
  intents: Array<{ intent: DelegatedGoalIntent; phase: IntentPhase }>;
  observations: Record<string, { state: "current" | "unavailable"; at?: number; reason?: string }>;
  retryablePauses: string[];
};
export type Event =
  | ControlEvent
  | {
      type: "request";
      session: string;
      expectedSession: string;
      requestId: string;
      fingerprint: string;
    }
  | { type: "restore"; intents: DelegatedGoalIntent[] }
  | { type: "prepare"; intent: DelegatedGoalIntent }
  | { type: "effect"; entryId: string; phase: Exclude<IntentPhase, "pending"> }
  | { type: "release"; entryId: string }
  | { type: "release-exact"; intent: DelegatedGoalIntent }
  | { type: "pending-intent"; entryId?: string }
  | { type: "effect-outcome"; entryId: string; noEffect: boolean }
  | { type: "retryable-pauses"; entryIds: string[] }
  | { type: "observation-unavailable"; entryId: string; reason: string }
  | { type: "snapshot"; goals: DelegatedGoals }
  | {
      type: "initialize";
      goals: DelegatedGoals;
      normalization: Record<string, { id: string; now: number }>;
    }
  | {
      type: "normalize-registry";
      registry: DelegatedGoals;
      normalization: Record<string, { id: string; now: number }>;
    }
  | { type: "observe-candidates"; goals: DelegatedGoals }
  | {
      type: "observed";
      entry: DelegatedGoalEntry;
      observed: DelegatedGoalObservation;
      registryRevision: number;
      at: number;
      normalization: { id: string; now: number };
      pause: boolean;
    }
  | {
      type: "stopped-pause";
      entry: DelegatedGoalEntry;
      proof?: DelegatedGoalStopProof;
      at: number;
    }
  | { type: "launch-absent"; entryId: string }
  | {
      type: "request-reconcile-plan";
      request: DelegatedGoalRequest;
      entry?: DelegatedGoalEntry;
    }
  | {
      type: "pause-reconciled";
      request: DelegatedGoalRequest;
      entryId: string;
    }
  | {
      type: "launch-reconcile-plan";
      entry?: DelegatedGoalEntry;
      runtimeEpoch: string;
      canVerifyAbsent: boolean;
      canObserve: boolean;
    }
  | {
      type: "launch-observed";
      entry: DelegatedGoalEntry;
      observed: DelegatedGoalObservation | null;
      unavailableReason?: string;
    }
  | { type: "admit"; request: DelegatedGoalRequest; entry?: DelegatedGoalEntry }
  | { type: "revision"; request: DelegatedGoalRequest; entry: DelegatedGoalEntry | undefined }
  | {
      type: "launch";
      action: "goals.start" | "goals.resume";
      entry: DelegatedGoalEntry;
      /** Owner relaunch of an active landed Goal for a PR event. */
      landing?: boolean;
    }
  | { type: "pause"; entry: DelegatedGoalEntry }
  | {
      type: "paused";
      entry: DelegatedGoalEntry;
      observedStatus?: GoalStatus;
      /** A sealed landing stops the coordinator but keeps the Goal active. */
      landing?: boolean;
    }
  | {
      type: "launched";
      action: "goals.start" | "goals.resume";
      entry: DelegatedGoalEntry;
      child: DelegatedGoalChild;
    }
  | { type: "validate-registry"; registry: DelegatedGoals }
  | { type: "validate-request"; request: DelegatedGoalRequest }
  | {
      type: "create-entry";
      registry: DelegatedGoals;
      request: DelegatedGoalRequest;
      facts: MutationFacts;
    }
  | {
      type: "apply-entry-action";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      facts: MutationFacts;
    }
  | {
      type: "record-entry-event";
      entry: DelegatedGoalEntry;
      request: DelegatedGoalRequest;
      id: string;
      now: number;
    }
  | { type: "registry-revision"; registry: DelegatedGoals }
  | { type: "launch-failed"; registry: DelegatedGoals; entryId: string; child: DelegatedGoalChild }
  | {
      type: "launch-failure-check";
      action: string;
      registry: DelegatedGoals;
      entryId: string;
      child?: DelegatedGoalChild;
    };
export type Result =
  | ({
      ok: true;
      state: State;
      replay?: boolean;
      registry?: DelegatedGoals;
      persist?: boolean;
      entry?: DelegatedGoalEntry;
      goals?: DelegatedGoals;
      changed?: boolean;
      reconcilePause?: boolean;
      retryablePause?: boolean;
      journalChanged?: boolean;
      launchPlan?: { type: "none" | "verify-absent" | "observe"; intent?: DelegatedGoalIntent };
      requestPlan?: { type: "none" | "observe-pause" | "reconcile-launch"; entryId?: string };
      noop?: boolean;
      candidates?: Array<{ entry: DelegatedGoalEntry; pause: boolean }>;
    } & Partial<ControlResult>)
  | { ok: false; reason: string; intent?: DelegatedGoalIntent };
export const initialState = (): State => ({
  requests: {},
  intents: [],
  observations: {},
  retryablePauses: [],
});

/** Pure control-plane decisions. Executor receipts and durable writes are shell facts. */
export function step(state: State, event: Event): Result {
  const accept = (next = state, replay?: boolean): Result => ({ ok: true, state: next, replay });
  const reject = (reason: string): Result => ({ ok: false, reason });
  try {
    switch (event.type) {
      case "request": {
        if (event.session !== event.expectedSession) return reject("Stale delegated goal session");
        const previous = Object.hasOwn(state.requests, event.requestId)
          ? state.requests[event.requestId]
          : undefined;
        if (previous !== undefined) {
          return previous === event.fingerprint
            ? accept(state, true)
            : reject("Request ID conflict");
        }
        if (!event.requestId || Object.keys(state.requests).length >= 2048)
          return reject("Invalid request or request limit reached");
        return accept({
          ...state,
          requests: { ...state.requests, [event.requestId]: event.fingerprint },
        });
      }
      case "restore":
        return accept({
          ...state,
          intents: event.intents.map((intent) => ({
            intent: structuredClone(intent),
            phase: "unresolved",
          })),
          retryablePauses: [],
        });
      case "prepare":
        return accept({
          ...state,
          intents: [
            ...state.intents.filter((item) => item.intent.entryId !== event.intent.entryId),
            { intent: structuredClone(event.intent), phase: "pending" },
          ],
        });
      case "effect": {
        if (!state.intents.some((item) => item.intent.entryId === event.entryId))
          return reject("Missing delegated goal intent");
        return accept({
          ...state,
          intents: state.intents.map((item) =>
            item.intent.entryId === event.entryId ? { ...item, phase: event.phase } : item,
          ),
        });
      }
      case "release":
        return accept({
          ...state,
          intents: state.intents.filter((item) => item.intent.entryId !== event.entryId),
          retryablePauses: state.retryablePauses.filter((entryId) => entryId !== event.entryId),
        });
      case "release-exact": {
        const item = state.intents.find(
          (candidate) => candidate.intent.entryId === event.intent.entryId,
        );
        if (!item || JSON.stringify(item.intent) !== JSON.stringify(event.intent))
          return reject("Pending Goal intent changed before clear finalization");
        return accept({
          ...state,
          intents: state.intents.filter((candidate) => candidate !== item),
          retryablePauses: state.retryablePauses.filter(
            (entryId) => entryId !== event.intent.entryId,
          ),
        });
      }
      case "pending-intent": {
        const intent = event.entryId
          ? state.intents.find((item) => item.intent.entryId === event.entryId)?.intent
          : state.intents[0]?.intent;
        return { ok: true, state, intent };
      }
      case "effect-outcome": {
        if (!state.intents.some((item) => item.intent.entryId === event.entryId))
          return reject("Missing delegated goal intent");
        if (event.noEffect) {
          return {
            ok: true,
            state: {
              ...state,
              intents: state.intents.filter((item) => item.intent.entryId !== event.entryId),
              retryablePauses: state.retryablePauses.filter((entryId) => entryId !== event.entryId),
            },
            journalChanged: true,
          };
        }
        return {
          ok: true,
          state: {
            ...state,
            intents: state.intents.map((item) =>
              item.intent.entryId === event.entryId ? { ...item, phase: "unresolved" } : item,
            ),
          },
        };
      }
      case "retryable-pauses": {
        const retryablePauses = [...new Set(event.entryIds)];
        return accept({
          ...state,
          retryablePauses,
          intents: state.intents.map((item) =>
            retryablePauses.includes(item.intent.entryId) ? { ...item, phase: "retryable" } : item,
          ),
        });
      }
      case "observation-unavailable": {
        const previous = state.observations[event.entryId];
        return accept({
          ...state,
          observations: {
            ...state.observations,
            [event.entryId]: {
              state: "unavailable",
              ...(previous?.at === undefined ? {} : { at: previous.at }),
              reason: event.reason.slice(0, 1000),
            },
          },
        });
      }
      case "snapshot": {
        const goals = structuredClone(event.goals);
        delete (goals as any).clearRecoveryReceipts;
        delete (goals as any).humanForgetReceipts;
        for (const entry of goals.entries) {
          if (entry.child) {
            entry.observation = structuredClone(
              state.observations[entry.id] ?? { state: "unavailable" },
            );
            if (entry.child.backend === "pi-auto") {
              entry.prs = structuredClone(entry.hostPrs ?? []);
              entry.checks = structuredClone(entry.hostChecks ?? []);
            }
          }
        }
        return { ok: true, state, goals };
      }
      case "initialize": {
        const goals = structuredClone(event.goals);
        for (const entry of goals.entries) {
          const facts = event.normalization[entry.id];
          if (!facts) return reject("Missing delegated goal normalization facts");
          normalizeTaskDescriptions(entry, facts);
          entry.policyRevision ??= entry.revision;
          delete entry.observation;
          delete entry.piAuto;
        }
        return { ok: true, state, goals };
      }
      case "observed": {
        if (event.observed.status === "cleared")
          return reject("Child cannot clear parent goal history");
        const entry = structuredClone(event.entry);
        const previous = JSON.stringify(entry);
        const previousControl = controlFingerprint(entry);
        const previousStatus = entry.status;
        applyObservedFields(entry, event.observed, OBSERVED_FIELDS);
        mergeObservedMetadata(entry, event.observed);
        normalizeTaskDescriptions(entry, event.normalization);
        validateDelegatedGoals({ version: 1, revision: event.registryRevision, entries: [entry] });
        let reconcilePause = false;
        let retryablePause = false;
        if (event.pause) {
          if (
            event.observed.executionStopped === true &&
            event.observed.status &&
            event.observed.status !== "active"
          ) {
            entry.status = event.observed.status;
            reconcilePause = true;
          } else if (
            event.observed.status === "active" &&
            typeof event.observed.executionStopped === "boolean"
          ) {
            retryablePause = true;
          }
        }
        const changed = JSON.stringify(entry) !== previous;
        if (changed) {
          if (entry.status !== previousStatus) bumpPolicyRevision(entry);
          if (controlFingerprint(entry) !== previousControl) entry.revision++;
        }
        return {
          ok: true,
          state: {
            ...state,
            observations: { ...state.observations, [entry.id]: { state: "current", at: event.at } },
          },
          entry,
          changed,
          reconcilePause,
          retryablePause,
        };
      }
      case "stopped-pause": {
        const entry = structuredClone(event.entry);
        const child = entry.child;
        const proof = event.proof;
        if (
          !child ||
          (proof !== undefined &&
            (child.taskId !== proof.taskId ||
              child.childId !== proof.childId ||
              child.jobId !== proof.jobId ||
              child.attempt !== proof.attempt ||
              !proof.sessionId ||
              proof.entryId !== entry.id ||
              !proof.workerEpoch ||
              !/^%[0-9]+$/.test(proof.paneId) ||
              !Number.isSafeInteger(proof.panePid) ||
              proof.panePid < 1 ||
              !new RegExp(`^${proof.panePid}:[0-9]+$`).test(proof.processToken) ||
              !proof.processBootId ||
              !proof.processPidNamespace ||
              !Number.isFinite(Date.parse(proof.stoppedAt))))
        )
          return { ok: false, reason: "Verified Goal stop identity does not match" };
        const previousStatus = entry.status;
        entry.status = nextStatus(entry, "paused");
        if (proof) entry.stopProof = structuredClone(proof);
        entry.waiting = null;
        if (entry.status !== previousStatus) bumpPolicyRevision(entry);
        entry.revision++;
        return {
          ok: true,
          state: {
            ...state,
            observations: { ...state.observations, [entry.id]: { state: "current", at: event.at } },
          },
          entry,
        };
      }
      case "launch-absent": {
        if (!state.intents.some((item) => item.intent.entryId === event.entryId))
          return { ok: true, state, journalChanged: false };
        return {
          ok: true,
          state: {
            ...state,
            intents: state.intents.filter((item) => item.intent.entryId !== event.entryId),
            retryablePauses: state.retryablePauses.filter((entryId) => entryId !== event.entryId),
          },
          journalChanged: true,
        };
      }
      case "request-reconcile-plan": {
        const intent = state.intents.find(
          (item) => item.intent.entryId === event.request.expectedGoalId,
        )?.intent;
        if (!intent) return { ok: true, state, requestPlan: { type: "none" } };
        if (
          event.request.action === "goals.clear" &&
          intent.action === "goals.start" &&
          intent.previousChild === null &&
          (!event.entry?.child || event.entry.child.backend === "pi-auto")
        )
          return { ok: true, state, requestPlan: { type: "none" } };
        return {
          ok: true,
          state,
          requestPlan: {
            type: intent.action === "goals.pause" ? "observe-pause" : "reconcile-launch",
            entryId: intent.entryId,
          },
        };
      }
      case "pause-reconciled":
        return {
          ok: true,
          state,
          noop:
            event.request.action === "goals.pause" &&
            !state.intents.some((item) => item.intent.entryId === event.entryId),
        };
      case "launch-reconcile-plan": {
        const item = event.entry
          ? state.intents.find((candidate) => candidate.intent.entryId === event.entry!.id)
          : undefined;
        const intent = item?.intent;
        if (!event.entry || !intent || !["goals.start", "goals.resume"].includes(intent.action))
          return { ok: true, state, launchPlan: { type: "none" } };
        if (event.entry.status === "active")
          return { ok: true, state, launchPlan: { type: "none", intent } };
        if (!event.entry.child) {
          // An unresolved intent's call has returned, so this runtime can prove absence too.
          const settled = intent.writerEpoch !== event.runtimeEpoch || item!.phase === "unresolved";
          const canProveAbsent = settled && event.canVerifyAbsent;
          return {
            ok: true,
            state,
            launchPlan: { type: canProveAbsent ? "verify-absent" : "none", intent },
          };
        }
        return {
          ok: true,
          state,
          launchPlan: { type: event.canObserve ? "observe" : "none", intent },
        };
      }
      case "launch-observed": {
        const item = state.intents.find((candidate) => candidate.intent.entryId === event.entry.id);
        if (!item) return reject("Missing delegated goal intent");
        if (!event.observed) {
          const previous = state.observations[event.entry.id];
          return {
            ok: true,
            state: {
              ...state,
              observations: {
                ...state.observations,
                [event.entry.id]: {
                  state: "unavailable",
                  ...(previous?.at === undefined ? {} : { at: previous.at }),
                  reason: (event.unavailableReason ?? "Child observation unavailable").slice(
                    0,
                    1000,
                  ),
                },
              },
            },
            launchPlan: { type: "none", intent: item.intent },
          };
        }
        if (event.observed.status === "active" || event.observed.executionStopped !== true)
          return { ok: true, state, launchPlan: { type: "none", intent: item.intent } };
        const entry = structuredClone(event.entry);
        const restorePrevious = item.intent.previousChild !== undefined && entry.child;
        if (restorePrevious) entry.child = structuredClone(item.intent.previousChild);
        return {
          ok: true,
          state: {
            ...state,
            intents: state.intents.filter((candidate) => candidate.intent.entryId !== entry.id),
            retryablePauses: state.retryablePauses.filter((entryId) => entryId !== entry.id),
          },
          ...(restorePrevious ? { entry } : {}),
          journalChanged: true,
          launchPlan: { type: "none", intent: item.intent },
        };
      }
      case "normalize-registry": {
        const registry = structuredClone(event.registry);
        for (const entry of registry.entries) {
          const facts = event.normalization[entry.id];
          if (!facts) return reject("Missing delegated goal normalization facts");
          normalizeTaskDescriptions(entry, facts);
        }
        return { ok: true, state, registry };
      }
      case "observe-candidates": {
        const goals = event.goals;
        const candidates = goals.entries.flatMap((entry) => {
          const pause = state.intents.some(
            (item) => item.intent.entryId === entry.id && item.intent.action === "goals.pause",
          );
          return entry.child && (entry.status === "active" || pause)
            ? [{ entry: structuredClone(entry), pause }]
            : [];
        });
        return { ok: true, state, candidates };
      }
      case "admit": {
        const pending = state.intents.find(
          (item) => item.intent.entryId === event.request.expectedGoalId,
        );
        const retryablePause = state.retryablePauses.includes(event.request.expectedGoalId ?? "");
        if (
          pending &&
          !(
            (pending.intent.action === "goals.pause" &&
              event.request.action === "goals.pause" &&
              retryablePause) ||
            (pending.intent.action === "goals.start" &&
              pending.intent.previousChild === null &&
              event.entry?.child?.backend === "pi-auto" &&
              event.request.action === "goals.clear")
          )
        )
          return {
            ok: false,
            reason: "Dedicated child delivery requires reconciliation",
            intent: pending?.intent,
          };
        return accept();
      }
      case "revision": {
        const matches =
          event.request.action === "goals.limits"
            ? event.entry?.policyRevision === event.request.expectedPolicyRevision
            : event.entry?.revision === event.request.expectedEntryRevision;
        return event.entry && matches ? accept() : reject("Goal identity or revision changed");
      }
      case "pause":
        return event.entry.status === "active" && event.entry.child
          ? accept()
          : reject("Goal is not active");
      case "paused": {
        const entry = structuredClone(event.entry);
        if (["complete", "cleared"].includes(entry.status)) return reject("Goal is terminal");
        entry.status =
          event.observedStatus && event.observedStatus !== "active"
            ? event.observedStatus
            : event.landing
              ? "active"
              : "paused";
        if (entry.status === "complete") entry.waiting = null;
        return { ok: true, state, entry };
      }
      case "launched": {
        if (["complete", "cleared"].includes(event.entry.status)) return reject("Goal is terminal");
        const previous = event.entry.child;
        const child = event.child;
        if (
          event.action === "goals.resume" &&
          previous &&
          !(
            previous.taskId === child.taskId &&
            (previous.backend ?? "native") === (child.backend ?? "native") &&
            previous.piAutoWorkerBin === child.piAutoWorkerBin &&
            JSON.stringify(previous.repos ?? []) === JSON.stringify(child.repos ?? []) &&
            (child.attempt > previous.attempt ||
              (child.attempt === previous.attempt &&
                child.childId === previous.childId &&
                child.jobId === previous.jobId))
          )
        )
          return reject("Child task ownership or attempt changed");
        const entry = structuredClone(event.entry);
        entry.child = structuredClone(child);
        entry.status = resolveGoalTransitionStatus(
          {
            ...entry,
            tokenBudget: entry.tokenBudget ?? undefined,
            tokenBudgetExplicit: entry.tokenBudget !== null,
            waiting: undefined,
          },
          "active",
        );
        return { ok: true, state, entry };
      }
      case "launch": {
        const entry = event.entry;
        if (event.action === "goals.start" && entry.child)
          return reject("This Goal was started before. Resume it instead of starting it again");
        if (event.action === "goals.start" && entry.status !== "paused")
          return reject("Only a paused Goal can be started");
        const resumable = event.landing ? entry.status === "active" : entry.status !== "active";
        if (event.action === "goals.resume" && (!resumable || !entry.child))
          return reject("Resume requires an inactive linked goal");
        if (["complete", "cleared"].includes(entry.status)) return reject("Goal is terminal");
        if (
          resolveGoalTransitionStatus(
            {
              ...entry,
              tokenBudget: entry.tokenBudget ?? undefined,
              tokenBudgetExplicit: entry.tokenBudget !== null,
              waiting: undefined,
            },
            "active",
          ) !== "active"
        )
          return reject("Goal token budget is still reached. Edit or remove the cap before launch");
        return accept();
      }
      case "validate-registry":
        try {
          validateDelegatedGoals(event.registry);
          return accept();
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error));
        }
      case "validate-request":
        try {
          validateRequestFields(event.request);
          return accept();
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error));
        }
      case "create-entry": {
        try {
          const registry = structuredClone(event.registry);
          const entry = createEntry(registry, event.request, structuredClone(event.facts));
          return { ok: true, state, registry, entry };
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error));
        }
      }
      case "apply-entry-action": {
        try {
          const entry = structuredClone(event.entry);
          applyEntryAction(entry, event.request, structuredClone(event.facts));
          return { ok: true, state, entry };
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error));
        }
      }
      case "record-entry-event": {
        try {
          const entry = structuredClone(event.entry);
          applyEntryEvent(entry, event.request, { id: event.id, now: event.now });
          return { ok: true, state, entry };
        } catch (error) {
          return reject(error instanceof Error ? error.message : String(error));
        }
      }
      case "registry-revision": {
        const registry = structuredClone(event.registry);
        registry.revision++;
        return { ok: true, state, registry };
      }
      case "launch-failed": {
        const registry = structuredClone(event.registry);
        const entry = registry.entries.find((candidate) => candidate.id === event.entryId);
        if (!entry) return reject("Goal identity or revision changed");
        entry.child = structuredClone(event.child);
        entry.revision++;
        registry.revision++;
        return { ok: true, state, registry, persist: true };
      }
      case "launch-failure-check": {
        if (!event.child || !["goals.start", "goals.resume"].includes(event.action))
          return { ok: true, state, persist: false };
        const registry = structuredClone(event.registry);
        const entry = registry.entries.find((candidate) => candidate.id === event.entryId);
        if (!entry) return reject("Goal identity or revision changed");
        entry.child = structuredClone(event.child);
        entry.revision++;
        registry.revision++;
        return { ok: true, state, registry, persist: true };
      }
      default:
        return { ok: true, state, ...control(event) };
    }
  } catch (error) {
    return reject(error instanceof Error ? error.message : String(error));
  }
}
