import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { relative } from "node:path";

const ts = createRequire(import.meta.url)("typescript");
const fixtures = /(?:^|\/)(?:tests?|spec|fixtures)(?:\/|$)|[.-]test[.-]|^nix\/.*-check(?:[./-]|$)/;
const shell = new RegExp(
  String.raw`(?:^|[\n;|&(){"'!]|\b(?:if|then|elif|else|while|until|do))\s*` +
    String.raw`(?:(?:exec|command|env|timeout)\s+(?:[^;\n|&()]*?\s+)?)?` +
    String.raw`["']?(?:[^\s"';|&()]*\/)?tmux["']?\s+(?=[^\s"'#;\]|&()])`,
);
const config = /(?:^|[\n;"'])\s*(?:set-option|set-window-option|bind-key)\s+-/;

// This is a source boundary, not a proof about arbitrary computed executable names.
export function terminalViolations(file, text) {
  if (
    file === "terminal/tmux.ts" ||
    fixtures.test(file) ||
    !/\.(?:[cm]?[jt]sx?|sh|nix)$/.test(file)
  )
    return [];
  const lines = new Set();
  const report = (offset) => lines.add(text.slice(0, offset).split("\n").length);
  if (/\.(?:sh|nix)$/.test(file)) {
    for (const [index, line] of text.split("\n").entries()) {
      if (!line.trimStart().startsWith("#") && (shell.test(line) || config.test(line)))
        lines.add(index + 1);
    }
  } else {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const bindings = new Map();
    const subprocesses = new Set();
    const collect = (node) => {
      if (
        ts.isImportDeclaration(node) &&
        /^(?:node:)?child_process$/.test(node.moduleSpecifier.text)
      ) {
        for (const binding of node.importClause?.namedBindings?.elements ?? [])
          subprocesses.add(binding.name.text);
      }
      const name = node.name ?? node.left;
      const initializer = node.initializer ?? node.right;
      if (
        ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.initializer) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
      ) {
        const key = name.getText(source);
        bindings.set(key, [...(bindings.get(key) ?? []), initializer]);
      }
      ts.forEachChild(node, collect);
    };
    collect(source);
    const combine = (left, right) => [...new Set(left.flatMap((a) => right.map((b) => a + b)))];
    const values = Array.from({ length: 9 }, () => new WeakMap());
    const value = (node, depth = 0) => {
      if (!node || depth > 8) return [""];
      const cache = values[depth];
      if (!cache.has(node)) cache.set(node, resolveValue(node, depth));
      return cache.get(node);
    };
    const resolveValue = (node, depth) => {
      if (ts.isStringLiteralLike(node)) return [node.text];
      if (ts.isTemplateExpression(node))
        return node.templateSpans.reduce(
          (prefixes, part) =>
            combine(prefixes, value(part.expression, depth + 1)).map((s) => s + part.literal.text),
          [node.head.text],
        );
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return combine(value(node.left, depth + 1), value(node.right, depth + 1));
      return [
        ...new Set(
          bindings.get(node.getText(source))?.flatMap((bound) => value(bound, depth + 1)) ?? [""],
        ),
      ];
    };
    const subprocess = (node, depth = 0) => {
      if (!node || depth > 8) return false;
      const name = node.getText(source);
      if (
        subprocesses.has(name) ||
        /(?:^|\.)(?:exec(?:File)?|spawn|run)(?:Sync|Async)?$/.test(name)
      )
        return true;
      if (ts.isCallExpression(node) && /(?:^|\.)promisify$/.test(node.expression.getText(source)))
        return subprocess(node.arguments[0], depth + 1);
      return bindings.get(name)?.some((bound) => subprocess(bound, depth + 1)) ?? false;
    };
    const namedCommand = (node) =>
      /^(?:command|script|shell|config)|(?:Command|Script|Shell|Config)/.test(
        (node?.name ?? node)?.text ?? node?.getText(source) ?? "",
      );
    const commandContext = (node) => {
      let argument = false;
      for (let parent = node.parent; parent; parent = parent.parent) {
        if (ts.isNewExpression(parent)) return false;
        if (ts.isCallExpression(parent)) {
          if (
            subprocess(parent.expression) ||
            namedCommand(parent.expression) ||
            /(?:^|\.)writeFile(?:Sync)?$/.test(parent.expression.getText(source))
          )
            return true;
          argument = true;
        }
        if (
          parent.name &&
          /description|message|reason|error|result/i.test(parent.name.getText(source))
        )
          return false;
        if (ts.isPropertyAssignment(parent)) return namedCommand(parent.name);
        if (ts.isVariableDeclaration(parent) && namedCommand(parent.name)) return true;
        if (ts.isFunctionLike(parent)) return !argument && namedCommand(parent.name);
        if (
          ts.isBinaryExpression(parent) &&
          parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
        )
          return namedCommand(parent.left);
      }
      return false;
    };
    const visit = (node) => {
      if (ts.isCallExpression(node) && subprocess(node.expression)) {
        const executable = node.arguments[0];
        if (
          value(executable).some(
            (candidate) => /(?:^|\/)tmux$/.test(candidate) || shell.test(candidate),
          ) ||
          /(?:^|\.)(?:tmux|tmuxPath)$/.test(executable?.getText(source) ?? "")
        )
          report(node.getStart(source));
      }
      if (
        (ts.isStringLiteralLike(node) ||
          ts.isTemplateExpression(node) ||
          (ts.isIdentifier(node) && node.parent.name !== node && bindings.has(node.text)) ||
          (ts.isPropertyAccessExpression(node) && bindings.has(node.getText(source))) ||
          (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)) &&
        commandContext(node) &&
        value(node).some((command) => shell.test(command) || config.test(command))
      )
        report(node.getStart(source));
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return [...lines].sort((a, b) => a - b);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(new URL(import.meta.url))) {
  const root = realpathSync(process.argv[2]);
  let violations = 0;
  const files = ts.sys.readDirectory(
    root,
    [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".sh", ".nix"],
    ["**/node_modules/**", "**/.git/**"],
  );
  for (const file of files) {
    for (const line of terminalViolations(relative(root, file), readFileSync(file, "utf8"))) {
      console.error(`${relative(root, file)}:${line} Direct tmux command outside terminal/tmux.ts`);
      violations++;
    }
  }
  console.log(`Checked ${files.length} source files. ${violations} terminal boundary violations.`);
  if (violations) process.exitCode = 1;
}
