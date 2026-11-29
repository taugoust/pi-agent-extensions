{
  self,
  pkgs,
  pi-mcp-adapter ? null,
  pi-openai-fast-mode ? null,
}:

let
  moduleTests = import ./extension-settings-module-tests.nix { inherit self pkgs; };
  extensionBundle = import ./package.nix {
    inherit
      self
      pkgs
      pi-mcp-adapter
      pi-openai-fast-mode
      ;
  };
in
assert moduleTests;
pkgs.runCommand "pi-memory-behavior-check"
  {
    SOURCE_ROOT = self;
    EXTENSION_BUNDLE = extensionBundle;
    nativeBuildInputs = [
      pkgs.bash
      pkgs.coreutils
      pkgs.gnused
      pkgs.nodejs
      pkgs.typescript
    ];
  }
  ''
    source ${./memory-check.sh}
  ''
