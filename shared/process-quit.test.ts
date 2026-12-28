import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const module = fileURLToPath(new URL("./process-quit.ts", import.meta.url));
const lifetimeModule = fileURLToPath(new URL("./runtime-lifetime.ts", import.meta.url));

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
        `const reloaded = await import(${JSON.stringify(module)} + "?reloaded");\n` +
        `reloaded.watchProcessQuit();\n` +
        `process.kill(process.pid, "${signal}");\n` +
        `setTimeout(() => { console.log("survived"); process.exit(3); }, 2000);\n`,
    );
    assert.equal(result.signal, signal, result.stdout + result.stderr);
  });

  test(`${signal} retires listeners from replaced SDK graphs`, () => {
    const result = run(
      `import assert from "node:assert/strict";\n` +
        `const baseline = process.listenerCount("${signal}");\n` +
        `const graphs = [];\n` +
        `for (let graph = 0; graph < 12; graph++) {\n` +
        `  const quit = await import(${JSON.stringify(module)} + "?graph=" + graph);\n` +
        `  graphs.push(quit);\n` +
        `  quit.watchProcessQuit();\n` +
        `  quit.watchProcessQuit();\n` +
        `  assert.equal(process.listenerCount("${signal}"), baseline + 1);\n` +
        `}\n` +
        `process.on("${signal}", () => {\n` +
        `  for (const quit of graphs) assert.equal(quit.processIsQuitting(), true);\n` +
        `  assert.equal(process.listenerCount("${signal}"), baseline + 1);\n` +
        `  process.exit(0);\n` +
        `});\n` +
        `process.kill(process.pid, "${signal}");\n` +
        `setTimeout(() => process.exit(3), 2000);\n`,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });

  test(`${signal} follows session lifetime and ignores a replaced owner's cleanup`, () => {
    const result = run(
      `import assert from "node:assert/strict";\n` +
        `const { createLifetime } = await import(${JSON.stringify(lifetimeModule)});\n` +
        `const baseline = process.listenerCount("${signal}");\n` +
        `const first = await import(${JSON.stringify(module)} + "?first");\n` +
        `const oldOwner = createLifetime();\n` +
        `oldOwner.defer("process-quit", first.watchProcessQuit());\n` +
        `const second = await import(${JSON.stringify(module)} + "?second");\n` +
        `const newOwner = createLifetime();\n` +
        `newOwner.defer("process-quit", second.watchProcessQuit());\n` +
        `await oldOwner.stop();\n` +
        `assert.equal(process.listenerCount("${signal}"), baseline + 1);\n` +
        `await newOwner.stop();\n` +
        `assert.equal(first.processIsQuitting(), false);\n` +
        `assert.equal(second.processIsQuitting(), false);\n` +
        `assert.equal(process.listenerCount("${signal}"), baseline);\n`,
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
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
