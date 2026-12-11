#!/usr/bin/env node
// Differential testing: replay model traces against the real harness and report mismatches.
//
//   node spec/lifecycle/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//
// Each adapter (diff/<name>.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true or { file, state, moveField } to replay deterministic scenario traces
//   scenarioOnly true to skip random traces when scenarios carry the focused model
//   witnesses   optional list of { invariant, step, traces }. Each witness is an invariant that
//               some run violates, so `quint run --invariant` writes traces that end in its rare
//               state. They are replayed like the random traces
//   focused     optional list of { step, traces, maxSteps }: more random traces from another
//               focused step action, which spends them on one rare kind of move
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox)
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context, { known })  returns { mismatches: [{ rule, step, move, detail }],
//               covered: [move], lastStep }. `known` holds the rules listed in expected.json for
//               the adapter. A trace goes on past a known mismatch: the adapter resyncs or masks
//               what diverged and keeps comparing the rest. An unknown mismatch ends the trace.
//               lastStep is the index of the last step it replayed
//   teardown(context)       optional
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue
// or design change that explains it. An unlisted rule fails the run. So does a listed rule that
// no trace hit any more, which usually means the code was fixed and the entry can go, unless the
// entry is "optional": a consequence of another known bug that only some traces reach. With
// --long or a seed of your own, a known rule may simply not come up, so that is only a warning.
//
// --long runs ten times the traces, twice as long, from a fresh random seed. The seed is printed
// first, so a failure can be replayed with --long --seed HEX.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, generateScenarios, generateWitness, scenarioSteps, steps } from "./trace.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED = "0x5eed";
const LONG_TRACES = 10;
const LONG_STEPS = 2;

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
const randomSeed = () => `0x${randomBytes(6).toString("hex")}`;
const seed = option("--seed", long ? randomSeed() : DEFAULT_SEED);
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "lifecycle-traces-")));
const sandbox = process.argv.includes("--sandbox");
// A known rule may not come up with another seed or budget. Then a stale rule is a warning.
const staleIsWarning = long || seed !== DEFAULT_SEED;

console.log(`seed ${seed}${long ? " (long run, replay with --long --seed)" : ""}`);

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, long, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

// The budget of one adapter. The command line wins when it sets one.
function budget(adapter) {
  const traces = process.argv.includes("--traces")
    ? traceCount
    : (adapter.traces ?? traceCount) * (long ? LONG_TRACES : 1);
  const steps_ = process.argv.includes("--steps")
    ? maxSteps
    : (adapter.maxSteps ?? maxSteps) * (long ? LONG_STEPS : 1);
  return { traces, steps: steps_ };
}

