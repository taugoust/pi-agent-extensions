import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const module = fileURLToPath(new URL("./process-quit.ts", import.meta.url));

function run(script: string) {
  return spawnSync(
    process.execPath,
    ["--experimental-transform-types", "--no-warnings", "--input-type=module", "-e", script],
    { encoding: "utf8", timeout: 10_000 },
  );
}

for (const signal of ["SIGTERM", "SIGHUP"]) {
  test(`${signal} still ends a process with no other handler`, () => {
    const result = run(
      `const quit = await import(${JSON.stringify(module)});\n` +
        `quit.watchProcessQuit();\n` +
        `process.kill(process.pid, "${signal}");\n` +
        `setTimeout(() => { console.log("survived"); process.exit(3); }, 2000);\n`,
    );
    assert.equal(result.signal, signal, result.stdout + result.stderr);
  });

  test(`${signal} marks the process as quitting and leaves the exit to Pi's handler`, () => {
    const result = run(
      `const quit = await import(${JSON.stringify(module)});\n` +
        `quit.watchProcessQuit();\n` +
        `process.on("${signal}", () => {\n` +
        `  console.log("quitting=" + quit.processIsQuitting());\n` +
        `  process.exit(0);\n` +
        `});\n` +
        `process.kill(process.pid, "${signal}");\n` +
        `setTimeout(() => process.exit(3), 2000);\n`,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /quitting=true/);
  });
}
