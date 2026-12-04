#!/usr/bin/env node
// Differential testing: replay model traces against the real harness and report mismatches.
//
//   node spec/verification/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   witnesses   optional [[invariant, { step, maxSteps, long }]]. Each witness is an invariant
//               the model must violate, so a trace that violates it reaches a rare state. One
//               seed per witness is replayed, ten with --long. `long` witnesses only run then.
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox)
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context, { known, listed, source })  returns
//               { mismatches: [{ rule, step, move, detail, known }], covered: [move],
//                 afterKnown: { rule: steps replayed after that known mismatch },
//                 avoided: [rule] }
//               `known` is the set of rules listed for the adapter in expected.json. A replay
//               keeps going past a known mismatch and stops at the first unknown one. `listed`
//               holds the rules of every adapter. `source` is "random", "scenario" or
//               "witness". Outside scenarios an adapter may avoid a listed mismatch that would
//               end the trace, and returns the rule in `avoided`.
//   teardown(context)       optional
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue
// or design change that explains it. An unlisted rule fails the run. So does a listed rule that
// no trace hit any more, which usually means the code was fixed and the entry can go.
//
// --long replays ten times the traces, twice as long, and more witness seeds, from a fresh
// random seed that it prints first. A random seed may miss a known rule, so with --long or a
// seed other than the default a stale rule is only a warning.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  .filter((file) => file.endsWith(".mjs") && !["run.mjs", "trace.mjs"].includes(file))
  .map((file) => file.slice(0, -".mjs".length))
  .sort();
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const long = process.argv.includes("--long");
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const seed = option("--seed", long ? `0x${randomBytes(6).toString("hex")}` : DEFAULT_SEED);
const strictStale = !long && seed === DEFAULT_SEED;
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "verification-traces-")));
const sandbox = process.argv.includes("--sandbox");
const witnessSeeds = long ? 10 : 1;

console.log(`seed ${seed}${long ? " (long run)" : ""}`);
if (seed !== DEFAULT_SEED)
  console.log(
    `  rerun with: node spec/verification/diff/run.mjs --seed ${seed}${long ? " --long" : ""}`,
  );

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const listedRules = new Set(expected.map((entry) => entry.rule));
const report = { seed, long, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

// A seed for the nth trace of a witness, derived from the run seed so a rerun replays it. Quint
// returns the same trace for nearby seeds, so the seeds are hashed apart.
const derivedSeed = (invariant, n) =>
  `0x${createHash("sha256").update(`${seed}:${invariant}:${n}`).digest("hex").slice(0, 12)}`;

// Generate every adapter's traces at once. Quint runs in parallel, the replays don't.
async function tracesFor(name, adapter) {
  const scale = long ? 10 : 1;
  const traces =
    (process.argv.includes("--traces") ? traceCount : (adapter.traces ?? traceCount)) * scale;
  const steps_ =
    (process.argv.includes("--steps") ? maxSteps : (adapter.maxSteps ?? maxSteps)) * (long ? 2 : 1);
  const jobs = [
    generate({
      dir: join(tracesRoot, name),
      traces,
      maxSteps: steps_,
      seed,
      step: adapter.step ?? "step",
    }),
  ];
  if (adapter.scenarios)
    jobs.push(generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }));
  const witnesses = [];
  for (const [invariant, options] of adapter.witnesses ?? []) {
    if (options.long && !long) continue;
    for (let n = 0; n < witnessSeeds; n++)
      witnesses.push(
        generateWitness({
          dir: join(tracesRoot, `${name}-${invariant}-${n}`),
          invariant,
          step: options.step ?? "step",
          maxSteps: (options.maxSteps ?? 40) * (long ? 2 : 1),
          seed: derivedSeed(invariant, n),
        }).then((result) => ({ invariant, ...result })),
      );
  }
  const [random, scenarios = []] = await Promise.all(jobs);
  const reachedWitnesses = await Promise.all(witnesses);
  const unreached = [
    ...new Set(reachedWitnesses.filter((w) => !w.reached).map((w) => w.invariant)),
  ].filter((invariant) => !reachedWitnesses.some((w) => w.reached && w.invariant === invariant));
  const source = (kind) => (file) => ({ file, source: kind });
  return {
    files: [
      ...random.map(source("random")),
      ...scenarios.map(source("scenario")),
      ...reachedWitnesses.flatMap((w) => w.files).map(source("witness")),
    ],
    witnessTraces: reachedWitnesses.reduce((sum, w) => sum + w.files.length, 0),
    unreached,
  };
}

const begin = performance.now();
const loaded = [];
for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  loaded.push({ name, adapter, traces: tracesFor(name, adapter) });
}

for (const { name, adapter, traces } of loaded) {
  // Adapters may move Date.now, so time with the monotonic clock.
  const { files, witnessTraces, unreached } = await traces;
  const started = performance.now();
  const known = expected.filter((entry) => entry.adapter === name);
  const knownRules = new Set(known.map((entry) => entry.rule));
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  const avoided = {};
  let replayed = 0;
  try {
    for (const { file, source } of files) {
      let result;
      try {
        result = await adapter.replay(steps(file), context, {
          known: knownRules,
          listed: listedRules,
          source,
        });
      } catch (error) {
        // The real code threw where no step expects it. That is a mismatch like any other.
        result = { mismatches: [{ rule: "replay/threw", detail: String(error).slice(0, 600) }] };
      }
      replayed++;
      for (const move of result.covered ?? []) covered.add(move);
      const rulesHere = new Set();
      for (const mismatch of result.mismatches ?? []) {
        const entry = seen.get(mismatch.rule) ?? {
          count: 0,
          replayedAfter: 0,
          example: { file, ...mismatch },
        };
        if (!rulesHere.has(mismatch.rule)) entry.count++;
        rulesHere.add(mismatch.rule);
        seen.set(mismatch.rule, entry);
      }
      for (const [rule, after] of Object.entries(result.afterKnown ?? {}))
        if (seen.has(rule)) seen.get(rule).replayedAfter += after;
      for (const rule of result.avoided ?? []) avoided[rule] = (avoided[rule] ?? 0) + 1;
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const unexpected = [...seen.keys()].filter((rule) => !knownRules.has(rule));
  const stale = known.filter((entry) => !seen.has(entry.rule)).map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    witnessTraces,
    unreachedWitnesses: unreached,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    avoided,
    unexpected,
    stale,
  };
  const witnessNote = witnessTraces ? `, ${witnessTraces} of them witness traces` : "";
  const seconds = (from) => ((performance.now() - from) / 1000).toFixed(1);
  console.log(
    `== ${name}: ${replayed} traces${witnessNote}, ${covered.size} moves covered ` +
      `(traces ready after ${seconds(begin)}s, replayed in ${seconds(started)}s)`,
  );
  for (const invariant of unreached) console.log(`  witness not reached: ${invariant}`);
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label = why ? `expected (${why.issue ?? why.bug ?? why.design})` : "UNEXPECTED";
    const after = why ? `, ${entry.replayedAfter} steps replayed after it` : "";
    console.log(`  ${label} ${rule}: ${entry.count} traces${after}`);
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  for (const [rule, count] of Object.entries(avoided))
    console.log(`  avoided ${rule} in ${count} traces to replay past it`);
  for (const rule of stale)
    console.log(`  ${strictStale ? "STALE" : "warning, not seen"} expected rule: ${rule}`);
  if (unexpected.length || (strictStale && stale.length)) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
