#!/usr/bin/env node
// Differential testing: replay launch model traces against the real harness and report
// mismatches.
//
//   node spec/launch/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                 [--out DIR] [--traces-dir DIR] [--sandbox] [--no-scenarios]
//
// Adapters (diff/<name>.mjs) export:
//   name        string
//   sandbox     false if it needs tmux or a Nix store launcher. --sandbox skips it
//   scenarios   true to also replay one trace per scenario test
//   traces, maxSteps  optional budget for its random traces
//   setup(), replay(steps, context), teardown(context)
// replay returns { mismatches: [{ rule, step, move, detail }], covered: [move] }.
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. A trace stops at its first mismatch. Every rule must be
// listed in expected.json with the issue that explains it, or marked "unexplained". An
// unlisted or unexplained rule fails the run. So does a listed rule that no trace hit any more.
import { spawnSync } from "node:child_process";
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

const { generate, generateScenarios, steps } = await import("./trace.mjs");

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index === -1 ? fallback : process.argv[index + 1];
}

const ALL = ["files", "tui"];
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const seed = option("--seed", "0x5eed");
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "launch-traces-")));
const sandbox = process.argv.includes("--sandbox");
const withScenarios = !process.argv.includes("--no-scenarios");

const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, adapters: {} };
let failed = false;

for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  if (sandbox && adapter.sandbox === false) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux and a Nix store launcher)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  const traces = Number(option("--traces", adapter.traces ?? 40));
  const maxSteps = Number(option("--steps", adapter.maxSteps ?? 30));
  const files = generate({ dir: join(tracesRoot, name), traces, maxSteps, seed });
  if (adapter.scenarios && withScenarios)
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
  const explained = (rule) =>
    known.some((entry) => entry.rule === rule && entry.issue !== "unexplained");
  const unexpected = [...seen.keys()].filter((rule) => !explained(rule));
  const stale = known.filter((entry) => !seen.has(entry.rule)).map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale,
  };
  console.log(`== ${name}: ${replayed} traces, ${covered.size} moves covered`);
  console.log(`  covered: ${[...covered].sort().join(" ")}`);
  for (const [rule, entry] of seen) {
    const why = known.find((k) => k.rule === rule);
    const label = why && why.issue !== "unexplained" ? `expected (${why.issue})` : "UNEXPECTED";
    console.log(`  ${label} ${rule}: ${entry.count} traces`);
    if (!why || why.issue === "unexplained")
      console.log(`    ${JSON.stringify(entry.example).slice(0, 800)}`);
  }
  for (const rule of stale) console.log(`  STALE expected rule no longer seen: ${rule}`);
  if (unexpected.length || stale.length) failed = true;
}

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
