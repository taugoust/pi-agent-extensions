#!/usr/bin/env node
// Apply each focused planted mutation and require its named conformance mismatch.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const manifest = JSON.parse(readFileSync(join(here, "planted.json"), "utf8"));
const out = mkdtempSync(join(tmpdir(), "headless-owner-sensitivity-"));
const current = readFileSync(join(root, "subagent/headless-foreground.ts"), "utf8");
const cases = [];

function candidateFor(entry, index) {
  const sourceDir = join(out, `case-${index}`);
  const subagentDir = join(sourceDir, "subagent");
  mkdirSync(subagentDir, { recursive: true });
  const mutation = entry.mutation ?? entry.fallbackMutation;
  const mutationFile = mutation?.file ?? "subagent/headless-foreground.ts";
  for (const file of readdirSync(join(root, "subagent"))) {
    if (file !== "headless-foreground.ts" && `subagent/${file}` !== mutationFile)
      symlinkSync(join(root, "subagent", file), join(subagentDir, file));
  }
  symlinkSync(join(root, "shared"), join(sourceDir, "shared"));
  if (mutationFile !== "subagent/headless-foreground.ts")
    writeFileSync(join(sourceDir, mutationFile), readFileSync(join(root, mutationFile), "utf8"));
  let source;
  if (entry.source.startsWith("origin/main:")) {
    const result = spawnSync("git", ["show", entry.source], {
      cwd: root,
      encoding: "utf8",
    });
    // Once the fix reaches main, main is no longer a planted buggy candidate.
    if (
      result.status === 0 &&
      result.stdout.includes("this.processToken(prior.pid) === prior.token") &&
      !result.stdout.includes("!(prior.pid === process.pid")
    )
      source = result.stdout;
    else {
      source = current;
      const original = readFileSync(join(root, mutationFile), "utf8");
      writeFileSync(
        join(sourceDir, mutationFile),
        mutate(original, entry.fallbackMutation, entry.id),
      );
    }
  } else {
    source = current;
    const original = readFileSync(join(root, mutationFile), "utf8");
    writeFileSync(join(sourceDir, mutationFile), mutate(original, entry.mutation, entry.id));
  }
  const target = join(subagentDir, "headless-foreground.ts");
  writeFileSync(target, source);
  return target;
}
function mutate(source, mutation, name) {
  assert.ok(mutation?.file?.startsWith("subagent/"), `${name}: missing mutation`);
  const find = Array.isArray(mutation.find) ? mutation.find.join("\n") : mutation.find;
  assert.equal(source.split(find).length, 2, `${name}: patch must match once`);
  return source.replace(find, mutation.replace);
}

try {
  const baseline = spawnSync(process.execPath, [join(here, "run.mjs")], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
  const baselineRules = [
    ...`${baseline.stdout ?? ""}${baseline.stderr ?? ""}`.matchAll(/^MISMATCH .* (\S+)$/gm),
  ].map((match) => match[1]);
  const baselineClean = baseline.status === 0 && baselineRules.length === 0;
  console.log(`BASELINE ${baselineClean ? "PASS" : "FAIL"} conformance exit=${baseline.status}`);
  if (!baselineClean) {
    process.stderr.write(`${baseline.stdout ?? ""}${baseline.stderr ?? ""}`.slice(-4000));
    throw new Error("Unmutated owner conformance baseline is not clean");
  }
  for (let index = 0; index < manifest.length; index++) {
    const entry = manifest[index];
    const candidate = candidateFor(entry, index);
    const result = spawnSync(
      process.execPath,
      [join(here, "run.mjs"), "--candidate", candidate, "--scenario", entry.scenario],
      { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    const rules = [...output.matchAll(/^MISMATCH .* (\S+)$/gm)].map((match) => match[1]);
    const unexpectedRules = rules.filter((rule) => !entry.expectedRules.includes(rule));
    const detected =
      result.status !== 0 &&
      entry.expectedRules.every((rule) => rules.includes(rule)) &&
      unexpectedRules.length === 0;
    cases.push({
      id: entry.id,
      invocationExit: result.status,
      expectedRules: entry.expectedRules,
      observedRules: [...new Set(rules)].sort(),
      unexpectedRules: [...new Set(unexpectedRules)].sort(),
      detected,
    });
    console.log(`${detected ? "CAUGHT" : "MISSED"} ${entry.id} conformance exit=${result.status}`);
    if (!detected) process.stderr.write(output.slice(-4000));
  }
  const report = {
    baseline: { exit: baseline.status, clean: baselineClean },
    cases,
    detected: cases.filter((entry) => entry.detected).length,
    total: manifest.length,
  };
  console.log(`${report.detected}/${report.total} planted behaviours detected`);
  const outDir = process.argv[process.argv.indexOf("--out") + 1];
  if (process.argv.includes("--out") && outDir) {
    mkdirSync(outDir, { recursive: true });
    writeFileSync(
      join(outDir, "headless-owner-sensitivity.json"),
      `${JSON.stringify(report, null, 2)}\n`,
    );
  }
  process.exitCode = report.detected === report.total ? 0 : 1;
} finally {
  rmSync(out, { recursive: true, force: true });
}
