// Load the real TypeScript modules the way the repository's checks do.
//
// - TypeScript is transformed, since the broker uses parameter properties.
// - A relative `./x.js` import resolves to `./x.ts` when only the TypeScript file exists.
// - JSON imports get their import attribute.
// - Pi's packages are stubbed. Owner conformance imports but never launches native sessions.
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const STUB =
  "data:text/javascript," +
  encodeURIComponent(
    [
      "export function getAgentDir() {",
      '  return process.env.PI_CODING_AGENT_DIR ?? "/nonexistent-agent-dir";',
      "}",
      "export const Type = new Proxy({}, { get: () => () => ({}) });",
      "export class SessionManager {}", // #805. Native launch is outside owner conformance.
    ].join("\n"),
  );

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^@(earendil-works|mariozechner|sinclair)\//.test(specifier))
      return { url: STUB, format: "module", shortCircuit: true };
    if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
      if (ts.protocol === "file:" && existsSync(fileURLToPath(ts)))
        return nextResolve(ts.href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".json"))
      return nextLoad(url, { ...context, importAttributes: { type: "json" } });
    const result = nextLoad(url, context);
    if (result.format !== "module-typescript") return result;
    const source = stripTypeScriptTypes(String(result.source), {
      mode: "transform",
      sourceUrl: url,
    });
    return { ...result, format: "module", source };
  },
});
