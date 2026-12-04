// Resolves the Pi SDK packages to the narrow test doubles the subagent check uses, so the
// adapter can import the real harness modules without node_modules.
//
//   node --experimental-transform-types --import ./spec/launch/diff/stubs.mjs ...
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../../../nix/subagent-check");
const stubs = {
  "@earendil-works/pi-coding-agent": "pi-coding-agent-stub.mjs",
  "@mariozechner/pi-coding-agent": "legacy-pi-stub.mjs",
  "@earendil-works/pi-ai": "pi-ai-stub.mjs",
  "@mariozechner/pi-tui": "pi-tui-stub.mjs",
  "@earendil-works/pi-tui": "pi-tui-stub.mjs",
  "@sinclair/typebox": "typebox-stub.mjs",
};
const map = Object.fromEntries(
  Object.entries(stubs).map(([name, file]) => [name, pathToFileURL(join(fixtures, file)).href]),
);

// The sources import some siblings as `.js` and JSON without attributes, as the bundler
// allows. Fall back to the `.ts` file and load JSON as a module.
const hooks = `
import { readFileSync } from "node:fs";
const map = ${JSON.stringify(map)};
export async function resolve(specifier, context, next) {
  if (Object.hasOwn(map, specifier)) return { url: map[specifier], shortCircuit: true };
  try {
    return await next(specifier, context);
  } catch (error) {
    if (!specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
    return next(specifier.slice(0, -3) + ".ts", context);
  }
}
export async function load(url, context, next) {
  if (!url.startsWith("file:") || !url.endsWith(".json")) return next(url, context);
  const text = readFileSync(new URL(url), "utf8");
  return { format: "module", source: "export default " + text, shortCircuit: true };
}`;
register(`data:text/javascript,${encodeURIComponent(hooks)}`, import.meta.url);
