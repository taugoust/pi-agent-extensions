// Coverage is partitioned, not reduced. Deep is explicitly opt-in, outside flake checks.
export const configurations = Object.freeze(Array.from({ length: 13 }, (_, i) => i));
export const plants = Object.freeze(
  [
    ["receipt", 1, "graph"],
    ["batch", 2, "graph"],
    ["start-intent", 0, "graph"],
    ["notifications", 3, "notice"],
    ["retention-release", 4, "graph"],
    ["retention-report", 4, "graph"],
    ["force-stop", 1, "graph"],
    ["pending-cancel", 7, "graph"],
    ["orphan-watch", 12, "graph"],
  ].map(Object.freeze),
);
export const issueCoverage = Object.freeze([
  { issue: 622, class: "unallocated-intent", tiers: ["regular"] },
  { issue: 305, class: "hung-live-worker", tiers: ["regular", "deep"] },
  { issue: 626, class: "pending-descendant-control", tiers: ["regular"] },
  { issue: 628, class: "terminal-goal-orphan-watch", tiers: ["regular"] },
  { issue: 618, class: "receipt-resume", tiers: ["regular"] },
  { issue: 619, class: "stale-batch-reap", tiers: ["regular"] },
  { issue: 573, class: "same-content-notifications", tiers: ["regular"] },
]);
export function tierPlan(tier) {
  if (!["regular", "deep"].includes(tier)) throw new Error(`Unknown lifecycle tier: ${tier}`);
  const slices = configurations.filter((i) => (i === 5) === (tier === "deep"));
  return {
    tier,
    slices,
    plants: plants.filter(([, slice]) => slices.includes(slice)),
    classes: issueCoverage.filter((item) => item.tiers.includes(tier)).map((item) => item.class),
    notice: tier === "regular",
    engineSeconds: tier === "deep" ? 1200 : 30,
    // Deep has six independent paired-engine runs: graph/watch/RPC, main/reference.
    deadlineSeconds: tier === "deep" ? 7470 : 360,
    outerSeconds: tier === "deep" ? 7500 : 390,
  };
}
