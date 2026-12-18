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
