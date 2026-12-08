/** Pure native lease policy. Filesystem operations and process observations belong to the shell. */
export type Liveness = "alive" | "dead" | "unknown";
export type LeaseState = {
  phase: "unowned" | "candidate" | "foreign" | "stale" | "owned" | "observer";
  attempts: number;
};
export const unownedLease: LeaseState = { phase: "unowned", attempts: 0 };
export type LeaseFile = { name: string; contents: string };
export type LeaseEvent =
  | { type: "acquire" }
  | {
      type: "published";
      success: boolean;
      candidate: LeaseFile;
      published?: LeaseFile;
      missing: boolean;
    }
  | { type: "inspect"; format: "legacy" | "directory" | "unsafe"; liveness: Liveness }
  | { type: "retire"; expected: string; observed?: string }
  | { type: "release"; expected: string; observed?: string }
  | { type: "observe" }
  | {
      type: "held";
      lease?: { owner: string; contents: string };
      owner: string;
      currentOwner: string | undefined;
      observed?: string;
    }
  | { type: "forget-observer"; registered: unknown; released: unknown }
  | { type: "legacy-record"; record: any }
  | { type: "legacy-token"; expected: string; observed?: string }
  | { type: "wait"; acquired: boolean; localBusy: boolean; expired: boolean }
  | { type: "legacy-moved"; expected: string; observed: string }
  | { type: "directory"; directory: boolean; symbolic: boolean }
  | { type: "entries"; names: string[] }
  | {
      type: "identity";
      ownerKey: unknown;
      expectedOwnerKey: string;
      nonce: unknown;
      ownerFile: string;
    };
export type LeaseEffect =
  | "publish"
  | "acquired"
  | "retry"
  | "inspect"
  | "refuse"
  | "retire-legacy"
  | "retire-owner"
  | "release"
  | "observe"
  | "held"
  | "not-held"
  | "wait"
  | "timeout"
  | "restore-legacy"
  | "discard-legacy"
  | "snapshot"
  | "forget-observer"
  | "keep-observer"
  | "probe-legacy";
export type LeaseResult =
  | { accepted: true; state: LeaseState; effect: LeaseEffect }
  | { accepted: false; state: LeaseState; reason: string };
export function step(state: LeaseState, event: LeaseEvent): LeaseResult {
  const accept = (
    effect: LeaseEffect,
    phase = state.phase,
    attempts = state.attempts,
  ): LeaseResult => ({ accepted: true, state: { phase, attempts }, effect });
  const reject = (reason: string): LeaseResult => ({ accepted: false, state, reason });
  switch (event.type) {
    case "acquire":
      if (state.phase !== "unowned" && state.phase !== "stale") return reject("invalid acquire");
      return state.attempts < 4
        ? accept("publish", "candidate", state.attempts + 1)
        : accept("refuse");
    case "published":
      if (state.phase !== "candidate") return reject("no candidate");
      if (
        event.success ||
        (event.published?.name === event.candidate.name &&
          event.published?.contents === event.candidate.contents)
      )
        return accept("acquired", "owned");
      return event.missing ? accept("retry", "unowned") : accept("inspect", "foreign");
    case "inspect":
      if (state.phase !== "foreign") return reject("no foreign owner");
      if (event.format === "unsafe" || event.liveness !== "dead") return accept("refuse");
      return accept(event.format === "legacy" ? "retire-legacy" : "retire-owner", "stale");
    case "retire":
      if (state.phase !== "stale") return reject("no stale owner");
      return accept(event.observed === event.expected ? "retire-owner" : "retry");
    case "release":
      if (state.phase !== "owned" && state.phase !== "observer") return reject("not owned");
      return event.observed === event.expected
        ? accept("release", "unowned")
        : reject("Native owner lease changed");
    case "observe":
      return state.phase === "owned" ? accept("observe", "observer") : reject("not owned");
    case "held":
      return accept(
        event.lease &&
          event.lease.owner === event.owner &&
          event.currentOwner === event.owner &&
          event.observed === event.lease.contents
          ? "held"
          : "not-held",
      );
    case "forget-observer":
      return accept(event.registered === event.released ? "forget-observer" : "keep-observer");
    case "legacy-record":
      return accept(
        Number.isSafeInteger(event.record?.pid) && typeof event.record?.token === "string"
          ? "probe-legacy"
          : "refuse",
      );
    case "legacy-token":
      return accept(event.expected === event.observed ? "refuse" : "retire-legacy");
    case "wait":
      return accept(
        event.acquired || !event.localBusy ? "acquired" : event.expired ? "timeout" : "wait",
      );
    case "legacy-moved":
      return accept(event.observed === event.expected ? "discard-legacy" : "restore-legacy");
    case "directory":
      return event.directory && !event.symbolic
        ? accept("snapshot")
        : reject("Legacy or unsafe native owner lock. Refusing takeover");
    case "entries":
      return event.names.length === 1 && /^owner-[a-f0-9]{32}$/.test(event.names[0])
        ? accept("snapshot")
        : reject("Native owner lock is ambiguous. Refusing takeover");
    case "identity":
      return event.ownerKey === event.expectedOwnerKey &&
        event.nonce === event.ownerFile.slice("owner-".length)
        ? accept("snapshot")
        : reject("Native owner lock identity mismatch");
  }
}