// Random traces, then scenario, focused and witness traces, each file tagged with its kind.
// All Quint runs of an adapter start at once.
async function traceFiles(name, adapter) {
  const { traces, steps: steps_ } = budget(adapter);
  const tagged = (kind) => (files) => files.map((file) => ({ file, kind }));
  const random = adapter.scenarioOnly
    ? Promise.resolve([])
    : generate({
        dir: join(tracesRoot, name),
        traces,
        maxSteps: steps_,
        seed,
        step: adapter.step ?? "step",
      }).then(tagged("random"));
  const scenarioSpec = adapter.scenarios;
  const scenarios = scenarioSpec
    ? generateScenarios({
        dir: join(tracesRoot, `${name}-scenarios`),
        file: typeof scenarioSpec === "object" ? scenarioSpec.file : undefined,
      }).then(tagged("scenario"))
    : Promise.resolve([]);
  const focused = (adapter.focused ?? []).map((focus) =>
    generate({
      dir: join(tracesRoot, `${name}-${focus.step}`),
      traces: (focus.traces ?? 2) * (long ? LONG_TRACES : 1),
      maxSteps: (focus.maxSteps ?? steps_) * (long ? LONG_STEPS : 1),
      seed,
      step: focus.step,
    }).then(tagged(focus.step)),
  );
  const witnesses = (adapter.witnesses ?? []).map((witness) =>
    generateWitness({
      dir: join(tracesRoot, `${name}-${witness.invariant}`),
      invariant: witness.invariant,
      step: witness.step ?? adapter.step ?? "step",
      traces: (witness.traces ?? 2) * (long ? LONG_TRACES : 1),
      maxSteps: witness.maxSteps ?? steps_,
      samples: witness.samples,
      seed,
    }).then(tagged(witness.invariant)),
  );
  const [plain, stories, ...extra] = await Promise.all([
    random,
    scenarios,
    ...focused,
    ...witnesses,
  ]);
  const found = extra.slice(focused.length);
  const unreached = (adapter.witnesses ?? [])
    .filter((_, index) => found[index].length === 0)
    .map((witness) => witness.invariant);
  return { files: [plain, stories, ...extra].flat(), unreached };
}

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  const started = Date.now();
  const known = expected.filter((entry) => entry.adapter === name);
  const knownRules = new Set(known.map((entry) => entry.rule));
  const { files, unreached } = await traceFiles(name, adapter);
  const context = adapter.setup ? await adapter.setup() : undefined;
  // rule -> { traces, stepsAfter, example }
  const seen = new Map();
  const covered = new Set();
  const kinds = {};
  let replayed = 0;
  try {
    for (const { file, kind } of files) {
      const scenarioSpec = adapter.scenarios;
      const traceSteps =
        kind === "scenario" && typeof scenarioSpec === "object" && scenarioSpec.state
          ? scenarioSteps(file, scenarioSpec.state, scenarioSpec.moveField)
          : steps(file);
      const result = await adapter.replay(traceSteps, context, { known: knownRules });
      replayed++;
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      for (const move of result.covered ?? []) covered.add(move);
      const inTrace = new Set();
      for (const mismatch of result.mismatches ?? []) {
        const entry = seen.get(mismatch.rule) ?? {
          traces: 0,
          stepsAfter: 0,
          example: { file, ...mismatch },
        };
        if (!inTrace.has(mismatch.rule)) {
          entry.traces++;
          // Steps replayed after this rule's first mismatch in the trace.
          if (knownRules.has(mismatch.rule) && result.lastStep !== undefined)
            entry.stepsAfter += Math.max(0, result.lastStep - mismatch.step);
        }
        inTrace.add(mismatch.rule);
        seen.set(mismatch.rule, entry);
      }
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const unexpected = [...seen.keys()].filter((rule) => !knownRules.has(rule));
  const stale = known
    .filter((entry) => !entry.optional && !seen.has(entry.rule))
    .map((entry) => entry.rule);
  const seconds = Math.round((Date.now() - started) / 1000);
  report.adapters[name] = {
    seconds,
    replayed,
    kinds,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
    unreachedWitnesses: unreached,
  };
  const breakdown = Object.entries(kinds)
    .map(([kind, count]) => `${count} ${kind}`)
    .join(", ");
  console.log(
    `== ${name}: ${replayed} traces (${breakdown}), ${covered.size} moves covered, ${seconds}s`,
  );
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label = why
      ? `expected (${why.bug ?? why.issue ?? why.design ?? "unexplained"})`
      : "UNEXPECTED";
    const after = why ? `, ${entry.stepsAfter} steps replayed after it` : "";
    console.log(`  ${label} ${rule}: ${entry.traces} traces${after}`);
    if (!why) console.log(`    ${JSON.stringify(entry.example).slice(0, 600)}`);
  }
  for (const witness of unreached) console.log(`  WARNING witness ${witness} was not reached`);
  for (const rule of stale)
    console.log(
      `  ${staleIsWarning ? "WARNING stale" : "STALE"} expected rule no longer seen: ${rule}`,
    );
  if (unexpected.length || (stale.length && !staleIsWarning)) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
