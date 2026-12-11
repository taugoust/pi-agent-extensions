#!/usr/bin/env node
// Differential testing: replay launch model traces against the real harness and report
// mismatches.
//
//   node spec/launch/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                 [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//                                 [--no-scenarios] [--no-witnesses]
//
// Adapters (diff/<name>.mjs) export:
//   name        string
//   sandbox     false if it needs tmux or a Nix store launcher. --sandbox skips it
//   scenarios   true to also replay one trace per scenario test
//   traces, maxSteps  optional budget for its random traces
//   witnessSeeds      how many traces per witness it replays (default 1)
//   setup(), replay(steps, context, { known }), teardown(context)
// replay returns { mismatches: [{ rule, step, move, detail, known }], covered: [move],
// continued: { rule: steps } }.
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the
// issue that explains it, or marked "unexplained". `known(rule)` tells the adapter whether a
// rule is listed and explained. The adapter then resyncs and replays the rest of the trace,
// so a frequent known bug doesn't hide what comes after it. An unknown rule stops the trace.
// An unlisted or unexplained rule fails the run. So does a listed rule that no trace hit any
// more, except under --long or a seed other than the default, where it is only a warning.
//
// Traces come from three sources: random runs, one trace per scenario test, and for each
// witness invariant traces that end in the rare state the witness names.
//
// --long replays ten times the random traces, twice as long, ten traces per witness, under a
// fresh random seed that is printed first, so a failure can be replayed with --seed.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

// The real modules need TypeScript transforms and stand-ins for the Pi SDK packages.
if (!process.execArgv.includes("--experimental-transform-types")) {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-transform-types",
      "--no-warnings",
      "--import",
      join(here, "stubs.mjs"),
      fileURLToPath(import.meta.url),
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  process.exit(result.status ?? 1);
}

const { generate, generateScenarios, generateWitnesses, steps } = await import("./trace.mjs");

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const DEFAULT_SEED = "0x5eed";
const ALL = ["files", "headless", "tui", "recovery-policy"];
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const long = process.argv.includes("--long");
const randomSeed = () => `0x${randomBytes(6).toString("hex")}`;
const seed = option("--seed", long ? randomSeed() : DEFAULT_SEED);
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "launch-traces-")));
const sandbox = process.argv.includes("--sandbox");
const withScenarios = !process.argv.includes("--no-scenarios");
const withWitnesses = !process.argv.includes("--no-witnesses");
// A random seed may miss a known rule. Then a stale rule only warns.
const staleFails = !long && seed === DEFAULT_SEED;

console.log(`seed ${seed}${long ? " (long run)" : ""}. Replay with --seed ${seed}`);

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, long, adapters: {} };
let failed = false;
const witnessCache = new Map();

async function witnessTraces(seeds) {
  if (!witnessCache.has(seeds)) {
    const dir = join(tracesRoot, `witnesses-${seeds}`);
    witnessCache.set(seeds, await generateWitnesses({ dir, seeds, seed }));
  }
  return witnessCache.get(seeds);
}

// One adapter's traces: random, scenarios, witnesses.
async function tracesFor(name, adapter) {
  if (adapter.scenarioOnly) {
    const files = generateScenarios({
      dir: join(tracesRoot, `${name}-scenario`),
      match: adapter.scenarioOnly,
    });
    if (!files.length) throw new Error(`No focused scenario trace found for ${name}`);
    return files;
  }
  const scale = long ? 10 : 1;
  const traces = Number(option("--traces", (adapter.traces ?? 40) * scale));
  const maxSteps = Number(option("--steps", (adapter.maxSteps ?? 30) * (long ? 2 : 1)));
  const files = generate({ dir: join(tracesRoot, name), traces, maxSteps, seed });
  if (adapter.scenarios && withScenarios)
    files.push(...generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }));
  if (withWitnesses) files.push(...(await witnessTraces((adapter.witnessSeeds ?? 1) * scale)));
  return files;
}

function printRules(seen, known) {
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label = why && why.issue !== "unexplained" ? `expected (${why.issue})` : "UNEXPECTED";
    const more = entry.continued ? `, ${entry.continued} steps replayed after it` : "";
    console.log(`  ${label} ${rule}: ${entry.count} traces${more}`);
    if (!why || why.issue === "unexplained")
      console.log(`    ${JSON.stringify(entry.example).slice(0, 800)}`);
  }
}

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux and a Nix store launcher)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  const files = await tracesFor(name, adapter);
  const known = expected.filter((entry) => entry.adapter === name);
  const explained = (rule) =>
    known.some((entry) => entry.rule === rule && entry.issue !== "unexplained");
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  let replayed = 0;
  let continuedSteps = 0;
  try {
    for (const file of files) {
      const result = await adapter.replay(steps(file), context, { known: explained });
      replayed++;
      for (const move of result.covered ?? []) covered.add(move);
      const hit = new Set();
      for (const mismatch of result.mismatches ?? []) {
        if (hit.has(mismatch.rule)) continue;
        hit.add(mismatch.rule);
        const entry = seen.get(mismatch.rule) ?? {
          count: 0,
          continued: 0,
          example: { file, ...mismatch },
        };
        entry.count++;
        entry.continued += result.continued?.[mismatch.rule] ?? 0;
        seen.set(mismatch.rule, entry);
      }
      continuedSteps += Math.max(0, ...Object.values(result.continued ?? {}));
    }
  } finally {
    if (adapter.teardown) await adapter.teardown(context);
  }
  const unexpected = [...seen.keys()].filter((rule) => !explained(rule));
  const stale = known.filter((entry) => !seen.has(entry.rule)).map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    covered: [...covered].sort(),
    continuedSteps,
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
  };
  console.log(`== ${name}: ${replayed} traces, ${covered.size} moves and probes covered`);
  console.log(`  covered: ${[...covered].sort().join(" ")}`);
  console.log(`  ${continuedSteps} steps replayed after a known mismatch`);
  printRules(seen, known);
  const staleLabel = staleFails ? "STALE" : "warning, stale";
  for (const rule of stale) console.log(`  ${staleLabel} expected rule no longer seen: ${rule}`);
  if (unexpected.length || (staleFails && stale.length)) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
