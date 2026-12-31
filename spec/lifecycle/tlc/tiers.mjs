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
  { issue: 618, class: "receipt-resume", tiers: ["regular"] },
]);
export function tierPlan(tier) {
  if (!["regular", "deep"].includes(tier)) throw new Error(`Unknown lifecycle tier: ${tier}`);
  const slices = configurations.filter((i) => (i === 5) === (tier === "deep"));
  const selectedPlants = plants.filter(([, slice]) => slices.includes(slice));
  const overlapPlants = selectedPlants.filter(([, slice]) => slice <= 4);
  return {
    tier,
    slices,
    plants: selectedPlants,
    overlapPlants,
    maxConcurrentEnginePairs: overlapPlants.length ? 2 : 1,
    classes: issueCoverage.filter((item) => item.tiers.includes(tier)).map((item) => item.class),
    notice: tier === "regular",
    // CPU-second budget for each process of a step, about four times the largest measured step.
    // Deep engines get six cores for the old 1200-second cap. See the README for the measurements.
    cpuSeconds: { tests: 240, product: 60, compile: 150, engine: tier === "deep" ? 7200 : 120 },
    // The Java temporal pass over the complete 26,493-state slice-12 graph uses about 70 s.
    engineCpuOverrides: tier === "regular" ? [{ slice: 12, mode: "watch", seconds: 300 }] : [],
  };
}

export function engineCpuSecondsFor(tier, slice, mode) {
  const plan = tierPlan(tier);
  return (
    plan.engineCpuOverrides.find((entry) => entry.slice === slice && entry.mode === mode)
      ?.seconds ?? plan.cpuSeconds.engine
  );
}
