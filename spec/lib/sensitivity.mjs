#!/usr/bin/env node
// Measures how many real bugs a model's differential tests catch.
//
//   node spec/lib/sensitivity.mjs <model> [--only ID,ID] [--sandbox] [--out DIR] [-- diff args]
//
// spec/<model>/diff/planted.json lists bugs to plant in the real code, one at a time:
//
//   { "id": "reap-skips-pane",            short name
//     "file": "background-job/manager.ts", repository path
//     "find": "exact text",                must occur exactly once
//     "replace": "buggy text",
//     "adapters": ["store"],               optional, the adapters to run (default all)
//     "why": "what goes wrong for a user",
//     "missed": "reason"                   optional, see below }
//
// Each bug is planted in a fresh copy of the working tree, then the model's diff/run.mjs runs
// there. A bug is caught when the run reports an unexpected mismatch rule. A run that only makes
// a known rule go stale counts as "changed" and not as caught. A bug nobody caught fails the run
// unless its entry says why with "missed", so every blind spot is written down. An entry with
// "missed" that is caught after all fails too, so the reason goes once the tests improve.
//
// The untouched copy runs first. If it already reports unexpected rules, nothing can be
// measured and the run stops.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const rawArgs = process.argv.slice(2);
const split = rawArgs.indexOf("--");
const args = split === -1 ? rawArgs : rawArgs.slice(0, split);
const passThrough = split === -1 ? [] : rawArgs.slice(split + 1);
const option = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const model = args.find(
  (arg, index) => !arg.startsWith("--") && !args[index - 1]?.startsWith("--"),
);
if (!model) {
  console.error("usage: sensitivity.mjs <model> [--only ID,ID] [--sandbox] [--out DIR]");
  process.exit(2);
}
const plantedFile = join(repo, "spec", model, "diff", "planted.json");
if (!existsSync(plantedFile)) {
  console.log(`${model}: no diff/planted.json, nothing to measure`);
  process.exit(0);
}
const only = option("--only")?.split(",");
const sandbox = args.includes("--sandbox");
const outDir = option("--out");
const planted = JSON.parse(readFileSync(plantedFile, "utf8")).filter(
  (bug) => !only || only.includes(bug.id),
);

// The files git would see: tracked plus untracked, without ignored ones.
function workingTreeFiles() {
  const listed = spawnSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
    cwd: repo,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout.split("\0").filter((path) => path && existsSync(join(repo, path)));
}

function copyTree() {
  const copy = mkdtempSync(join(tmpdir(), `spec-planted-${model}-`));
  for (const path of workingTreeFiles()) {
    if (path === "node_modules") continue;
    mkdirSync(dirname(join(copy, path)), { recursive: true });
    // Untracked symlinks, such as Nix result links to directories, are recreated as links.
    if (lstatSync(join(repo, path)).isSymbolicLink())
      symlinkSync(readlinkSync(join(repo, path)), join(copy, path));
    else cpSync(join(repo, path), join(copy, path), { dereference: false });
  }
  if (existsSync(join(repo, "node_modules")))
    symlinkSync(join(repo, "node_modules"), join(copy, "node_modules"));
  return copy;
}

function plant(copy, bug) {
  const path = join(copy, bug.file);
  const text = readFileSync(path, "utf8");
  const count = text.split(bug.find).length - 1;
  if (count !== 1)
    throw new Error(`${bug.id}: "find" occurs ${count} times in ${bug.file}, expected once`);
  writeFileSync(
    path,
    text.replace(bug.find, () => bug.replace),
  );
}

function runDiff(copy, adapters, label) {
  const out = join(copy, ".spec-report");
  const diffArgs = ["--out", out, ...(sandbox ? ["--sandbox"] : []), ...passThrough];
  if (adapters) diffArgs.push("--adapters", adapters.join(","));
  const started = Date.now();
  const result = spawnSync(
    process.execPath,
    [join(copy, "spec", model, "diff", "run.mjs"), ...diffArgs],
    {
      cwd: copy,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    },
  );
  const seconds = Math.round((Date.now() - started) / 1000);
  const reportPath = join(out, "diff-report.json");
  if (!existsSync(reportPath))
    return {
      label,
      seconds,
      error: `no report (exit ${result.status})\n${result.stderr.slice(-2000)}`,
    };
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const unexpected = [];
  const stale = [];
  for (const [adapter, entry] of Object.entries(report.adapters ?? {})) {
    for (const rule of entry.unexpected ?? []) unexpected.push(`${adapter}:${rule}`);
    for (const rule of entry.stale ?? []) stale.push(`${adapter}:${rule}`);
  }
  return { label, seconds, unexpected, stale };
}

function withCopy(action) {
  const copy = copyTree();
  try {
    return action(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

console.log(`### ${model}: baseline`);
const baseline = withCopy((copy) => runDiff(copy, undefined, "baseline"));
if (baseline.error || baseline.unexpected.length) {
  console.log(baseline.error ?? `baseline already has unexpected rules: ${baseline.unexpected}`);
  process.exit(1);
}
console.log(`ok baseline (${baseline.seconds}s)`);

const results = [];
for (const bug of planted) {
  const result = withCopy((copy) => {
    try {
      plant(copy, bug);
    } catch (error) {
      return { label: bug.id, error: String(error.message ?? error) };
    }
    return runDiff(copy, bug.adapters, bug.id);
  });
  let verdict;
  if (result.error) verdict = "error";
  else if (result.unexpected.length) verdict = "caught";
  else if (result.stale.length) verdict = "changed";
  else verdict = "missed";
  const explained = verdict !== "caught" && verdict !== "error" && Boolean(bug.missed);
  const ok = verdict === "caught" ? !bug.missed : explained;
  results.push({ id: bug.id, verdict, ok, ...result });
  const detail =
    verdict === "caught"
      ? result.unexpected.join(", ")
      : verdict === "changed"
        ? `only stale: ${result.stale.join(", ")}`
        : verdict === "error"
          ? result.error
          : "";
  const note = bug.missed && verdict !== "caught" ? ` (known blind spot: ${bug.missed})` : "";
  const stillListed = bug.missed && verdict === "caught" ? " (listed as missed, remove that)" : "";
  const took = result.seconds === undefined ? "" : ` (${result.seconds}s)`;
  console.log(
    `${ok ? "ok  " : "FAIL"} ${verdict.padEnd(7)} ${bug.id}${took} ${detail}${note}${stillListed}`,
  );
}

const caught = results.filter((result) => result.verdict === "caught").length;
console.log(`\n${model}: caught ${caught} of ${results.length} planted bugs`);
if (outDir) {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, "sensitivity.json"),
    `${JSON.stringify({ model, baseline, results }, null, 2)}\n`,
  );
}
process.exit(results.every((result) => result.ok) ? 0 : 1);
