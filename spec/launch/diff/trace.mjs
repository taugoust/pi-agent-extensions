// Model traces for differential testing.
//
// `generate` asks Quint for random traces with model-based-testing metadata,
// `generateScenarios` for one trace per scenario test, and `generateWitnesses` for traces
// that end in the rare state a witness describes. `steps` turns one ITF trace into plain
// steps: the move name, the attempt it acted on, and the model state before and after it.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const modelDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// Decode the ITF subset the launch model uses.
//   integers  -> number
//   maps      -> arrays of [key, value]
//   variants  -> the tag for a unit variant ("RecFailed")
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

// The model state with the attempt map turned into an object keyed by attempt number.
export const plainState = (s) => ({ ...s, atts: Object.fromEntries(s.atts) });

export function steps(file) {
  const trace = decode(JSON.parse(readFileSync(file, "utf8")));
  assert.ok(trace.vars.includes("s") && trace.vars.includes("last"), "Not a launch trace");
  return trace.states.map((state, index) => ({
    index,
    move: state.last,
    arg: state.arg,
    state: plainState(state.s),
    before: index > 0 ? plainState(trace.states[index - 1].s) : undefined,
  }));
}

function itfFiles(dir, result, what) {
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".itf.json"))
    .sort()
    .map((name) => join(dir, name));
  if (files.length === 0)
    throw new Error(`quint produced no ${what}:\n${result.stdout}\n${result.stderr}`);
  return files;
}

// One trace per scenario test.
export function generateScenarios({ dir, match }) {
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(
    "quint",
    [
      "test",
      "scenarios.qnt",
      ...(match ? ["--match", match] : []),
      "--backend",
      "rust",
      "--out-itf",
      join(dir, "{test}_{seq}.itf.json"),
    ],
    { cwd: modelDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return itfFiles(dir, result, "scenario traces");
}

// The arguments of one `quint run` that writes its traces to dir.
function runArgs({ dir, samples, traces, maxSteps, seed, invariant }) {
  mkdirSync(dir, { recursive: true });
  const args = ["run", "machine.qnt", "--mbt", "--step", "step"];
  args.push("--max-samples", String(samples), "--n-traces", String(traces));
  args.push("--max-steps", String(maxSteps), "--seed", seed, "--backend", "rust");
  if (invariant) args.push("--invariant", invariant);
  args.push("--out-itf", join(dir, "trace{seq}.itf.json"));
  return args;
}

// Random traces from the model.
export function generate({ dir, traces = 40, maxSteps = 30, seed = "0x5eed" }) {
  const args = runArgs({ dir, samples: traces, traces, maxSteps, seed });
  const result = spawnSync("quint", args, {
    cwd: modelDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return itfFiles(dir, result, "traces");
}

// The witness invariants of machine.qnt. Each names a state that must be reachable.
export function witnessNames() {
  const text = readFileSync(join(modelDir, "machine.qnt"), "utf8");
  return [...text.matchAll(/^\s*val (w_\w+)/gm)].map((match) => match[1]);
}

// Runs quint without blocking, so the witness runs can share the machine.
function quintRunAsync(options) {
  const args = runArgs(options);
  return new Promise((resolve) => {
    const child = spawn("quint", args, { cwd: modelDir, stdio: ["ignore", "pipe", "pipe"] });
    const result = { stdout: "", stderr: "" };
    child.stdout.on("data", (bytes) => (result.stdout += bytes));
    child.stderr.on("data", (bytes) => (result.stderr += bytes));
    child.on("close", () => resolve(result));
  });
}

// One trace per witness and seed, each ending in the first state that violates the witness.
// Uniform random moves rarely reach these states, so replaying them tests deeper.
export async function generateWitnesses({ dir, seeds = 1, maxSteps = 40, seed = "0x5eed" }) {
  const base = BigInt(seed);
  const jobs = [];
  for (const witness of witnessNames()) {
    for (let index = 0; index < seeds; index++) {
      const out = join(dir, `${witness}-${index}`);
      const shifted = `0x${(base + BigInt(index) * 7919n).toString(16)}`;
      const options = { dir: out, samples: 20000, traces: 1, maxSteps, seed: shifted };
      jobs.push({ out, witness, options: { ...options, invariant: witness } });
    }
  }
  const files = [];
  const parallel = 6;
  for (let start = 0; start < jobs.length; start += parallel) {
    const batch = jobs.slice(start, start + parallel);
    const results = await Promise.all(batch.map((job) => quintRunAsync(job.options)));
    batch.forEach((job, index) =>
      files.push(...itfFiles(job.out, results[index], `traces for ${job.witness}`)),
    );
  }
  return files;
}
