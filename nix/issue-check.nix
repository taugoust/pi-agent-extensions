{ self, pkgs }:
pkgs.runCommand "pi-issue-command-check"
  {
    nativeBuildInputs = [ pkgs.nodejs_24 ];
  }
  ''
    node --experimental-transform-types --test ${self}/issue/index.test.ts
    mkdir -p "$out"
    touch "$out/passed"
  ''
