import { realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";
import { buildInputs, forEachSourceChild, moduleSpecifier } from "./import-closure.mjs";

const ts = createRequire(import.meta.url)("typescript");
const [rootArg, sdk, dependencies, ...arguments_] = process.argv.slice(2);
const root = realpathSync(rootArg);
const { entries, outputs } = buildInputs(root, arguments_);
const sdkModules = join(sdk, "node_modules");
const paths = {};
// These are the declaration peers of the aliases in Pi's Jiti extension loader.
for (const scope of ["@earendil-works", "@mariozechner"]) {
  for (const name of ["pi-coding-agent", "pi-agent-core", "pi-tui"]) {
    const directory = name === "pi-coding-agent" ? sdk : join(sdkModules, "@earendil-works", name);
    paths[`${scope}/${name}`] = [join(directory, "dist/index.d.ts")];
  }
  for (const [suffix, entry] of [
    ["", "compat"],
    ["/compat", "compat"],
    ["/models", "models"],
    ["/oauth", "oauth"],
    ["/providers/all", "providers/all"],
  ]) {
    paths[`${scope}/pi-ai${suffix}`] = [
      join(sdkModules, "@earendil-works/pi-ai/dist", `${entry}.d.ts`),
    ];
  }
}
for (const name of ["typebox", "@sinclair/typebox"]) {
  for (const [suffix, entry] of [
    ["", "index"],
    ["/compile", "compile/index"],
    ["/value", "value/index"],
  ]) {
    paths[`${name}${suffix}`] = [join(sdkModules, "typebox/build", `${entry}.d.mts`)];
  }
}
paths["@modelcontextprotocol/sdk/*"] = [join(dependencies, "@modelcontextprotocol/sdk/dist/esm/*")];
for (const name of [
  "@mozilla/readability",
  "jsdom",
  "@narumitw/pi-tui-kit",
  "undici-types",
  "zod",
  "json-schema-typed",
]) {
  paths[name] = [join(dependencies, name)];
  paths[`${name}/*`] = [join(dependencies, name, "*")];
}
const options = {
  noEmit: entries.length === 0,
  declaration: entries.length > 0,
  emitDeclarationOnly: entries.length > 0,
  outDir: join(root, "declarations"),
  allowImportingTsExtensions: true,
  allowJs: true,
  module: ts.ModuleKind.Preserve,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  customConditions: ["node"],
  target: ts.ScriptTarget.ES2024,
  lib: ["lib.es2024.d.ts", "lib.esnext.promise.d.ts", "lib.dom.d.ts"],
  strictNullChecks: true,
  resolveJsonModule: true,
  esModuleInterop: true,
  types: ["node"],
  typeRoots: [join(dependencies, "@types")],
  paths,
};
const own = (file) =>
  file.startsWith(`${root}${sep}`) && !file.includes(`${sep}node_modules${sep}`);
const roots = entries.length
  ? entries.map((entry) => resolve(root, entry))
  : ts.sys
      .readDirectory(root, [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"], ["**/node_modules/**"])
      .filter((file) => !outputs.has(file));
writeFileSync(
  "tsconfig.production.json",
  JSON.stringify(
    {
      compilerOptions: {
        ...options,
        module: "preserve",
        moduleResolution: "bundler",
        target: "es2024",
      },
      files: roots,
    },
    null,
    2,
  ),
);
const host = ts.createCompilerHost(options);
const program = ts.createProgram(roots, options, host);
const diagnostics = ts.getPreEmitDiagnostics(program);
const formatHost = {
  getCanonicalFileName: (file) => file,
  getCurrentDirectory: () => root,
  getNewLine: () => "\n",
};
process.stderr.write(ts.formatDiagnostics(diagnostics, formatHost));

const graph = new Map();
function moduleKey(file) {
  const runtime = file.replace(/\.d\.(cts|mts|ts)$/, (_, extension) =>
    extension === "cts" ? ".cjs" : extension === "mts" ? ".mjs" : ".js",
  );
  return ts.sys.fileExists(runtime) ? runtime : file;
}
for (const [output, { imports }] of outputs) {
  const edges = new Set();
  for (const dependency of imports) {
    const target = dependency.external
      ? ts.resolveModuleName(
          dependency.path,
          output,
          options,
          host,
          undefined,
          undefined,
          dependency.kind.startsWith("require") ? ts.ModuleKind.CommonJS : ts.ModuleKind.ESNext,
        ).resolvedModule?.resolvedFileName
      : resolve(root, dependency.path);
    if (target && own(target)) edges.add(moduleKey(target));
  }
  graph.set(output, edges);
}
for (const source of program.getSourceFiles()) {
  if (!own(source.fileName) || outputs.has(source.fileName)) continue;
  const key = moduleKey(source.fileName);
  const edges = graph.get(key) ?? new Set();
  for (const reference of source.referencedFiles) {
    const target = ts.resolveTripleslashReference(reference.fileName, source.fileName);
    if (own(target)) edges.add(moduleKey(target));
  }
  for (const reference of source.typeReferenceDirectives) {
    const target = ts.resolveTypeReferenceDirective(
      reference.fileName,
      source.fileName,
      options,
      host,
      undefined,
      undefined,
      reference.resolutionMode,
    ).resolvedTypeReferenceDirective?.resolvedFileName;
    if (target && own(target)) edges.add(moduleKey(target));
  }
  const visit = (node) => {
    const specifier = moduleSpecifier(node, source);
    if (specifier) {
      const target = ts.resolveModuleName(
        specifier.text,
        source.fileName,
        options,
        host,
        undefined,
        undefined,
        program.getModeForUsageLocation(source, specifier),
      ).resolvedModule;
      if (target && own(target.resolvedFileName)) edges.add(moduleKey(target.resolvedFileName));
    }
    forEachSourceChild(node, visit);
  };
  visit(source);
  graph.set(key, edges);
}
const active = new Set();
const visited = new Set();
const stack = [];
let cycles = 0;
function visit(file) {
  if (active.has(file)) {
    const cycle = [...stack.slice(stack.indexOf(file)), file];
    process.stderr.write(
      `Source import cycle\n  ${cycle.map((part) => relative(root, part)).join("\n  -> ")}\n`,
    );
    cycles++;
    return;
  }
  if (visited.has(file)) return;
  visited.add(file);
  active.add(file);
  stack.push(file);
  for (const target of graph.get(file) ?? []) visit(target);
  stack.pop();
  active.delete(file);
}
for (const file of graph.keys()) visit(file);
console.log(
  `Checked ${roots.length} production roots and ${graph.size} own modules. ` +
    `${diagnostics.length} type errors. ${cycles} import cycles.`,
);
if (diagnostics.length || cycles) process.exit(1);
if (entries.length) {
  const result = program.emit();
  process.stderr.write(ts.formatDiagnostics(result.diagnostics, formatHost));
  if (result.diagnostics.length) process.exit(1);
}
