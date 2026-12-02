// Test-only seam: delay a resume's first observation of the restored coordinator,
// like a slow, loaded parent. Usage: resume-delay-seam.mjs GOAL_EXECUTOR_TS DELAY_MS
import { readFileSync, writeFileSync } from "node:fs";

const [path, delay] = process.argv.slice(2);
const source = readFileSync(path, "utf8");
const target = /\n( {6}(?:const|let) restored = resume\n)/;
if (!target.test(source)) throw new Error("Resume seam target missing");
const wait = `\n      if (resume) await new Promise((r) => setTimeout(r, ${Number(delay)}));\n$1`;
writeFileSync(path, source.replace(target, wait));
