{ self, pkgs }:

let
  typescript = pkgs.typescript_5 or pkgs.typescript;
in
pkgs.runCommand "pdf-check"
  {
    SOURCE_ROOT = self;
    FIXTURES = ./pdf-check;
    IMPORT_CLOSURE = ./import-closure.mjs;
    NODE_PATH = "${typescript}/lib/node_modules";
    nativeBuildInputs = [
      pkgs.bash
      pkgs.nodejs
      typescript
    ];
  }
  ''
    source ${./pdf-check.sh}
  ''
