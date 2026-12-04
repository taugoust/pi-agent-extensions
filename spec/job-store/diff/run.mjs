#!/usr/bin/env node
// Differential testing: replay model traces against the real harness and report mismatches.
//
//   node spec/job-store/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   witnesses   optional list of witness invariants. Quint writes a trace that violates each
//               one, so the trace reaches that rare state. They are replayed too
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox)
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context)  returns { mismatches: [{ rule, step, move, detail, known,
//               replayedAfter }], covered: [move], cut } where cut says why the trace had to
//               end early, at a move the test can't reproduce
//   teardown(context)       optional
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue
// or design change that explains it. An unlisted rule fails the run, and so does a rule listed
// with "unexplained": true. So does a listed rule that no trace hit any more, which usually
// means the code was fixed and the entry can go, unless the entry is "optional": a race the
// test can't steer, or a known bug the default seed doesn't reach with this adapter. A trace
// goes on after a known mismatch, so one frequent bug doesn't hide the rest of the trace.
//
// --long replays 10 times the traces, each half as long again, and more witness traces, from a
// fresh random seed. It prints the seed, so `--seed` replays a failure. A random seed may miss
// a known rule, so with --long or a non-default --seed a stale rule is only a warning.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, generateScenarios, generateWitness, steps } from "./trace.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED = "0x5eed";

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
const long = process.argv.includes("--long");
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const randomSeed = `0x${randomBytes(4).toString("hex")}`;
const seed = option("--seed", long ? randomSeed : DEFAULT_SEED);
// With another seed a known rule may simply not come up. Then stale is only a warning.
const strictStale = !long && seed === DEFAULT_SEED;
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "job-store-traces-")));
const sandbox = process.argv.includes("--sandbox");
// Witness traces per witness invariant, each from its own seed.
const witnessSeeds = long ? 5 : 1;
const WITNESS_JOBS = Math.max(1, Math.min(8, availableParallelism() - 1));

console.log(`seed ${seed}${long ? " (--long)" : ""}`);
const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, long, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

// A seed for the n-th witness trace, derived from the run's seed so a run replays exactly.
const witnessSeed = (n) => `0x${((Number(seed) + 7919 * (n + 1)) >>> 0).toString(16)}`;

// Quint takes a few seconds to start, so witness traces are generated a few at a time.
async function witnessTraces(adapter, name) {
  const jobs = [];
  let n = 0;
  for (const invariant of adapter.witnesses ?? [])
    for (let k = 0; k < witnessSeeds; k++) jobs.push({ invariant, seed: witnessSeed(n++) });
  const files = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const index = next++;
      const { invariant, seed: witness } = jobs[index];
      files[index] = await generateWitness({
        dir: join(tracesRoot, `${name}-witnesses`),
        invariant,
        step: adapter.step ?? "step",
        seed: witness,
      });
      if (!files[index]) console.log(`  no trace for witness ${invariant} (seed ${witness})`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(WITNESS_JOBS, jobs.length) }, worker));
  return files.filter(Boolean);
}

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  // An adapter may ask for its own budget. The command line wins when it sets one.
  let traces = process.argv.includes("--traces") ? traceCount : (adapter.traces ?? traceCount);
  let steps_ = process.argv.includes("--steps") ? maxSteps : (adapter.maxSteps ?? maxSteps);
  if (long) {
    traces *= 10;
    steps_ = Math.round(steps_ * 1.5);
  }
  const files = generate({
    dir: join(tracesRoot, name),
    traces,
    maxSteps: steps_,
    seed,
    step: adapter.step ?? "step",
  });
  const witnessed = await witnessTraces(adapter, name);
  files.push(...witnessed);
  if (adapter.scenarios)
    files.push(...generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }));
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  const cuts = new Map();
  let replayed = 0;
  try {
    for (const file of files) {
      const result = await adapter.replay(steps(file), context);
      replayed++;
      for (const move of result.covered ?? []) covered.add(move);
      if (result.cut) cuts.set(result.cut, (cuts.get(result.cut) ?? 0) + 1);
      const hit = new Set();
      for (const mismatch of result.mismatches ?? []) {
        const entry = seen.get(mismatch.rule) ?? {
          count: 0,
          replayedAfter: 0,
          example: { file, ...mismatch },
        };
        if (!hit.has(mismatch.rule)) entry.count++;
        hit.add(mismatch.rule);
        entry.replayedAfter += mismatch.replayedAfter ?? 0;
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
  // An optional rule need not come up in every run: a race the test can't steer, or a known bug
  // that only other seeds reach with this adapter.
  const stale = known
    .filter((entry) => !entry.optional && !seen.has(entry.rule))
    .map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    witnesses: witnessed.length,
    cut: Object.fromEntries(cuts),
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale: strictStale ? stale : [],
    ...(strictStale ? {} : { notSeen: stale }),
  };
  console.log(
    `== ${name}: ${replayed} traces (${witnessed.length} from witnesses), ` +
      `${covered.size} moves covered`,
  );
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label =
      why && !why.unexplained ? `expected (${why.issue ?? why.bug ?? why.design})` : "UNEXPECTED";
    console.log(
      `  ${label} ${rule}: ${entry.count} traces, ${entry.replayedAfter} steps replayed after it`,
    );
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  for (const [why, count] of cuts) console.log(`  ${count} traces cut short: ${why}`);
  for (const rule of stale) {
    if (strictStale) console.log(`  STALE expected rule no longer seen: ${rule}`);
    else console.log(`  warning: expected rule not seen with this seed: ${rule}`);
  }
  if (unexpected.length || (strictStale && stale.length)) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
