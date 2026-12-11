// Differential check for positive process-death evidence in worker job cleanup.
export const name = "job-cleanup";
export const sandbox = true;
export const traces = 1;
export const maxSteps = 1;
export const scenarios = false;

export async function setup() {
  const { initial, step } = await import("../../../shared/worker-job-cleanup-machine.ts");
  return { initial, step };
}

export async function replay(_steps, context) {
  const record = {
    metadata: { id: "j1", sessionId: "worker", ownerPid: 42, ownerToken: "owner-start-token" },
    status: "completed",
    result: { status: "completed" },
  };
  const mismatches = [];
  for (const owner of ["live", "absent", "unknown", "dead"]) {
    const result = context.step(context.initial("session", "worker"), {
      type: "inventory",
      mode: "dead",
      records: [record],
      owners: { j1: owner },
    });
    if (result.accepted !== (owner === "dead"))
      mismatches.push({ rule: "dead-cleanup-inventory-owner-proof", detail: { owner } });
  }
  const preflight = context.step(context.initial("session", "worker"), {
    type: "inventory",
    mode: "dead",
    records: [record],
    owners: { j1: "dead" },
  });
  for (const owner of ["live", "absent", "unknown", "dead"]) {
    const result = context.step(preflight.state, { type: "dead-record", record, owner });
    if (result.accepted !== (owner === "dead"))
      mismatches.push({ rule: "dead-cleanup-locked-owner-proof", detail: { owner } });
  }
  return {
    mismatches,
    covered: ["dead-cleanup-inventory-owner-proof", "dead-cleanup-locked-owner-proof"],
  };
}
