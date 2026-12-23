# Formatters for `nix fmt` and the `format` check.
{ pkgs, ... }:
{
  projectRootFile = "flake.nix";

  # oxfmt reads .oxfmtrc.json from the repository root.
  programs.oxfmt.enable = true;
  programs.nixfmt.enable = true;
  programs.shfmt = {
    enable = true;
    indent_size = 2;
  };

  # Vendored dependencies are kept byte-for-byte.
  settings.global.excludes = [ "**/node_modules/**" ];

  settings.formatter.oxfmt.excludes = [
    "**/package-lock.json"
    "**/*.generated.json"
    "**/*.gen.ts"
    "**/*.gen.tsx"
    "btw/candidate-runtime.ts"
  ];

  # Lines stay within 100 characters. This runs after the formatters and fails on lines
  # they can't wrap, such as long strings and comments.
  settings.formatter.line-length = {
    command = pkgs.writeShellScriptBin "line-length" ''
      exec ${pkgs.python3.interpreter} ${./line-length.py} "$@"
    '';
    priority = 10;
    includes = [
      "*.cjs"
      "*.inc"
      "*.js"
      "*.json"
      "*.md"
      "*.mjs"
      "*.nix"
      "*.py"
      "*.qnt"
      "*.sh"
      "*.ts"
      "*.tsx"
    ];
    # Generated files.
    excludes = [
      "**/package-lock.json"
      "**/*.generated.json"
      "**/*.gen.ts"
      "**/*.gen.tsx"
      "btw/candidate-runtime.ts"
    ];
  };
}
