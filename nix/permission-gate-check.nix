{ self, pkgs }:
let
  typescript = pkgs.typescript_5 or pkgs.typescript;
in
pkgs.runCommand "permission-gate-check"
  {
    src = self;
    fixtures = ./permission-gate-check;
    IMPORT_CLOSURE = ./import-closure.mjs;
    NODE_PATH = "${typescript}/lib/node_modules";
    nativeBuildInputs = [
      pkgs.nodejs
      pkgs.git
      typescript
    ];
  }
  ''
    source ${./permission-gate-check.sh}
  ''
