// Module hooks that let plain Node load the harness sources the way Pi's loader does.
//
//   Pi packages      resolve against the Pi build in ATTEMPTS_PI_MODULES, under either scope.
//                    Without it they load the subagent check's stand-ins, enough for the
//                    parent-side manager. Workers always run the real Pi
//   ./x.js imports   fall back to ./x.ts when only the TypeScript source exists
//   JSON modules     load without an explicit import attribute
//
// The adapter registers this file with module.register from an --import data URL.
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const piPackage = /^@(?:earendil-works|mariozechner)\/(pi-[a-z-]+)(\/.*)?$/;

// The subagent check's stand-ins, for a Pi build without importable packages.
const stubs = new URL("../../../../nix/subagent-check/", import.meta.url);
const stub = {
  "pi-coding-agent": "pi-coding-agent-stub.mjs",
  "pi-ai": "pi-ai-stub.mjs",
  "pi-tui": "pi-tui-stub.mjs",
};

export async function resolve(specifier, context, next) {
  const modules = process.env.ATTEMPTS_PI_MODULES;
  const match = piPackage.exec(specifier);
  if (!match && specifier !== "@sinclair/typebox") return resolveRelative(specifier, context, next);
  if (modules) {
    const target = match ? `@earendil-works/${match[1]}${match[2] ?? ""}` : specifier;
    return next(target, { ...context, parentURL: pathToFileURL(`${modules}/package.json`).href });
  }
  const file = match ? stub[match[1]] : "typebox-stub.mjs";
  if (!file) throw new Error(`No stand-in for ${specifier}`);
  return { url: new URL(file, stubs).href, shortCircuit: true, format: "module" };
}

function resolveRelative(specifier, context, next) {
  if (
    specifier.startsWith(".") &&
    specifier.endsWith(".js") &&
    context.parentURL?.startsWith("file:")
  ) {
    const js = new URL(specifier, context.parentURL);
    const ts = new URL(`${specifier.slice(0, -3)}.ts`, context.parentURL);
    if (!existsSync(fileURLToPath(js)) && existsSync(fileURLToPath(ts)))
      return next(ts.href, context);
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.endsWith(".json") && !context.importAttributes?.type)
    return next(url, {
      ...context,
      importAttributes: { ...context.importAttributes, type: "json" },
    });
  return next(url, context);
}
