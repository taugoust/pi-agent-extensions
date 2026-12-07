import type { SubagentChildBackend } from "./control.js";

export type ChildControlState = "pending" | "active" | "terminal";
export type ChildControlRecord<H> = {
  childId: string;
  sessionId: string;
  backend: SubagentChildBackend;
  state: ChildControlState;
  createdAt: number;
  updatedAt: number;
  handle?: H;
};
export type State<H> = { records: Map<string, ChildControlRecord<H>> };
export type Event<H> =
  | {
      type: "reserve";
      sessionId: string;
      backend: SubagentChildBackend;
      childIds: readonly string[];
      now: number;
    }
  | { type: "bind"; sessionId: string; childId: string; handle: H; now: number }
  | { type: "complete"; sessionId: string; childIds: readonly string[]; now: number }
  | { type: "remove"; sessionId: string }
  | {
      type: "observe" | "control";
      sessionId: string;
      childId: string;
      now: number;
      active: boolean;
      stillActive: boolean;
      waitForResponse: boolean;
      canAccept: boolean;
    };
export type Rejection =
  | "collision"
  | "unreserved"
  | "terminal"
  | "owner"
  | "unknown"
  | "ownership"
  | "capability"
  | "inactive"
  | "legacy";
export type Result<H> = { state: State<H>; rejection?: Rejection; childId?: string };

/** All time and transport observations are supplied by the shell. Handles are opaque identities. */
export function step<H>(state: State<H>, event: Event<H>): Result<H> {
  const records = new Map(state.records);
  const next = { records };
  const reject = (rejection: Rejection, childId?: string): Result<H> => ({
    state: next,
    rejection,
    childId,
  });
  const prune = () => {
    const terminal = [...records.values()]
      .filter((r) => r.state === "terminal")
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const record of terminal.slice(512)) records.delete(record.childId);
  };
  if (event.type === "reserve") {
    const reserved = new Set<string>();
    for (const childId of event.childIds) {
      if (reserved.has(childId) || records.has(childId)) return reject("collision", childId);
      reserved.add(childId);
    }
    for (const childId of event.childIds)
      records.set(childId, {
        childId,
        sessionId: event.sessionId,
        backend: event.backend,
        state: "pending",
        createdAt: event.now,
        updatedAt: event.now,
      });
    prune();
  } else if (event.type === "remove") {
    for (const [id, record] of records) {
      if (record.sessionId === event.sessionId) records.delete(id);
    }
  } else if (event.type === "complete") {
    for (const id of event.childIds) {
      const record = records.get(id);
      if (record?.sessionId === event.sessionId)
        records.set(id, {
          ...record,
          handle: undefined,
          state: "terminal",
          updatedAt: event.now,
        });
    }
    prune();
  } else {
    let record = records.get(event.childId);
    if (event.type === "bind") {
      if (!record || record.sessionId !== event.sessionId || record.backend !== "native")
        return reject("unreserved");
      if (record.state === "terminal") return reject("terminal");
      if (record.handle && record.handle !== event.handle) return reject("owner");
      records.set(event.childId, {
        ...record,
        handle: event.handle,
        state: "active",
        updatedAt: event.now,
      });
    } else {
      if (!record) return reject("unknown");
      if (record.sessionId !== event.sessionId) return reject("ownership");
      if (event.type === "control" && record.backend !== "native") return reject("capability");
      if (record.state === "active" && record.handle && !event.active) {
        record = { ...record, handle: undefined, state: "terminal", updatedAt: event.now };
        records.set(event.childId, record);
      }
      if (event.type === "control") {
        if (record.state !== "active" || !record.handle || !event.stillActive)
          return reject("inactive");
        if (!event.waitForResponse && !event.canAccept) return reject("legacy");
      }
    }
  }
  return { state: next };
}
