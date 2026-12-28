import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, relative, resolve, sep } from "node:path";
const ts = createRequire(import.meta.url)("typescript");

export function moduleSpecifier(node, source) {
  if (
    (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isJSDocImportTag(node)) &&
    node.moduleSpecifier &&
    ts.isStringLiteralLike(node.moduleSpecifier)
  )
    return node.moduleSpecifier;
  if (
    ts.isImportEqualsDeclaration(node) &&
    ts.isExternalModuleReference(node.moduleReference) &&
    node.moduleReference.expression &&
    ts.isStringLiteralLike(node.moduleReference.expression)
  )
    return node.moduleReference.expression;
  if (
    ts.isImportTypeNode(node) &&
    ts.isLiteralTypeNode(node.argument) &&
    ts.isStringLiteralLike(node.argument.literal)
  )
    return node.argument.literal;
  if (
    ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      node.expression.getText(source) === "require") &&
    node.arguments.length === 1 &&
    ts.isStringLiteralLike(node.arguments[0])
  )
    return node.arguments[0];
}

export function forEachSourceChild(node, visit) {
  ts.forEachChild(node, visit);
  for (const comment of node.jsDoc ?? []) visit(comment);
}

export function importClosure(rootArg, entryArgs) {
  const root = realpathSync(rootArg);
  const pending = entryArgs.map((entry) => resolve(root, entry));
  const included = new Set();
  const traversed = new Set();
  const licensedDirectories = new Set();
  const licenseName = /(?:^|[._-])(?:licen[cs]es?|notices?|copyright)(?:[._-]|$)/i;

  while (pending.length) {
    const file = realpathSync(pending.pop());
    if (!file.startsWith(`${root}${sep}`)) continue;
    if (ts.sys.directoryExists(file)) {
      pending.push(...ts.sys.readDirectory(file));
      continue;
    }
    included.add(relative(root, file));
    for (
      let directory = resolve(file, "..");
      (directory === root || directory.startsWith(`${root}${sep}`)) &&
      !licensedDirectories.has(directory);
      directory = resolve(directory, "..")
    ) {
      licensedDirectories.add(directory);
      for (const asset of ts.sys.readDirectory(directory, undefined, undefined, ["*"], 1)) {
        if (licenseName.test(basename(asset))) included.add(relative(root, asset));
      }
      for (const child of ts.sys.getDirectories(directory)) {
        if (licenseName.test(child)) {
          for (const asset of ts.sys.readDirectory(resolve(directory, child))) {
            included.add(relative(root, asset));
          }
        }
      }
    }
    if (file.includes(`${sep}node_modules${sep}`)) {
      let directory = resolve(file, "..");
      while (directory.startsWith(`${root}${sep}`)) {
        const manifest = resolve(directory, "package.json");
        if (ts.sys.fileExists(manifest)) {
          included.add(relative(root, manifest));
          break;
        }
        directory = resolve(directory, "..");
      }
    }
    if (traversed.has(file)) continue;
    traversed.add(file);
    const source = ts.createSourceFile(file, ts.sys.readFile(file), ts.ScriptTarget.Latest, true);
    for (const reference of source.referencedFiles) {
      pending.push(ts.resolveTripleslashReference(reference.fileName, file));
    }
    for (const reference of source.typeReferenceDirectives) {
      const target = ts.resolveTypeReferenceDirective(
        reference.fileName,
        file,
        { moduleResolution: ts.ModuleResolutionKind.Bundler },
        ts.sys,
        undefined,
        undefined,
        reference.resolutionMode,
      ).resolvedTypeReferenceDirective?.resolvedFileName;
      if (target?.startsWith(`${root}${sep}`)) pending.push(target);
    }
    const visit = (node) => {
      let specifier = moduleSpecifier(node, source)?.text;
      if (
        ts.isNewExpression(node) &&
        node.expression.getText(source) === "URL" &&
        node.arguments?.length === 2 &&
        ts.isStringLiteral(node.arguments[0]) &&
        node.arguments[1].getText(source) === "import.meta.url"
      ) {
        specifier = node.arguments[0].text;
      } else if (
        ts.isCallExpression(node) &&
        node.expression.getText(source) === "nativeHelperEntrypoint" &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        specifier = node.arguments[0].text;
      } else if (
        ts.isCallExpression(node) &&
        /(?:path|\.path)\.(?:join|resolve)$/.test(node.expression.getText(source)) &&
        ts.isStringLiteral(node.arguments.at(-1))
      ) {
        const candidate = resolve(file, "..", node.arguments.at(-1).text);
        if (ts.sys.fileExists(candidate) || ts.sys.directoryExists(candidate))
          pending.push(candidate);
      }
      if (specifier) {
        const resolved = ts.resolveModuleName(
          specifier,
          file,
          {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            allowImportingTsExtensions: true,
            allowJs: true,
            resolveJsonModule: true,
          },
          ts.sys,
        ).resolvedModule?.resolvedFileName;
        if (resolved?.startsWith(`${root}${sep}`)) {
          pending.push(resolved);
          const runtime = resolved.replace(/\.d\.(cts|mts|ts)$/, (_, extension) =>
            extension === "cts" ? ".cjs" : extension === "mts" ? ".mjs" : ".js",
          );
          if (runtime !== resolved && ts.sys.fileExists(runtime)) pending.push(runtime);
        } else if (specifier.startsWith(".")) {
          const candidate = resolve(file, "..", specifier);
          if (ts.sys.directoryExists(candidate)) {
            for (const child of ts.sys.readDirectory(candidate)) {
              pending.push(child);
            }
          } else if (ts.sys.fileExists(candidate)) {
            pending.push(candidate);
          } else {
            throw new Error(`${file}: cannot resolve local module or asset ${specifier}`);
          }
        }
      }
      forEachSourceChild(node, visit);
    };
    visit(source);
  }

  return [...included].sort();
}

export function buildInputs(root, arguments_) {
  const entries = [];
  const outputs = new Map();
  for (let index = 0; index < arguments_.length; index++) {
    const argument = arguments_[index];
    if (argument !== "--metafile") {
      entries.push(argument);
      continue;
    }
    const metadata = JSON.parse(readFileSync(arguments_[++index], "utf8"));
    for (const [output, details] of Object.entries(metadata.outputs)) {
      outputs.set(resolve(root, output), details);
    }
  }
  return { entries, outputs };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) {
  const [root, ...arguments_] = process.argv.slice(2);
  const { entries, outputs } = buildInputs(root, arguments_);
  for (const [output, { imports }] of outputs) {
    for (const dependency of imports) {
      if (dependency.external && dependency.path.startsWith(".")) {
        const target = ts.resolveModuleName(
          dependency.path,
          output,
          {
            moduleResolution: ts.ModuleResolutionKind.Bundler,
            allowImportingTsExtensions: true,
            allowJs: true,
            resolveJsonModule: true,
          },
          ts.sys,
        ).resolvedModule?.resolvedFileName;
        entries.push(target ?? resolve(output, "..", dependency.path));
      }
    }
  }
  process.stdout.write(importClosure(root, entries).join("\0") + "\0");
}
