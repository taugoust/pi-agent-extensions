#!/usr/bin/env node
// Runs the Quint reference models and their differential tests, like a test suite.
//
//   nix run .#spec                      every model: model checks, then differential tests
//   nix run .#spec -- lifecycle         one model
//   nix run .#spec -- --model           model checks only (typecheck, scenarios, safety, ...)
//   nix run .#spec -- --diff            differential tests only (model traces vs real code)
//   nix run .#spec -- --sandbox         skip differential adapters that need tmux or Pi
//   nix run .#spec -- --out DIR         keep each suite's report in DIR/<model>/
//   nix run .#spec -- --long            many more, longer differential traces with a fresh seed
//   nix run .#spec -- --seed HEX        differential traces from this seed, to replay a failed run
//   nix run .#spec -- --sensitivity     plant known bugs in the real code and count the caught ones
//
// A model is a directory spec/<name>/ with a check.mjs. Its differential tests, if any, are
// spec/<name>/diff/run.mjs. Each suite prints its own results. The summary at the end lists
// every suite, and the exit code is nonzero if any of them failed.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const outDir = option("--out");
const seed = option("--seed");
const onlyModel = flag("--model");
const onlyDiff = flag("--diff");
const sandbox = flag("--sandbox");
const long = flag("--long");
const sensitivity = flag("--sensitivity");
const valued = new Set([outDir, seed].filter(Boolean));
const requested = args.filter((arg) => !arg.startsWith("--") && !valued.has(arg));

const models = readdirSync(here, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(here, entry.name, "check.mjs")))
  .map((entry) => entry.name)
  .sort();
const unknown = requested.filter((name) => !models.includes(name));
if (unknown.length) {
  console.error(`Unknown model: ${unknown.join(", ")}. Known: ${models.join(", ")}`);
  process.exit(2);
}
const selected = requested.length ? requested : models;

function run(label, script, extra) {
  console.log(`\n### ${label}`);
  const started = Date.now();
  const result = spawnSync(process.execPath, [script, ...extra], { stdio: "inherit" });
  const seconds = Math.round((Date.now() - started) / 1000);
  return { label, ok: result.status === 0, seconds };
}

const results = [];
if (sensitivity) {
  // Planted bugs only: each one runs the differential tests again, so this is the slow mode.
  const script = join(here, "lib", "sensitivity.mjs");
  for (const name of selected) {
    if (existsSync(join(here, name, "diff", "planted.json")))
      results.push(
        run(`${name}: sensitivity`, script, [
          name,
          ...(outDir ? ["--out", join(outDir, name)] : []),
          ...(sandbox ? ["--sandbox"] : []),
        ]),
      );
    const ownerSensitivity = join(here, name, "headless-owner-conformance/sensitivity.mjs");
    if (existsSync(ownerSensitivity))
      results.push(
        run(`${name}: headless owner sensitivity`, ownerSensitivity, [
          ...(outDir ? ["--out", join(outDir, name)] : []),
        ]),
      );
  }
}
for (const name of sensitivity ? [] : selected) {
  const report = outDir ? ["--out", join(outDir, name)] : [];
  if (!onlyDiff) results.push(run(`${name}: model`, join(here, name, "check.mjs"), report));
  const diff = join(here, name, "diff", "run.mjs");
  if (!onlyModel && existsSync(diff))
    results.push(
      run(`${name}: differential`, diff, [
        ...report,
        ...(sandbox ? ["--sandbox"] : []),
        ...(long ? ["--long"] : []),
        ...(seed ? ["--seed", seed] : []),
      ]),
    );
}

console.log("\n### Summary");
for (const result of results)
  console.log(`${result.ok ? "ok  " : "FAIL"} ${result.label} (${result.seconds}s)`);
const failed = results.filter((result) => !result.ok).length;
console.log(`${results.length - failed}/${results.length} suites passed`);
process.exit(failed ? 1 : 0);
