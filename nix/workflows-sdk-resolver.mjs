import { registerHooks } from "node:module";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const sdk = process.env.PI_WORKFLOWS_TEST_SDK;
const aliases = new Map();
for (const scope of ["@earendil-works", "@mariozechner"]) {
  for (const name of ["pi-coding-agent", "pi-agent-core", "pi-tui"]) {
    const root =
      name === "pi-coding-agent" ? sdk : join(sdk, "node_modules", "@earendil-works", name);
    aliases.set(`${scope}/${name}`, join(root, "dist/index.js"));
  }
  for (const [suffix, entry] of [
    ["", "compat"],
    ["/compat", "compat"],
    ["/models", "models"],
    ["/oauth", "oauth"],
    ["/providers/all", "providers/all"],
  ])
    aliases.set(
      `${scope}/pi-ai${suffix}`,
      join(sdk, "node_modules/@earendil-works/pi-ai/dist", `${entry}.js`),
    );
}
for (const name of ["typebox", "@sinclair/typebox"]) {
  for (const [suffix, entry] of [
    ["", "index"],
    ["/compile", "compile/index"],
    ["/value", "value/index"],
  ])
    aliases.set(`${name}${suffix}`, join(sdk, "node_modules/typebox/build", `${entry}.mjs`));
}
export const hooks = registerHooks({
  resolve(specifier, context, next) {
    const file = aliases.get(specifier);
    let target = file ? pathToFileURL(file).href : specifier;
    if (
      specifier.startsWith(".") &&
      specifier.endsWith(".js") &&
      context.parentURL?.startsWith("file:")
    ) {
      const runtime = new URL(specifier, context.parentURL);
      const source = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (!existsSync(runtime) && existsSync(source))
        target = pathToFileURL(realpathSync(source)).href;
    }
    const resolved = next(target, context);
    return resolved.format === "json" && !Object.hasOwn(context.importAttributes, "type")
      ? { ...resolved, importAttributes: { ...context.importAttributes, type: "json" } }
      : resolved;
  },
});
