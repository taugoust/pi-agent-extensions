// Test-only seam: while MARKER_FILE exists, a Goal stop never confirms, like a coordinator
// whose stop outlasts the pause timeout. Usage: stop-hang-seam.mjs TUI_NATIVE_TS MARKER_FILE
import { readFileSync, writeFileSync } from "node:fs";

const [path, marker] = process.argv.slice(2);
const source = readFileSync(path, "utf8");
const target = new RegExp(
  String.raw`\n {6}\(\) => this\.verifyGoalStopped\(owner, child, entryId\),\n` +
    String.raw`( {6}this\.goalStopTimeoutMs,\n {4}\);\n {4}const goal = )`,
);
if (!target.test(source)) throw new Error("Stop hang seam target missing");
const hang =
  `\n      async () => {\n` +
  `        if ((await import("node:fs")).existsSync(${JSON.stringify(marker)}))\n` +
  `          throw new ManagedGoalStopPendingError();\n` +
  `        return this.verifyGoalStopped(owner, child, entryId);\n` +
  `      },\n$1`;
writeFileSync(path, source.replace(target, hang));
