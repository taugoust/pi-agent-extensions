#!/usr/bin/env node
// Differential testing: replay model traces against the real harness and report mismatches.
//
//   node spec/delivery/diff/run.mjs [--adapters a,b] [--traces N] [--steps N] [--seed HEX]
//                                    [--long] [--out DIR] [--traces-dir DIR] [--sandbox]
//
// Each adapter (diff/<name>.mjs, built by lib/driver.mjs) exports:
//   name        string
//   step        the focused model step action its traces come from (default "step")
//   traces, maxSteps  optional budget for its traces
//   scenarios   true to also replay one trace per scenario test (deep, deterministic stories)
//   witnesses   optional list of witness invariants. Quint writes a trace that violates each
//               one, so the trace reaches that rare state. They are replayed too
//   sandbox     false if it needs tmux or a Pi binary; --sandbox skips it (the nix build sandbox)
//   setup()     optional, returns a context shared by all its traces
//   replay(steps, context)  returns { mismatches: [{ rule, step, move, detail, known,
//               replayedAfter }], covered: [move], stopped }. `stopped` names the move a
//               known mismatch made impossible to replay
//   teardown(context)       optional
//
// A mismatch is a place where the real harness does something the model doesn't allow, or
// refuses something the model allows. Every rule must be listed in expected.json with the issue,
// the confirmed bug that is not filed yet (`bug`) or the design change (`design`) that explains
// it. An unlisted rule fails the run, and so does a rule listed with "unexplained": true. So does
// a listed rule that no trace hit any more, which usually means the code was fixed and the entry
// can go, unless the entry is "optional": a state the default traces rarely reach, which need not
// come up in every run. A trace goes on after a known mismatch, so one frequent bug doesn't hide
// the rest of the trace.
//
// --long replays 10 times the traces, each half as long again, and more witness traces, from a
// fresh random seed. It prints the seed, so `--seed` replays a failure. A random seed may miss
// a known rule, so with --long or a non-default --seed a stale rule is only a warning.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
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
const long = process.argv.includes("--long");
const adapters = option("--adapters", ALL.join(",")).split(",").filter(Boolean);
const traceCount = Number(option("--traces", "40"));
const maxSteps = Number(option("--steps", "40"));
const randomSeed = `0x${randomBytes(4).toString("hex")}`;
const seed = option("--seed", long ? randomSeed : DEFAULT_SEED);
// With another seed a known rule may simply not come up. Then stale is only a warning.
const strictStale = !long && seed === DEFAULT_SEED;
const outDir = option("--out", undefined);
const tracesRoot = option("--traces-dir", mkdtempSync(join(tmpdir(), "delivery-traces-")));
const sandbox = process.argv.includes("--sandbox");
// Witness traces per witness invariant, each from its own seed.
const witnessSeeds = long ? 5 : 1;

console.log(`seed ${seed}${long ? " (--long)" : ""}`);
const expected = JSON.parse(readFileSync(join(here, "expected.json"), "utf8"));
const report = { seed, long, traces: traceCount, steps: maxSteps, adapters: {} };
let failed = false;

// A seed for the n-th witness trace, derived from the run's seed so a run replays exactly.
const witnessSeed = (n) => `0x${((Number(seed) + 7919 * (n + 1)) >>> 0).toString(16)}`;

async function witnessTraces(adapter, name) {
  const jobs = [];
  let n = 0;
  for (const invariant of adapter.witnesses ?? [])
    for (let k = 0; k < witnessSeeds; k++) jobs.push({ invariant, seed: witnessSeed(n++) });
  const files = await Promise.all(
    jobs.map(async ({ invariant, seed: witness }) => {
      const file = await generateWitness({
        dir: join(tracesRoot, `${name}-witnesses`),
        invariant,
        step: adapter.step ?? "step",
        seed: witness,
      });
      if (!file) console.log(`  no trace for witness ${invariant} (seed ${witness})`);
      return file;
    }),
  );
  return files.filter(Boolean);
}

// Every trace an adapter replays: random ones, witness traces and scenario traces.
async function tracesFor(adapter, name) {
  // An adapter may ask for its own budget. The command line wins when it sets one.
  let traces = process.argv.includes("--traces") ? traceCount : (adapter.traces ?? traceCount);
  let steps_ = process.argv.includes("--steps") ? maxSteps : (adapter.maxSteps ?? maxSteps);
  if (long) {
    traces *= 10;
    steps_ = Math.round(steps_ * 1.5);
  }
  const [random, witnessed, scenarios] = await Promise.all([
    generate({ dir: join(tracesRoot, name), traces, maxSteps: steps_, seed, step: adapter.step }),
    witnessTraces(adapter, name),
    adapter.scenarios ? generateScenarios({ dir: join(tracesRoot, `${name}-scenarios`) }) : [],
  ]);
  return { files: [...random, ...witnessed, ...scenarios], witnessed: witnessed.length };
}

