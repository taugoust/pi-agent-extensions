#!/usr/bin/env node
// Differential testing: replay model traces against the real harness and report mismatches.
//
//   node spec/job-store/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--out DIR] [--traces-dir DIR]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox)
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context)  returns { mismatches: [{ rule, step, move, detail }], covered: [move] }
//   teardown(context)       optional
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue
// or design change that explains it. An unlisted rule fails the run, and so does a rule listed
// with "unexplained": true. So does a listed rule that no trace hit any more, which usually
// means the code was fixed and the entry can go.
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, generateScenarios, steps } from "./trace.mjs";

const here = dirname(fileURLToPath(import.meta.url));

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

// Every adapter in this directory.
const ALL = readdirSync(here)
  .filter(
    (file) =>
      file.endsWith(".mjs") &&
      !["run.mjs", "trace.mjs", "actor.mjs", "runner-hook.mjs"].includes(file),
  )
  .map((file) => file.slice(0, -".mjs".length))
  .sort();
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "job-store-traces-")));
const sandbox = process.argv.includes("--sandbox");

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  // An adapter may ask for its own budget. The command line wins when it sets one.
  const traces = process.argv.includes("--traces") ? traceCount : (adapter.traces ?? traceCount);
  const steps_ = process.argv.includes("--steps") ? maxSteps : (adapter.maxSteps ?? maxSteps);
  const files = generate({
    dir: join(tracesRoot, name),
    traces,
    maxSteps: steps_,
    seed,
    step: adapter.step ?? "step",
  });
  if (adapter.scenarios)
    files.push(...generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }));
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  let replayed = 0;
  try {
    for (const file of files) {
      const result = await adapter.replay(steps(file), context);
      replayed++;
      for (const move of result.covered ?? []) covered.add(move);
      for (const mismatch of result.mismatches ?? []) {
        const entry = seen.get(mismatch.rule) ?? { count: 0, example: { file, ...mismatch } };
        entry.count++;
        seen.set(mismatch.rule, entry);
      }
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const known = expected.filter((entry) => entry.adapter === name);
  // A listed rule without an explanation still fails, so it can't hide a new bug.
  const unexpected = [...seen.keys()].filter(
    (rule) => !known.some((entry) => entry.rule === rule && !entry.unexplained),
  );
  const stale = known.filter((entry) => !seen.has(entry.rule)).map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
  };
  console.log(`== ${name}: ${replayed} traces, ${covered.size} moves covered`);
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label = why && !why.unexplained ? `expected (${why.issue ?? why.design})` : "UNEXPECTED";
    console.log(`  ${label} ${rule}: ${entry.count} traces`);
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  for (const rule of stale) console.log(`  STALE expected rule no longer seen: ${rule}`);
  if (unexpected.length || stale.length) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
