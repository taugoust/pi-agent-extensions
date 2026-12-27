import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, relative, resolve, sep } from "node:path";
const ts = createRequire(import.meta.url)("typescript");

const [rootArg, ...entryArgs] = process.argv.slice(2);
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
    pending.push(resolve(file, "..", reference.fileName));
  }
  const visit = (node) => {
    let specifier;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifier = node.moduleSpecifier.text;
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifier = node.argument.literal.text;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        node.expression.getText(source) === "require") &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifier = node.arguments[0].text;
    } else if (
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
        // TypeScript resolves `./x.mjs` to `x.d.mts`; the bundle also needs the runtime file.
        if (/\.d\.[cm]?ts$/.test(resolved)) pending.push(resolve(file, "..", specifier));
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
    ts.forEachChild(node, visit);
  };
  visit(source);
}

process.stdout.write([...included].sort().join("\0") + "\0");
