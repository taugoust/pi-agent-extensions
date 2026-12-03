// Test-only seam: the first resume fails after its new coordinator launched and the
// goal resumed in it. Usage: resume-fail-seam.mjs GOAL_EXECUTOR_TS MARKER_FILE
import { readFileSync, writeFileSync } from "node:fs";

const [path, marker] = process.argv.slice(2);
const source = readFileSync(path, "utf8");
const target = new RegExp(
  String.raw`\n( {6}if \(!sameGoalWorker\(id, handle\.identity\)\)\n` +
    String.raw` {8}throw new Error\("Dedicated goal attempt changed during launch"\);\n)`,
);
if (!target.test(source)) throw new Error("Resume failure seam target missing");
const fs = `await import("node:fs")`;
const failOnce =
  `\n      if (resume && !(${fs}).existsSync(${JSON.stringify(marker)})) {\n` +
  `        (${fs}).writeFileSync(${JSON.stringify(marker)}, "failed\\n");\n` +
  `        throw new Error("Test seam: resume failed after launch");\n` +
  `      }\n$1`;
writeFileSync(path, source.replace(target, failOnce));
