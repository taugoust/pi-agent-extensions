// Differential check for authoritative terminal publication reconciliation.
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

export const name = "publication";
export const sandbox = true;
export const traces = 1;
export const maxSteps = 1;
export const scenarios = false;

export async function setup() {
  const repo = join(dirname(fileURLToPath(import.meta.url)), "../../..");
  const { step } = await import(join(repo, "background-job/execution-machine.mjs"));
  return { step, checked: false };
}

export async function replay(_steps, context) {
  if (context.checked) return { mismatches: [], covered: [] };
  context.checked = true;
  const mismatches = [];
  const exercise = (label, metadata, event) => {
    let state = context.step(
      { status: "empty" },
      { type: "restore", record: { metadata }, reconcile: true },
    ).state;
    state = context.step(state, event).state;
    if (!state.candidate) throw new Error(`${label} did not propose a terminal result`);
    for (const status of ["completed", "failed", "cancelled"]) {
      const winner = { status };
      const result = context.step(state, { type: "published", winner });
      if (result.rejected || result.state.status !== status || result.state.result !== winner)
        mismatches.push({ rule: "terminal-publication-winner", detail: { label, status } });
    }
    if (!context.step(state, { type: "published" }).rejected)
      mismatches.push({ rule: "terminal-publication-requires-winner", detail: { label } });
  };
  exercise("startup-owner", {}, { type: "owner", expired: true, alive: false });
  exercise(
    "observed-process",
    { observed: { pid: 12, startToken: "exact" } },
    {
      type: "process",
      alive: false,
    },
  );
  return {
    mismatches,
    covered: ["startup-publication-winner", "observed-publication-winner"],
  };
}
