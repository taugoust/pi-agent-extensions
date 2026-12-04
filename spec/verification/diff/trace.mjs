// Model traces for differential testing.
//
// `generate` asks Quint for random traces with model-based-testing metadata. `steps` turns one
// ITF trace into plain steps: the move name, the values the model picked for it, and the model
// state before and after the move. Adapters replay those steps against the real code.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const modelDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Decode the ITF subset the verification model uses.
//   integers  -> number
//   tuples    -> arrays
//   sets      -> arrays
//   lists     -> arrays
//   maps      -> arrays of [key, value]
//   variants  -> the tag for a unit variant ("VPassed"), else { tag, value }
export function decode(value) {
  if (Array.isArray(value)) return value.map(decode);
  if (!value || typeof value !== "object") return value;
  if (Object.hasOwn(value, "#bigint")) {
    const number = Number(value["#bigint"]);
    assert.ok(Number.isSafeInteger(number), "ITF integer exceeds JavaScript precision");
    return number;
  }
  if (Object.hasOwn(value, "#tup")) return value["#tup"].map(decode);
  if (Object.hasOwn(value, "#set")) return value["#set"].map(decode);
  if (Object.hasOwn(value, "#map")) return value["#map"].map(([k, v]) => [decode(k), decode(v)]);
  if (Object.hasOwn(value, "tag") && Object.hasOwn(value, "value")) {
    const inner = decode(value.value);
    const unit = Array.isArray(inner) && inner.length === 0;
    return unit ? value.tag : { tag: value.tag, value: inner };
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "#meta")
      .map(([key, item]) => [key, decode(item)]),
  );
}

// "1:0" for the job of gate 0 in record 1.
export const jobKey = ([n, g]) => `${n}:${g}`;

// The model state with the job map turned into an object keyed by strings.
export function plainState(s) {
  return { ...s, jobs: Object.fromEntries(s.jobs.map(([k, v]) => [jobKey(k), v])) };
}

// Picks are Option values. Keep only the ones this move used.
function picks(raw) {
  const result = {};
  for (const [name, option] of Object.entries(raw ?? {})) {
    if (option === "None") continue;
    if (option && option.tag === "Some") result[name] = option.value;
  }
  return result;
}

export function steps(file) {
  const trace = decode(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(trace.vars.includes("s") && trace.vars.includes("last"), "Not a verification trace");
  return trace.states.map((state, index) => ({
    index,
    move: state.last,
    picks: picks(state["mbt::nondetPicks"]),
    state: plainState(state.s),
    before: index > 0 ? plainState(trace.states[index - 1].s) : undefined,
  }));
}

function quint(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("quint", args, { cwd: modelDir });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, output }));
  });
}

function itfFiles(dir) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort()
    .map((name) => join(dir, name));
}

// Random traces from the model. `step` selects a focused step action, for example `calmStep`.
export async function generate({
  dir,
  traces = 50,
  maxSteps = 40,
  seed = "0x5eed",
  step = "step",
}) {
  mkdirSync(dir, { recursive: true });
  const result = await quint([
    "run",
    "verification.qnt",
    "--mbt",
    "--step",
    step,
    "--max-samples",
    String(traces),
    "--n-traces",
    String(traces),
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--backend",
    "rust",
    "--out-itf",
    join(dir, "trace{seq}.itf.json"),
  ]);
  const files = itfFiles(dir);
  if (files.length === 0) throw new Error(`quint produced no traces:\n${result.output}`);
  return files;
}

// A trace that reaches the state a witness rules out. A witness is an invariant that must be
// violated, so Quint stops at the first state that violates it and writes the trace there.
// `reached` says whether a sample got there.
export async function generateWitness({ dir, invariant, step = "step", maxSteps = 40, seed }) {
  mkdirSync(dir, { recursive: true });
  const result = await quint([
    "run",
    "verification.qnt",
    "--mbt",
    "--step",
    step,
    "--invariant",
    invariant,
    "--max-samples",
    "20000",
    // Many witnesses generate at once, so each takes one thread.
    "--n-threads",
    "1",
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--backend",
    "rust",
    "--out-itf",
    join(dir, "trace{seq}.itf.json"),
  ]);
  const reached = result.output.includes("[violation]");
  return { files: reached ? itfFiles(dir) : [], reached };
}

// One trace per scenario test. Scenario moves take no nondeterministic picks, so an adapter must
// read what changed from the states before and after each step.
export async function generateScenarios({ dir }) {
  mkdirSync(dir, { recursive: true });
  const result = await quint([
    "test",
    "scenarios.qnt",
    "--backend",
    "rust",
    "--out-itf",
    join(dir, "{test}_{seq}.itf.json"),
  ]);
  const files = itfFiles(dir);
  if (files.length === 0) throw new Error(`quint produced no scenario traces:\n${result.output}`);
  return files;
}
