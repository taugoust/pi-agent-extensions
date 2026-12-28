import type { JobRecord } from "./types.ts";

type ExecutionFailure = {
  rejected: string;
  errorKind?: "pane-gone";
  state?: never;
  effect?: never;
  record?: never;
  ownerPid?: never;
  sessionId?: never;
};

type ExecutionSuccess<S> = {
  state: S;
  effect?: string;
  rejected?: never;
  errorKind?: never;
  record?: JobRecord;
  ownerPid?: number;
  sessionId?: string;
};

type AdoptionSuccess<S, E> = E extends { type: "pane-owner-probe" }
  ? ExecutionSuccess<S> &
      (
        | { effect: "probe-pane-owner"; ownerPid: number }
        | {
            effect: "authorize-pane-log" | "check-pane-availability" | "deduplicate-pane";
            ownerPid?: never;
          }
      )
  : E extends { type: "pane-cwd" }
    ? ExecutionSuccess<S> &
        (
          | { effect: "create-pane"; record?: never }
          | { effect: "check-pane-owner"; record: JobRecord }
        )
    : E extends { type: "process-reuse" }
      ? ExecutionSuccess<S> &
          (
            | { effect: "return-existing"; record: JobRecord }
            | { effect: "approve-process"; record?: never }
          )
      : E extends { type: "process-deduplication" }
        ? ExecutionSuccess<S> &
            (
              | { effect: "return-existing"; record: JobRecord }
              | { effect: "create-process"; record?: never }
            )
        : ExecutionSuccess<S>;

export type AcceptedExecutionResult<S, E = unknown> = E extends { type: "adoption"; event: infer A }
  ? AdoptionSuccess<S, A>
  : AdoptionSuccess<S, E>;

export type ExecutionResult<S, E = unknown> = AcceptedExecutionResult<S, E> | ExecutionFailure;

type CompletionAccepted<O, S extends { kind: string }> = {
  accepted: true;
  state: Extract<O, { kind: S["kind"] }>;
  effects: string[];
  reason?: never;
};

type CompletionRejected<O, S extends { kind: string }> = {
  accepted: false;
  state: Extract<O, { kind: S["kind"] }>;
  effects: string[];
  reason: string;
  value?: never;
  ids?: never;
};

type BooleanStoreEvent = {
  type:
    | "compare-owner"
    | "claim-value"
    | "claim-validity"
    | "claim-session"
    | "compare-verification";
};

type CompletionPayload<E> = E extends { type: "notified-result" }
  ? { value?: boolean; ids?: never }
  : { value?: never; ids?: never };

export type CompletionResult<O, S extends { kind: string }, E> = S extends { kind: "store" }
  ? E extends BooleanStoreEvent
    ? CompletionAccepted<O, S> & { value: boolean; ids?: never }
    : (CompletionAccepted<O, S> & CompletionPayload<E>) | CompletionRejected<O, S>
  : S extends { kind: "manager" }
    ? E extends { type: "prune" }
      ? CompletionAccepted<O, S> & { ids: string[]; value?: never }
      : (CompletionAccepted<O, S> & CompletionPayload<E>) | CompletionRejected<O, S>
    : (CompletionAccepted<O, S> & CompletionPayload<E>) | CompletionRejected<O, S>;
