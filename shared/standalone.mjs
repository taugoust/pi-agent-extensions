/**
 * Runs a host entrypoint outside Pi with Pi's Node SDK, resolving source imports as Pi does:
 *   node --experimental-transform-types standalone.mjs SDK_DIR ENTRY.ts
 * SDK_DIR is the installed @earendil-works/pi-coding-agent package. ENTRY exports `main`.
 */
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [sdk, entry] = process.argv.slice(2);
const root = pathToFileURL(resolve(import.meta.dirname, "..") + "/").href;
const sdkUrl = pathToFileURL(join(resolve(sdk), "dist", "index.js")).href;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@earendil-works/pi-coding-agent") return { url: sdkUrl, shortCircuit: true };
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith(root)
    ) {
      const source = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
      if (!existsSync(new URL(specifier, context.parentURL)) && existsSync(source))
        return { url: source.href, shortCircuit: true };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const json = url.endsWith(".json") && url.startsWith(root);
    const attributes = { ...context.importAttributes, type: "json" };
    return next(url, json ? { ...context, importAttributes: attributes } : context);
  },
});
try {
  await (await import(pathToFileURL(resolve(entry)).href)).main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