// Each adapter runs in its own process, all at once. They share a fake clock and global hub
// state, so they can't share one process. A child runs one adapter and skips the owner check.
const child = process.argv.includes("--child");
if (!child && adapters.length > 1) {
  const passed = [];
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (["--adapters", "--out", "--traces-dir"].includes(arg)) i++;
    else passed.push(arg);
  }
  // A --long run draws a random seed. Every child must use the same one.
  if (!process.argv.includes("--seed")) passed.push("--seed", seed);
  const owner = new Promise((resolve) => {
    const proc = spawn(process.execPath, [join(here, "../headless-owner-conformance/run.mjs")], {
      cwd: join(here, ".."),
    });
    let stdout = "",
      stderr = "";
    proc.stdout.on("data", (d) => (stdout += d));
    proc.stderr.on("data", (d) => (stderr += d));
    proc.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const runs = adapters.map(
    (name) =>
      new Promise((resolve) => {
        const out = mkdtempSync(join(tmpdir(), `delivery-${name}-`));
        const proc = spawn(process.execPath, [
          fileURLToPath(import.meta.url),
          "--child",
          "--adapters",
          name,
          "--out",
          out,
          "--traces-dir",
          tracesRoot,
          ...passed,
        ]);
        let output = "";
        proc.stdout.on("data", (d) => (output += d));
        proc.stderr.on("data", (d) => (output += d));
        proc.on("close", (status) => resolve({ name, status, output, out }));
      }),
  );
  for (const run of await Promise.all(runs)) {
    process.stdout.write(run.output.replace(/^seed .*\n/, ""));
    if (run.status !== 0) failed = true;
    try {
      const sub = JSON.parse(readFileSync(join(run.out, "diff-report.json"), "utf8"));
      Object.assign(report.adapters, sub.adapters);
    } catch {
      failed = true;
      console.log(`== ${run.name}: no report (exit ${run.status})`);
    }
  }
  const ownerConformance = await owner;
  console.log("== headless owner conformance");
  process.stdout.write(ownerConformance.stdout);
  process.stderr.write(ownerConformance.stderr);
  const ownerCounts = ownerConformance.stdout.match(
    /replayed (\d+) traces, (\d+) edges, (\d+) mismatches/,
  );
  report.headlessOwnerConformance = {
    status: ownerConformance.status === 0 ? "passed" : "failed",
    traces: ownerCounts ? Number(ownerCounts[1]) : 0,
    edges: ownerCounts ? Number(ownerCounts[2]) : 0,
    mismatches: ownerCounts ? Number(ownerCounts[3]) : -1,
  };
  if (ownerConformance.status !== 0) failed = true;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
  }
  process.exit(failed ? 1 : 0);
}

// Quint writes every adapter's traces while the first adapters replay.
const loaded = [];
for (const name of adapters) {
  const adapter = await import(join(here, `${name}.mjs`));
  const skip = sandbox && adapter.sandbox === false;
  const traces = skip ? undefined : tracesFor(adapter, name);
  traces?.catch(() => {});
  loaded.push({ name, adapter, skip, traces });
}

for (const { name, adapter, skip, traces } of loaded) {
  if (skip) {
    console.log(`== ${name}: skipped in the sandbox (needs tmux or Pi)`);
    report.adapters[name] = { skipped: "sandbox" };
    continue;
  }
  const { files, witnessed } = await traces;
  const started = Date.now();
  const context = adapter.setup ? await adapter.setup() : undefined;
  const seen = new Map();
  const covered = new Set();
  let replayed = 0;
  // Traces that ended because a known mismatch made a later move impossible to replay.
  let stopped = 0;
  try {
    for (const file of files) {
      const result = await adapter.replay(steps(file), context);
      replayed++;
      if (result.stopped) stopped++;
      for (const move of result.covered ?? []) covered.add(move);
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
  // An optional rule is one the default traces rarely reach. It need not come up in every run.
  const stale = known
    .filter((entry) => !entry.optional && !seen.has(entry.rule))
    .map((entry) => entry.rule);
  report.adapters[name] = {
    replayed,
    witnesses: witnessed,
    stopped,
    covered: [...covered].sort(),
    mismatches: Object.fromEntries(seen),
    unexpected,
    stale: strictStale ? stale : [],
    ...(strictStale ? {} : { notSeen: stale }),
  };
  console.log(
    `== ${name}: ${replayed} traces (${witnessed} from witnesses), ` +
      `${covered.size} moves covered, ${stopped} stopped by a known mismatch, ` +
      `${Math.round((Date.now() - started) / 1000)}s replaying`,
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
  for (const rule of stale) {
    if (strictStale) console.log(`  STALE expected rule no longer seen: ${rule}`);
    else console.log(`  warning: expected rule not seen with this seed: ${rule}`);
  }
  if (unexpected.length || (strictStale && stale.length)) failed = true;
}

const ownerConformance = child
  ? { status: 0, stdout: "replayed 0 traces, 0 edges, 0 mismatches\n", stderr: "" }
  : spawnSync(process.execPath, [join(here, "../headless-owner-conformance/run.mjs")], {
      cwd: join(here, ".."),
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
if (!child) console.log("== headless owner conformance");
if (!child) process.stdout.write(ownerConformance.stdout ?? "");
process.stderr.write(ownerConformance.stderr ?? "");
const ownerCounts = ownerConformance.stdout?.match(
  /replayed (\d+) traces, (\d+) edges, (\d+) mismatches/,
);
report.headlessOwnerConformance = {
  status: ownerConformance.status === 0 ? "passed" : "failed",
  traces: ownerCounts ? Number(ownerCounts[1]) : 0,
  edges: ownerCounts ? Number(ownerCounts[2]) : 0,
  mismatches: ownerCounts ? Number(ownerCounts[3]) : -1,
};
if (ownerConformance.status !== 0) failed = true;

if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "diff-report.json"), `${JSON.stringify(report, null, 2)}\n`);
}
process.exit(failed ? 1 : 0);
