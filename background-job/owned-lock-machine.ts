/** Filesystem and process observations belong to the caller, never this machine. */
export type State = "free" | "candidate" | "held" | "stale" | "retired" | "released";
export type OwnerProof = {
  valid: boolean;
  machineId: string;
  ownerMachineId: string;
  hostname: string;
  ownerHostname: string;
  bootId: string;
  ownerBootId: string;
  pidNamespace: string;
  ownerPidNamespace: string;
  process: "same" | "different" | "absent" | "unknown";
};

/** Unknown identities and inconclusive process probes never establish death. */
export function ownerIsDead(proof: OwnerProof): boolean {
  if (!proof.valid || !proof.machineId || proof.machineId !== proof.ownerMachineId) return false;
  if (proof.hostname !== proof.ownerHostname || !proof.bootId) return false;
  if (proof.bootId !== proof.ownerBootId) return true;
  if (!proof.pidNamespace || proof.pidNamespace !== proof.ownerPidNamespace) return false;
  return proof.process === "different" || proof.process === "absent";
}

export type Event =
  | { type: "prepare" }
  | { type: "publish"; published: boolean; exactOwner: boolean }
  | { type: "assert"; exactOwner: boolean }
  | { type: "prove-dead"; dead: boolean; unchanged: boolean }
  | { type: "retire"; renamed: boolean }
  | { type: "release" };
export type Result = { accepted: true; state: State } | { accepted: false; state: State };

export function step(state: State, event: Event): Result {
  const next = (state: State): Result => ({ accepted: true, state });
  switch (event.type) {
    case "prepare":
      if (state === "free") return next("candidate");
      break;
    case "publish":
      if (state === "candidate")
        return next(event.published || event.exactOwner ? "held" : "candidate");
      break;
    case "assert":
      if (state === "held" && event.exactOwner) return next("held");
      break;
    case "prove-dead":
      if (state === "held" && event.dead && event.unchanged) return next("stale");
      break;
    case "retire":
      if ((state === "held" || state === "stale") && event.renamed) return next("retired");
      break;
    case "release":
      if (state === "retired" || state === "candidate") return next("released");
  }
  return { accepted: false, state };
}
