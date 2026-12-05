// Inspect every edge of random lifecycle walks, not just the first failing edge.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { decode } from "../../lifecycle/diff/trace.mjs";

const here = dirname(fileURLToPath(import.meta.url));

// Keep worker and job identity in the example, but not in the rule. A new combination of
// changed fields is a new disagreement even if its lifecycle move was already reviewed.
function changes(a, b, prefix = "") {
  if (JSON.stringify(a) === JSON.stringify(b)) return [];
  if (
    !a ||
    !b ||
    typeof a !== "object" ||
    typeof b !== "object" ||
    Array.isArray(a) ||
    Array.isArray(b)
  )
    return [prefix];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].flatMap((key) =>
    changes(a[key], b[key], `${prefix}.${key}`),
  );
}

export function ruleDetails(move, a, b) {
  const fields = changes(a, b)
    .map((field) => field.replace(/\.[wj][123](?=\.)/g, ".*"))
    .sort();
  const phases = Object.keys(a.workers)
    .filter((id) => JSON.stringify(a.workers[id]) !== JSON.stringify(b.workers[id]))
    .map((id) => {
      const x = a.workers[id];
      const y = b.workers[id];
      return `${x.phase}/${x.goal}->${y.phase}/${y.goal}`;
    })
    .sort();
  return { move, fields, workers: phases };
}

function ruleKey({ move, fields, workers }) {
  return `${move} ${fields.join(",")}${workers.length ? ` [${workers.join(",")}]` : ""}`;
}

export function ruleFor(move, a, b) {
  return ruleKey(ruleDetails(move, a, b));
}

function plain(s) {
  return {
    workers: Object.fromEntries(s.workers),
    jobs: Object.fromEntries(s.jobs),
    // ITF set enumeration order is not an observable membership change.
    trees: Object.fromEntries(
      s.trees.map(([id, tree]) => [id, { ...tree, users: tree.users.toSorted() }]),
    ),
  };
}

export function runRefinement({ samples, steps, seed, record }) {
  const entries = JSON.parse(readFileSync(join(here, "lifecycle-expected.json"), "utf8"));
  const expected = Object.fromEntries(entries.map((entry) => [ruleKey(entry), entry]));
  assert.equal(Object.keys(expected).length, entries.length, "Duplicate refinement expectation");
  for (const [rule, entry] of Object.entries(expected)) {
    assert.ok(["design change", "open question", "mapping limit"].includes(entry.class), rule);
    assert.equal(typeof entry.disagreement, "string", rule);
  }
  const seen = new Map();
  const witnesses = new Set();
  const covered = new Set();
  let edges = 0;
  let stutters = 0;
  const dir = mkdtempSync(join(tmpdir(), "system-refines-"));
  try {
    // Crashes explore recovery. Calm and focused walks reach the deeper normal paths.
    for (const step of ["step", "goalFocus", "treeCalm", "jobCalm", "attemptFocus"]) {
      const count = Math.max(1, Math.ceil(Number(samples) / 5));
      const result = spawnSync(
        "quint",
        [
          "run",
          "lifecycle.qnt",
          "--main",
          "lifecycleRefinement",
          "--step",
          step,
          "--init",
          ["goalFocus", "treeCalm"].includes(step)
            ? "coordinatorInit"
            : step === "jobCalm"
              ? "workerInit"
              : "init",
          "--invariant",
          "observationAccurate",
          "--max-samples",
          String(count),
          "--n-traces",
          String(count),
          "--max-steps",
          steps,
          "--seed",
          seed,
          "--backend",
          "rust",
          "--verbosity",
          "0",
          "--out-itf",
          join(dir, `${step}-{seq}.itf.json`),
        ],
        { cwd: here, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
      );
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`.slice(-3000));
      const files = readdirSync(dir).filter((file) => file.startsWith(`${step}-`));
      assert.equal(files.length, count);
      for (const file of files) {
        const trace = decode(JSON.parse(readFileSync(join(dir, file), "utf8")));
        for (const state of trace.states.slice(1)) {
          if (!state.observed) continue;
          edges++;
          const a = plain(state.abstractBefore);
          const b = plain(state.abstractAfter);
          const move = state.last;
          assert.equal(typeof state.allowed, "boolean");
          assert.equal(typeof move, "string");
          covered.add(move);
          const fields = changes(a, b)
            .map((field) => field.replace(/\.[wj][123](?=\.)/g, ".*"))
            .sort();
          if (state.allowed) {
            if (fields.length === 0) stutters++;
            else witnesses.add(move);
            continue;
          }
          const rule = ruleFor(move, a, b);
          const entry = seen.get(rule) ?? { count: 0, before: a, after: b };
          entry.count++;
          seen.set(rule, entry);
        }
      }
    }
    for (const [rule, example] of [...seen].sort()) {
      const classification = expected[rule]?.class;
      const reviewed = ["design change", "open question", "mapping limit"].includes(classification);
      record("refines", rule, "reviewed", reviewed ? "reviewed" : "UNREVIEWED");
      const value = (s, path) =>
        path
          .slice(1)
          .split(".")
          .reduce((x, key) => x[key], s);
      const delta = changes(example.before, example.after).map(
        (path) =>
          `${path} ${JSON.stringify(value(example.before, path))} -> ${JSON.stringify(
            value(example.after, path),
          )}`,
      );
      console.log(`  ${example.count} edges. ${delta.join(". ")}`);
    }
    for (const rule of Object.keys(expected)) {
      if (!seen.has(rule)) console.log(`  Not reached with this seed. ${rule}`);
    }
    // Non-stuttering edges must be genuine allowed system moves, not exceptions.
    for (const move of ["launch", "firstPrompt", "notify", "reap"]) {
      record(
        "refines-witness",
        move,
        "real system move",
        witnesses.has(move) ? "real system move" : "not reached",
      );
    }
    record("refines", "walks", "checked", edges > 0 && stutters > 0 ? "checked" : "empty");
    console.log(
      `  ${edges} lifecycle edges. ${stutters} stutters. Allowed moves ${[...witnesses]
        .sort()
        .join(", ")}`,
    );
    console.log(`  Lifecycle moves covered ${[...covered].sort().join(", ")}`);
    return {
      edges,
      stutters,
      disagreements: Object.fromEntries(seen),
      witnesses: [...witnesses],
      covered: [...covered],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
