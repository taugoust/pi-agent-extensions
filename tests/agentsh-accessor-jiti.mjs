// Run: node tests/agentsh-accessor-jiti.mjs <stock-pi-package-root>
// Pi's extension loader gives importers a snapshot of `export let`, so readers use an accessor.
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const sdk = resolve(process.argv[2] ?? "node_modules/@earendil-works/pi-coding-agent");
const { createJiti } = await import(pathToFileURL(join(sdk, "node_modules/jiti/lib/jiti.mjs")));
const api = JSON.stringify(fileURLToPath(new URL("../sandbox/api.ts", import.meta.url)));
const root = mkdtempSync(join(tmpdir(), "pi-agentsh-accessor-"));
try {
  const reader = join(root, "reader.ts");
  const entry = join(root, "index.ts");
  writeFileSync(
    reader,
    `import { currentAgentSH } from ${api}; export const read = currentAgentSH;`,
  );
  writeFileSync(
    entry,
    `import { read } from ${JSON.stringify(reader)}; import { installAgentSH } from ${api}; ` +
      "export default (fake: never) => { read(); installAgentSH(fake); return read(); };",
  );
  // The same options as Pi's extension loader.
  const run = await createJiti(import.meta.url, { moduleCache: false, tryNative: false }).import(
    entry,
    { default: true },
  );
  const fake = {};
  assert.equal(run(fake), fake, "a reader imported before installation must see the new API");
  console.log("PASS AgentSH API readers see installations made after their import");
} finally {
  rmSync(root, { recursive: true, force: true });
}
