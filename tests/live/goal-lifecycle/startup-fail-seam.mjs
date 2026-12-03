// Test-only seam: the first worker startup in this root gives up at once, so its worker is
// left up after a failed launch. Usage: startup-fail-seam.mjs TUI_WORKER_TMUX_TS MARKER_FILE
import { readFileSync, writeFileSync } from "node:fs";

const [path, marker] = process.argv.slice(2);
const source = readFileSync(path, "utf8");
const target = /\n( {2}async waitReady\(manifest: TuiWorkerManifest, timeoutMs = 30_000\)[^\n]*\n)/;
if (!target.test(source)) throw new Error("Startup failure seam target missing");
const fs = `(await import("node:fs"))`;
const failOnce =
  `\n$1` +
  `    if (!${fs}.existsSync(${JSON.stringify(marker)})) {\n` +
  `      ${fs}.writeFileSync(${JSON.stringify(marker)}, "failed\\n");\n` +
  `      timeoutMs = 1;\n` +
  `    }\n`;
writeFileSync(path, source.replace(target, failOnce));
