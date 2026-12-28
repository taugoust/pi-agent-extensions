import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { relative } from "node:path";

const ts = createRequire(import.meta.url)("typescript");
const fixtures = /(?:^|\/)(?:tests?|spec|fixtures)(?:\/|$)|[.-]test[.-]|^nix\/.*-check(?:[./-]|$)/;
const commands =
  "(?:attach|capture|display|has|kill|list|new|rename|select|send|set|split|start|wait)";
const shell = new RegExp(
  String.raw`(?:^|[\n;|&("'])\s*(?:(?:exec|command|env|timeout)\s+(?:[^;\n|&()]*?\s+)?)?` +
    String.raw`["']?(?:[^\s"';|&()]*\/)?tmux["']?\s+(?:-|${commands}(?:-[a-z]+)*\b)`,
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
      if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && node.initializer)
        bindings.set(node.name.getText(source), node.initializer);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        bindings.set(node.left.getText(source), node.right);
      ts.forEachChild(node, collect);
    };
    collect(source);
    const value = (node, depth = 0) => {
      if (!node || depth > 8) return "";
      if (ts.isStringLiteralLike(node)) return node.text;
      if (ts.isTemplateExpression(node))
        return node.head.text + node.templateSpans.map((part) => ` ${part.literal.text}`).join("");
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
        return value(node.left, depth + 1) + value(node.right, depth + 1);
      return value(bindings.get(node.getText(source)), depth + 1);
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
      return subprocess(bindings.get(name), depth + 1);
    };
    const visit = (node) => {
      if (ts.isCallExpression(node) && subprocess(node.expression)) {
        const executable = node.arguments[0];
        if (
          /(?:^|\/)tmux$/.test(value(executable)) ||
          shell.test(value(executable)) ||
          /(?:^|\.)(?:tmux|tmuxPath)$/.test(executable?.getText(source) ?? "")
        )
          report(node.getStart(source));
      }
      if (
        ts.isStringLiteralLike(node) ||
        ts.isTemplateExpression(node) ||
        (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken)
      ) {
        const command = value(node);
        if (shell.test(command) || config.test(command)) report(node.getStart(source));
      }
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
