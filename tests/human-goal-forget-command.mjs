// Offline command routing coverage through the same public SDK loader as production.
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const sourceRoot = resolve(process.argv[2] ?? fileURLToPath(new URL("../", import.meta.url)));
const sdkRoot = realpathSync(
  process.argv[3] ?? join(sourceRoot, "node_modules/@earendil-works/pi-coding-agent"),
);
const { createJiti } = await import(pathToFileURL(join(sdkRoot, "node_modules/jiti/lib/jiti.mjs")));
globalThis.fetch = () => {
  throw new Error("Network forbidden in human Forget command check");
};
const jiti = createJiti(import.meta.url, {
  alias: {
    typebox: join(sdkRoot, "node_modules/typebox/build/index.mjs"),
    "@earendil-works/pi-coding-agent": join(sdkRoot, "dist/index.js"),
    "@earendil-works/pi-ai": join(sdkRoot, "node_modules/@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(sdkRoot, "node_modules/@earendil-works/pi-tui/dist/index.js"),
  },
});
await jiti.import(join(sourceRoot, "workflows/human-goal-forget-command.test.ts"));
