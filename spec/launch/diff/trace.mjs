// Model traces for differential testing.
//
// `generate` asks Quint for random traces with model-based-testing metadata, and
// `generateScenarios` for one trace per scenario test. `steps` turns one ITF trace into plain
// steps: the move name, the attempt it acted on, and the model state before and after it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
export function generateScenarios({ dir }) {
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(
    "quint",
    ["test", "scenarios.qnt", "--backend", "rust", "--out-itf", join(dir, "{test}_{seq}.itf.json")],
    { cwd: modelDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return itfFiles(dir, result, "scenario traces");
}

// Random traces from the model.
export function generate({ dir, traces = 40, maxSteps = 30, seed = "0x5eed", step = "step" }) {
  mkdirSync(dir, { recursive: true });
  const result = spawnSync(
    "quint",
    [
      "run",
      "machine.qnt",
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
    ],
    { cwd: modelDir, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  return itfFiles(dir, result, "traces");
}
