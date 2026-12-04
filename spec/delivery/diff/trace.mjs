// Model traces for differential testing.
//
// `generate` asks Quint for random traces. `generateScenarios` writes one trace per scenario
// test. `steps` turns one ITF trace into plain steps: the move name, what it acted on (the `arg`
// variable) and the model state after the move. Adapters replay those steps against the real
// code.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const modelDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Decode the ITF subset the delivery model uses.
//   integers  -> number
//   tuples    -> arrays
//   sets      -> arrays
//   maps      -> arrays of [key, value]
//   variants  -> the tag for a unit variant ("Waiting"), else { tag, value }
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

// The model state with maps turned into objects keyed by strings.
export function plainState(s) {
  const object = (entries) => Object.fromEntries(entries.map(([k, v]) => [String(k), v]));
  return {
    ...s,
    recs: object(s.recs),
    ups: object(s.ups),
    waits: object(s.waits),
    tokEpoch: object(s.tokEpoch),
  };
}

export function steps(file) {
  const trace = decode(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(
    ["s", "last", "arg"].every((v) => trace.vars.includes(v)),
    "Not a delivery trace",
  );
  return trace.states.map((state, index) => ({
    index,
    move: state.last,
    arg: state.arg,
    state: plainState(state.s),
    before: index > 0 ? plainState(trace.states[index - 1].s) : undefined,
  }));
}

function files(dir, result, what) {
  const found = readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort()
    .map((name) => join(dir, name));
  if (found.length === 0) throw new Error(`quint produced no ${what}:\n${result.output}`);
  return found;
}

// Quint takes a few seconds to start, so every adapter's traces are generated at once, a few
// processes at a time.
const QUINT_JOBS = Math.max(1, Math.min(8, availableParallelism() - 1));
let running = 0;
const waiting = [];
async function quint(args) {
  if (running >= QUINT_JOBS) await new Promise((resolve) => waiting.push(resolve));
  running++;
  try {
    return await new Promise((resolve) => {
      const child = spawn("quint", args, { cwd: modelDir, stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk) => (output = `${output}${chunk}`.slice(-8192)));
      child.on("close", (status) => resolve({ status, output }));
    });
  } finally {
    running--;
    waiting.shift()?.();
  }
}

// One trace per scenario test. Steps a scenario expects to be refused have the move "refused".
export async function generateScenarios({ dir }) {
  mkdirSync(dir, { recursive: true });
  const out = join(dir, "{test}_{seq}.itf.json");
  const result = await quint(["test", "scenarios.qnt", "--backend", "rust", "--out-itf", out]);
  return files(dir, result, "scenario traces");
}

// One trace that reaches the rare state a witness invariant describes. A witness must be
// violated, so Quint stops at the first state that violates it and writes the trace up to there.
// Resolves to undefined when no sample reached it.
export async function generateWitness({
  dir,
  invariant,
  step = "step",
  seed = "0x5eed",
  maxSteps = 40,
  samples = 20000,
}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${invariant}-${seed}.itf.json`);
  const result = await quint([
    "run",
    "delivery.qnt",
    "--mbt",
    "--step",
    step,
    "--invariant",
    invariant,
    "--max-samples",
    String(samples),
    "--max-steps",
    String(maxSteps),
    "--seed",
    seed,
    "--backend",
    "rust",
    "--out-itf",
    file,
  ]);
  const reached = /\[violation\]/.test(result.output);
  return reached && existsSync(file) ? file : undefined;
}

// Random traces from the model. `step` selects a focused step action, for example `hubStep`.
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
    "delivery.qnt",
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
  return files(dir, result, "traces");
}
